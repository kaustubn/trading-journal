import { alertScope } from './alertScope';
// Alerts by Telegram and / or app notifications (Web Push). The journal runs on a free Render plan that sleeps, so nothing here runs on a timer: an outside
// scheduler (GitHub Actions, .github/workflows/alerts-tick.yml) calls authenticated POST /api/alerts/tick every 10 minutes on US
// weekdays. Each tick sends what is due and records it in alert_log, so a message is never sent twice.
//   news   : high-impact US releases starting within lead_min minutes (official calendars, news/live.ts)
//   headlines: a market-moving headline (scored, shared/newsFeed) first seen in the last 40 minutes
//   bigmove: NQ moved bigmove_pct % or more in 15 minutes (with the latest big headline)
//   brief  : once per weekday morning (07:30-09:25 New York): today's releases, big-tech earnings, NQ overnight levels,
//            VIX, discipline score
//   rules  : a personal-rule break today (shared/habits checkRules)
//   prop   : prop-account drawdown buffer in danger / breached, or today's loss near the daily limit
import { getPropStatus } from './propStatus';
import pool from '../db';
import { sendTelegram } from './telegramService';
export { sendTelegram };
import { upcoming, headlines, nqFastMove } from '../news/live';
import { briefsOfDay } from '../news/brief';
import type { PoolClient } from 'pg';
import { DeliveryPartial, DeliveryRejected, DeliverySuppressed, deliverOnce as once } from './alertDelivery';
import { PushDeliveryUnconfirmed } from './pushDestination';
import { IMPORTANT, headlineTopic } from '../shared/newsFeed';
import { pushUser } from './webPush';
import { utcToNy } from '../shared/econCalendar';
import { RULE_LABEL } from '../shared/habits';
import { violations, score } from './habitsData';
import { earnings, premarket } from './marketData';
import { isQuiet, Quiet } from '../shared/quietHours';

export interface AlertUser {
  user_id: number; token: string; chat: string; account_id: number | null; news: boolean; earnings: boolean; rules: boolean; prop: boolean; brief: boolean; lead_min: number;
  tg?: boolean; push?: boolean; headlines?: boolean; bigmove?: boolean; bigmove_pct?: number;
  quiet?: Quiet | null;   // quiet hours: no market news pings inside this window
}

/** One alert to every channel the user has on: Telegram and / or app notifications. Fails only if all fail. */
export async function deliver(u: AlertUser, title: string, body: string, tag?: string): Promise<void> {
  const scope=alertScope();
  if (!scope || u.user_id !== scope.owner || (u.push && !scope.device) ||
      (u.tg !== false && u.chat && u.chat !== scope.chat)) throw new DeliverySuppressed();
  const tasks: Promise<unknown>[] = [];
  if (u.tg !== false && u.token && u.chat) tasks.push(sendTelegram(u.token, u.chat, body ? `${title}\n${body}` : title));
  if (u.push) tasks.push(pushUser(u.user_id, { title, body, tag }, true).then(count => {
    if (!count) throw new DeliveryRejected('No active notification recipient');
  }));
  if (!tasks.length) throw new DeliverySuppressed();
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => r.reason);
  if (!failures.length) return;
  if (failures.some(e => !(e instanceof DeliveryRejected || e instanceof DeliveryPartial))) throw new PushDeliveryUnconfirmed();
  if (failures.length !== results.length || failures.some(e => e instanceof DeliveryPartial)) throw new DeliveryPartial();
  // Retry a whole event only when every channel refused it and every refusal allows retry.
  const delays = failures.map((error: DeliveryRejected) => error.retrySeconds);
  const retryAfter = delays.every(delay => Number.isSafeInteger(delay) && delay > 0) ? Math.max(...delays) : 0;
  throw new DeliveryRejected('Notification delivery failed',retryAfter);
}

type Category = 'news' | 'headlines' | 'bigmove' | 'brief' | 'rules' | 'prop' | 'test';
function quietWindow(row: any): Quiet | null {
  return row.quiet_on ? {from:String(row.quiet_from).trim(), to:String(row.quiet_to).trim(), tz:row.quiet_tz} : null;
}

// A settings change or transfer before the lock wins. A change after the lock waits
// until these bounded transports finish. Do not retarget a previously prepared message.
export async function deliverScheduled(u: AlertUser, category: Category, now: number, title: string,
    body: string, tag?: string, transport = deliver): Promise<void> {
  let db: PoolClient | undefined;
  let discard = false;
  let transportStarted = false;
  try {
    db = await pool.connect();
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '2s'");
    const settings = (await db.query('SELECT * FROM alert_settings WHERE user_id=$1 FOR SHARE',[u.user_id])).rows[0];
    if (!settings) throw new DeliverySuppressed();
    if (category !== 'test' && (!settings[category] || settings.account_id !== u.account_id)) throw new DeliverySuppressed();
    if (category === 'test' && u.account_id != null && settings.account_id != null && settings.account_id !== u.account_id) throw new DeliverySuppressed();
    if (category !== 'test' && category !== 'rules' && category !== 'prop' && isQuiet(now,quietWindow(settings))) throw new DeliverySuppressed();
    if (u.account_id != null && !(await db.query('SELECT 1 FROM accounts WHERE user_id=$1 AND id=$2 FOR SHARE',[u.user_id,u.account_id])).rowCount)
      throw new DeliverySuppressed();
    const scope=alertScope();
    const tg=!!(u.tg && scope && scope.owner===u.user_id && scope.chat===u.chat && settings.enabled &&
      settings.telegram_chat===u.chat && u.token && process.env.ALERT_TELEGRAM_BOT_TOKEN===u.token);
    const push = !!(u.push && settings.push_enabled);
    if (!tg && !push) throw new DeliverySuppressed();
    transportStarted = true;
    await transport({...u,tg,push},title,body,tag);
    await db.query('COMMIT');
  } catch (error) {
    try { await db?.query('ROLLBACK'); } catch { discard = true; }
    if (!transportStarted && !(error instanceof DeliverySuppressed)) {
      throw new DeliveryRejected('Notification preparation unavailable',60);
    }
    throw error;
  } finally { db?.release(discard); }
}

const fmt = (n: number | null | undefined, d = 2) => (n == null ? '–' : n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const sgn = (n: number | null | undefined, d = 2) => (n == null ? '–' : `${n >= 0 ? '+' : ''}${fmt(n, d)}`);

export async function loadUsers(owner?:number): Promise<AlertUser[]> {
  const scope=alertScope();
  const r = await pool.query(`SELECT s.user_id,s.enabled,s.telegram_chat,s.account_id,s.news,s.earnings,s.rules,s.prop,s.brief,
    s.lead_min,s.push_enabled,s.headlines,s.bigmove,s.bigmove_pct,s.quiet_on,s.quiet_from,s.quiet_to,s.quiet_tz, EXISTS (SELECT 1 FROM push_subs p WHERE p.user_id = s.user_id) AS has_push FROM alert_settings s
    WHERE ($1::int IS NULL OR s.user_id=$1) AND ((s.enabled = true AND s.telegram_chat IS NOT NULL) OR s.push_enabled = true)
      AND (s.account_id IS NULL OR EXISTS (SELECT FROM accounts a WHERE a.id=s.account_id AND a.user_id=s.user_id))`,[owner ?? null]);
  return r.rows.map(x => {
    const tg = !!(scope && scope.owner===x.user_id && scope.chat && x.telegram_chat===scope.chat &&
      x.enabled && process.env.ALERT_TELEGRAM_BOT_TOKEN);
    return { user_id: x.user_id, token: tg ? process.env.ALERT_TELEGRAM_BOT_TOKEN! : '', chat: tg ? x.telegram_chat : '', account_id: x.account_id,
      news: x.news, earnings: x.earnings, rules: x.rules, prop: x.prop, brief: x.brief, lead_min: Math.max(10, Number(x.lead_min) || 15),   // checks run every 10 min: a shorter lead could miss a release
      tg, push: !!(x.push_enabled && x.has_push), headlines: x.headlines !== false, bigmove: x.bigmove !== false, bigmove_pct: Number(x.bigmove_pct) || 0.6,
      quiet: x.quiet_on === false ? null : { from: String(x.quiet_from ?? '22:00').trim(), to: String(x.quiet_to ?? '05:00').trim(), tz: x.quiet_tz || 'BC' } };
  }).filter(u => u.tg || u.push);
}

export async function sendPropAlerts(u: AlertUser, now: number, sink?: typeof deliver): Promise<string[]> {
  if (!u.prop || !u.account_id) return [];
  const p = await getPropStatus(u.account_id,u.user_id,undefined,new Date(now));
  if (!p) return [];
  const sent: string[] = [];
  if (p.lucid && !p.currentRuleApplicable) {
    // An unavailable Lucid panel cannot fall through to a different warning basis.
    if (!p.lucid.day || !p.attemptId) return [];
    for (const warning of p.lucid.warnings) {
      const key=['lucid',u.account_id,p.attemptId,warning.kind,p.lucid.day,warning.text].join(':');
      const text= p.configuredRisk.label+' LucidFlex journal · '+warning.text;
      if (await once(u.user_id,key,()=>sink?sink(u,text,'',key):deliverScheduled(u,'prop',now,text,'',key))) sent.push(key);
    }
    return sent;
  }
  if (!p.ruleVersion || !p.currentRuleApplicable || !p.attemptId) {
    const risk=p.configuredRisk;
    if (risk?.day) {
    for (const [kind,room,limit] of [
      ['daily loss',risk.dailyHeadroom,p.dailyLossLimit],['drawdown',risk.drawdownHeadroom,p.maxDrawdown]
    ] as const) {
      if (room===null || !(Number(limit)>0) || room>=Number(limit)/4) continue;
      const level=room<=0?'limit reached':'low headroom';
      const key=['configured',u.account_id,p.attemptId??'account',kind,risk.day,level].join(':');
      const text=risk.label+' Journal '+kind+': '+level+' ('+room.toFixed(2)+' '+p.currency+' remaining).';
      if(await once(u.user_id,key,()=>sink?sink(u,text,'',key):deliverScheduled(u,'prop',now,text,'',key)))sent.push(key);
    }
    }
    if (!p.ruleVersion || !p.attemptId) return sent;
  }
  const prefix = ['standing',u.account_id,p.attemptId,p.ruleVersion].join(':');
  const notices: [string,string][] = [];
  if (p.drawdownState === 'confirmed_breach' && p.historicalBreachDay && p.historicalBreachDay===p.firmToday)
    notices.push([prefix+':floor:'+p.historicalBreachDay,'Confirmed drawdown breach on '+p.historicalBreachDay+'.']);
  if (p.currentRuleApplicable && p.dailyState === 'confirmed_breach' && p.firmToday)
    notices.push([prefix+':daily:'+p.firmToday,'Confirmed daily loss limit breach on '+p.firmToday+'.']);
  if (p.currentRuleApplicable && p.firmToday && p.drawdownState === 'confirmed_no_breach' && p.drawdownHeadroom !== null && p.maxDrawdown > 0 &&
      p.drawdownHeadroom < Number(p.maxDrawdown) / 4)
    notices.push([prefix+':floor-warning:'+p.firmToday,'Less than 25% of the verified drawdown allowance remains.']);
  if (p.currentRuleApplicable && p.firmToday && p.dailyState === 'confirmed_no_breach' && p.dailyHeadroom !== null && p.dailyLossLimit > 0 &&
      p.dailyHeadroom < Number(p.dailyLossLimit) / 4)
    notices.push([prefix+':daily-warning:'+p.firmToday,'Less than 25% of the verified daily loss allowance remains.']);
  for (const [key,title] of notices) {
    if (await once(u.user_id,key,()=>sink ? sink(u,title,'',key) : deliverScheduled(u,'prop',now,title,'',key))) sent.push(key);
  }
  // Unknown standing remains visible on the account. Other categories and accounts can finish.
  return sent;
}

async function ownsAlertAccount(u: AlertUser) {
  const result = await pool.query('SELECT 1 FROM accounts WHERE id=$1 AND user_id=$2',[u.account_id,u.user_id]);
  return result.rows.length === 1;
}

export async function briefText(u: AlertUser, now = Date.now()): Promise<string> {
  const ny = utcToNy(now);
  const lines: string[] = [`☀️ Morning brief, ${ny.date}`];
  try {
    const pm: any = await premarket();
    const p = pm.data;
    const q = (s: string) => p.quotes.find((x: any) => x.sym === s);
    const nq = q('NQ=F'), vix = q('^VIX'), es = q('ES=F');
    if (nq?.last != null) lines.push(`NQ ${fmt(nq.last)} (${sgn(nq.chg)} pts, ${sgn(nq.chgPct)}%)  ES ${sgn(es?.chgPct)}%  VIX ${fmt(vix?.last)}`);
    if (p.nq?.rthClose != null) lines.push(`Yesterday NY session: H ${fmt(p.nq.rthHigh)}  L ${fmt(p.nq.rthLow)}  C ${fmt(p.nq.rthClose)}. Overnight: H ${fmt(p.nq.onHigh)}  L ${fmt(p.nq.onLow)}  gap ${sgn(p.nq.gap)} pts`);
  } catch { lines.push('(market snapshot unavailable)'); }
  const dayStart = Date.parse(`${ny.date}T00:00:00Z`) - 12 * 3600000;
  const evs = (await upcoming(dayStart, dayStart + 48 * 3600000)).events.filter(e => e.ny_date === ny.date && e.kind !== 'earnings');
  if (evs.length) {
    lines.push('', '📅 Today (New York time):');
    for (const e of evs) lines.push(`${e.ny_time}  ${e.title}${e.impact === 'high' ? ' ⚠️' : ''}${e.nq ? `  · NQ median ${e.nq.absMed15.toFixed(0)} pts in 15 min` : ''}`);
  } else lines.push('', '📅 No market-moving US releases today.');
  if (u.earnings) {
    try {
      const er = await earnings();
      const next = er.events.filter((e: any) => e.day >= ny.date).slice(0, 4);
      if (next.length) lines.push('', '💼 Big-tech earnings: ' + next.map((e: any) => `${e.symbol} ${e.day === ny.date ? 'TODAY' : e.day.slice(5)} (${e.timing ?? '?'})`).join(', '));
    } catch { /* optional */ }
  }
  try {
    const b = (await briefsOfDay(now - 24 * 3600000, now)).market;
    if (b) lines.push('', `📰 ${b.headline}`, ...b.next.slice(0, 2).map(x => `→ ${x}`));
  } catch { /* optional */ }
  if (u.account_id) {
    try {
      const s = await score(u.user_id, u.account_id);
      lines.push('', `🎯 Discipline ${s.score ?? '–'}/100 · level ${s.level.name} · rule-free streak ${s.streaks.ruleFree} days · plan streak ${s.streaks.plan}`);
    } catch { /* optional */ }
  }
  return lines.join('\n');
}

/** Everything due for one user now. Returns the keys that were sent. */
export async function tickUser(u: AlertUser, now = Date.now(), sink?: typeof deliver, onCategoryFailure?: () => void): Promise<string[]> {
  const sent: string[] = [];
  let incomplete = false;
  async function runCategory(work: () => Promise<void>) {
    try { await work(); } catch { incomplete = true; onCategoryFailure?.(); }
  }
  const send = (category: Category, text: string, tag?: string) => () => { const [title, ...rest] = text.split('\n'); return sink ? sink(u,title,rest.join('\n'),tag) : deliverScheduled(u,category,now,title,rest.join('\n'),tag); };
  const ny = utcToNy(now);
  const weekday = ![0, 6].includes(new Date(`${ny.date}T12:00:00Z`).getUTCDay());

  const quiet = isQuiet(now,u.quiet);
  if (u.news && !quiet) await runCategory(async () => {
    const soon = (await upcoming(now, now + u.lead_min * 60000, false)).events.filter(e => e.impact === 'high' && e.kind !== 'earnings');
    const byTime = new Map<string, typeof soon>();
    for (const e of soon) byTime.set(e.utc, [...(byTime.get(e.utc) ?? []), e]);
    for (const [utc, list] of byTime) {
      const mins = Math.max(0, Math.round((Date.parse(utc) - now) / 60000));
      const nq = list.find(e => e.nq)?.nq;
      const text = [`⏰ In ${mins} min: ${list.map(e => e.title).join(', ')}`,
        `${list[0].ny_time} New York.${nq ? ` NQ usually moves about ${nq.absMed15.toFixed(0)} pts in 15 min.` : ''}`,
        list[0].why, 'Check your news blackout and open orders.'].filter(Boolean).join('\n');
      if (await once(u.user_id, `news:${utc}`, send('news', text, 'news'))) sent.push(`news:${utc}`);
    }
  });
  if (u.headlines && !quiet) await runCategory(async () => {
    // newest first, one per topic per 3 hours (several stories about the same event = one alert), at most 2 a tick
    const h = (await headlines()).list.filter(x => x.score >= IMPORTANT && x.pub >= Math.max(now - 40 * 60000, alertScope()?.start ?? now) && x.pub <= now + 60000);
    const seen = new Set<string>(); let n = 0;
    for (const x of h) {
      const topic = headlineTopic(x.title);
      if (seen.has(topic) || n >= 2) continue;
      seen.add(topic);
      const key = `hl:${topic}:${ny.date}:${Math.floor(Number(ny.time.slice(0, 2)) / 3)}`;
      if (await once(u.user_id, key, send('headlines', `📰 ${x.title}\n${x.source}${x.also ? ` + ${x.also} more` : ''} · ${utcToNy(x.pub).time} New York`, 'headline'))) { sent.push(key); n++; }
    }
  });
  if (u.bigmove && !quiet && weekday) await runCategory(async () => {
    const m = await nqFastMove().catch(() => null);
    if (m && now - 15 * 60000 >= (alertScope()?.start ?? now) && Math.abs(m.pct) >= (u.bigmove_pct ?? 0.6)) {
      const [hh, mm] = ny.time.split(':').map(Number);
      const key = `move:${ny.date}:${Math.floor((hh * 60 + mm) / 30)}`;
      const top = (await headlines().catch(() => null))?.list.find(x => x.score >= IMPORTANT && x.pub >= now - 3 * 3600000);
      const text = `${m.pts > 0 ? '🚀' : '🔻'} NQ ${m.pts > 0 ? 'up' : 'down'} ${Math.abs(m.pts).toFixed(0)} pts (${m.pct > 0 ? '+' : ''}${m.pct.toFixed(2)}%) in 15 min\nNow ${fmt(m.to)}.${top ? ` Latest big headline: ${top.title}` : ''}`;
      if (await once(u.user_id, key, send('bigmove', text, 'move'))) sent.push(key);
    }
  });
  if (u.brief && !quiet && weekday && ny.time >= '07:30' && ny.time <= '09:25') await runCategory(async () => {
    const text = await briefText(u, now);
    if (await once(u.user_id, `brief:${ny.date}`, send('brief', text))) sent.push(`brief:${ny.date}`);
  });
  if (u.account_id && u.rules) await runCategory(async () => {
    if (!u.account_id || !await ownsAlertAccount(u)) return;
    const assessment=await violations(u.user_id,u.account_id,1,null,new Date(now));
    const today=assessment.today;
    if (!today) throw new Error('Account session day unavailable');
    
    const v=assessment.list.filter(x=>x.day===today);
    for (const x of v) {
      const key = `rule:${u.account_id}:${today}:${x.rule}`;
      if (await once(u.user_id, key, send('rules', `🚫 Rule break: ${RULE_LABEL[x.rule]} — ${x.detail}. Stop and review before the next trade.`))) sent.push(key);
    }
  });
  if (u.account_id && u.prop) await runCategory(async () => {
    sent.push(...await sendPropAlerts(u,now,sink));
  });
  if (incomplete && !onCategoryFailure) throw new Error('Alert check incomplete');
  return sent;
}


// When nobody has alerts on, don't wake the database (Neon free plan compute) more than once an hour.
let noUsersUntil = 0;
export function alertSettingsChanged() { noUsersUntil = 0; }
export async function tickAll(now = Date.now()): Promise<{ users: number; sent: number; errors: string[]; skipped?: string }> {
  return tickUsers(now);
}

async function tickUsers(now: number) {
  if (now < noUsersUntil) return { users: 0, sent: 0, errors: [], skipped: 'no alert users (checked within the hour)' };
  const scope=alertScope();
  if (!scope) {
    // An empty scheduler remains a successful no-op. Never fan out without a binding.
    const active = await pool.query('SELECT 1 FROM alert_settings WHERE enabled OR push_enabled LIMIT 1');
    return {users:0,sent:0,errors:active.rows.length ? ['Recipient unavailable'] : [],skipped:'Missing recipient binding'};
  }
  if (now < scope.start) return {users:0,sent:0,errors:[],skipped:'Before activation'};
  const users = (await loadUsers(scope.owner)).map(u=>({...u,
    tg:!!u.tg && u.chat===scope.chat, push:!!u.push && !!scope.device
  })).filter(u=>u.user_id===scope.owner && (u.tg || u.push));
  if (!users.length) { noUsersUntil = now + 3600000; return { users: 0, sent: 0, errors: [] }; }
  let sent = 0; const errors: string[] = [];
  for (const u of users) {
    try { sent += (await tickUser(u, now, undefined, () => errors.push('Alert category incomplete'))).length; } catch (e) { errors.push('Delivery incomplete'); }
  }
  return { users: users.length, sent, errors };
}
