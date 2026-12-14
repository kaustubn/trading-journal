// Telegram alert settings + the scheduler tick: /api/alerts
//   GET  /settings, PUT /settings, POST /test, POST /preview-brief  (signed in)
//   POST /tick  (service authenticated, called by .github/workflows/alerts-tick.yml; idempotent, sends only what is due, once)
import { Router, Request, Response } from 'express';
import pool from '../db';
import { verifyToken } from '../middleware/auth';
import { encrypt, decrypt } from '../utils/crypto';
import { sendTelegram, briefText, AlertUser, alertSettingsChanged, tickAll } from '../services/alertsEngine';
import { publicKey, subscribe, unsubscribe, devices, pushUser } from '../services/webPush';
import { schedulerHandler } from '../services/alertScheduler';
import { TIME_RE, validTz } from '../shared/quietHours';

const router = Router();
const fail = (res: Response, where: string, _e: unknown) => { console.warn('[alerts] request failed', where); res.status(500).json({error:'Alert request failed'}); };

// The scheduler requires explicit enablement and a service credential.
const scheduled = schedulerHandler(tickAll);
router.post('/tick', (req,res) => process.env.ALERT_SCHEDULER_ENABLED === '1' ? scheduled(req,res) : res.sendStatus(503));

router.use(verifyToken);
// Delivery and device registration stay closed pending the delivery-specific release gates.
router.use(['/push/test','/test','/preview-brief'], (_req,res) => res.sendStatus(503));

const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const CHAT_RE = /^-?\d{3,20}$/;

async function settingsOf(userId: number) {
  const r = await pool.query('SELECT * FROM alert_settings WHERE user_id = $1', [userId]);
  return r.rows[0] ?? null;
}
const publicView = (x: any) => x ? {
  enabled: x.enabled, hasToken: !!x.telegram_token, chat: x.telegram_chat, account_id: x.account_id,
  news: x.news, earnings: x.earnings, rules: x.rules, prop: x.prop, brief: x.brief, lead_min: x.lead_min,
  push_enabled: !!x.push_enabled, headlines: x.headlines !== false, bigmove: x.bigmove !== false, bigmove_pct: Number(x.bigmove_pct ?? 0.6),
  quiet_on: x.quiet_on !== false, quiet_from: String(x.quiet_from ?? '22:00').trim(), quiet_to: String(x.quiet_to ?? '05:00').trim(), quiet_tz: x.quiet_tz || 'BC',
} : { enabled: false, hasToken: false, chat: null, account_id: null, news: true, earnings: true, rules: true, prop: true, brief: true, lead_min: 15,
  push_enabled: false, headlines: true, bigmove: true, bigmove_pct: 0.6, quiet_on: true, quiet_from: '22:00', quiet_to: '05:00', quiet_tz: 'BC' };

router.get('/settings', async (req: Request, res: Response) => {
  try { const settings=publicView(await settingsOf(req.userId!));
    const summary=await pool.query(`SELECT count(*)::int AS count FROM alert_log
      WHERE user_id=$1 AND attempt_count>0 AND delivery_outcome IN ('held','partial')`,[req.userId]);
    res.json({settings:{...settings,unconfirmedDeliveries:summary.rows[0].count}}); } catch (e) { fail(res, 'settings', e); }
});

// PUT /settings {token?, chat, enabled, account_id, news, earnings, rules, prop, brief, lead_min}. An empty token keeps the saved one.
router.put('/settings', async (req: Request, res: Response) => {
  const b = req.body || {};
  const token = typeof b.token === 'string' ? b.token.trim() : '';
  const chat = b.chat == null ? null : String(b.chat).trim();
  if (token && !TOKEN_RE.test(token)) return res.status(400).json({ error: 'That does not look like a Telegram bot token (123456789:ABC…).' });
  if (chat && !CHAT_RE.test(chat)) return res.status(400).json({ error: 'The chat id is a number, like 123456789 (or -100… for a group).' });
  const lead = Number(b.lead_min ?? 15);
  if (!(Number.isInteger(lead) && lead >= 5 && lead <= 120)) return res.status(400).json({ error: 'Minutes before a release: 5 to 120.' });
  const acc = b.account_id == null || b.account_id === '' ? null : Number(b.account_id);
  try {
    if (acc != null) {
      const own = await pool.query('SELECT 1 FROM accounts WHERE id = $1 AND user_id = $2', [acc, req.userId]);
      if (!own.rows.length) return res.status(404).json({ error: 'Account not found' });
    }
    const prev = await settingsOf(req.userId!);
    const enc = token ? encrypt(token) : prev?.telegram_token ?? null;
    const pct = Number(b.bigmove_pct ?? prev?.bigmove_pct ?? 0.6);
    if (!(pct >= 0.2 && pct <= 5)) return res.status(400).json({ error: 'Fast-move alert: 0.2% to 5%.' });
    const flag = (k: string, def: boolean) => (typeof b[k] === 'boolean' ? b[k] : prev?.[k] ?? def);
    const qFrom = String(b.quiet_from ?? prev?.quiet_from ?? '22:00').trim(), qTo = String(b.quiet_to ?? prev?.quiet_to ?? '05:00').trim();
    const qTz = String(b.quiet_tz ?? prev?.quiet_tz ?? 'BC');
    if (!TIME_RE.test(qFrom) || !TIME_RE.test(qTo)) return res.status(400).json({ error: 'Quiet hours: times like 22:00 and 05:00.' });
    if (!validTz(qTz)) return res.status(400).json({ error: 'Quiet hours: unknown time zone.' });
    await pool.query(
      `INSERT INTO alert_settings (user_id, telegram_token, telegram_chat, enabled, account_id, news, earnings, rules, prop, brief, lead_min,
         push_enabled, headlines, bigmove, bigmove_pct, quiet_on, quiet_from, quiet_to, quiet_tz, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW())
       ON CONFLICT (user_id) DO UPDATE SET telegram_token=$2, telegram_chat=$3, enabled=$4, account_id=$5, news=$6, earnings=$7, rules=$8, prop=$9, brief=$10, lead_min=$11,
         push_enabled=$12, headlines=$13, bigmove=$14, bigmove_pct=$15, quiet_on=$16, quiet_from=$17, quiet_to=$18, quiet_tz=$19, updated_at=NOW()`,
      [req.userId, enc, chat || null, !!b.enabled && !!enc && !!chat, acc, b.news !== false, b.earnings !== false, b.rules !== false, b.prop !== false, b.brief !== false, lead,
        flag('push_enabled', false), flag('headlines', true), flag('bigmove', true), pct, flag('quiet_on', true), qFrom, qTo, qTz]);
    alertSettingsChanged();
    res.json({ settings: publicView(await settingsOf(req.userId!)) });
  } catch (e) { fail(res, 'settings put', e); }
});

// ---- app notifications (Web Push) ----
router.get('/push/key', async (_req: Request, res: Response) => {
  try { res.json({ key: await publicKey() }); } catch (e) { fail(res, 'push key', e); }
});
router.get('/push/devices', async (req: Request, res: Response) => {
  try { res.json({ devices: await devices(req.userId!) }); }
  catch (e) { fail(res, 'push devices', e); }
});
// POST /push/subscribe {subscription, label}: this device gets notifications; turns push on for the user
router.post('/push/subscribe', async (req: Request, res: Response) => {
  try {
    await subscribe(req.userId!, req.body?.subscription, String(req.body?.label ?? ''), true);
    alertSettingsChanged();
    res.json({ ok: true, settings: publicView(await settingsOf(req.userId!)) });
  } catch (e: any) { if (e?.status === 409) return res.status(409).json({error:'Device subscription unavailable'}); if (e?.status === 400) return res.status(400).json({error:'Invalid subscription'}); fail(res, 'push subscribe', e); }
});
router.post('/push/unsubscribe', async (req: Request, res: Response) => {
  try { await unsubscribe(req.userId!, String(req.body?.endpoint ?? '')); res.json({ ok: true }); } catch (e) { fail(res, 'push unsubscribe', e); }
});
router.post('/push/test', async (req: Request, res: Response) => {
  try {
    const n = await pushUser(req.userId!, { title: '✅ Notifications are on', body: 'Big news, releases and fast NQ moves will show up here.', tag: 'test' });
    if (!n) return res.status(400).json({ error: 'No device has notifications on yet.' });
    res.json({ ok: true, devices: n });
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

router.post('/test', async (req: Request, res: Response) => {
  try {
    const s = await settingsOf(req.userId!);
    if (!s?.telegram_token || !s?.telegram_chat) return res.status(400).json({ error: 'Save a bot token and chat id first.' });
    await sendTelegram(String(decrypt(s.telegram_token)), s.telegram_chat, '✅ Test from your trading journal. Alerts will arrive here.');
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

// POST /preview-brief — the morning brief as text (also sends it when {send: true})
router.post('/preview-brief', async (req: Request, res: Response) => {
  try {
    const s = await settingsOf(req.userId!);
    const u: AlertUser = { user_id: req.userId!, token: s?.telegram_token ? String(decrypt(s.telegram_token)) : '', chat: s?.telegram_chat ?? '',
      account_id: s?.account_id ?? (req.body?.account_id ? Number(req.body.account_id) : null), news: true, earnings: true, rules: true, prop: true, brief: true, lead_min: 15 };
    if (u.account_id) {
      const own = await pool.query('SELECT 1 FROM accounts WHERE id = $1 AND user_id = $2', [u.account_id, req.userId]);
      if (!own.rows.length) u.account_id = null;
    }
    const text = await briefText(u);
    if (req.body?.send) {
      if (!u.token || !u.chat) return res.status(400).json({ error: 'Save a bot token and chat id first.', text });
      await sendTelegram(u.token, u.chat, text);
    }
    res.json({ text });
  } catch (e) { fail(res, 'preview', e); }
});

export default router;
