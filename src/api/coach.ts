import Anthropic from '@anthropic-ai/sdk';
import { Router, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import {readCoachWeek, weekEnding} from '../services/coachWeek';
import pool from '../db';
import { requirePro } from '../middleware/plan';
import { coachFindings } from '../services/coachRules';
import { executionReport, executionStatistics, groupedTrades, type ProjectedExecution } from '../services/executionReports';
import { exchangeDay, instantMs } from '../shared/executionAttribution';
import { getReleases } from '../news/econData';

const router = Router();

// Aggregates only. Each realization belongs to its evidenced exchange closing session.
export async function buildContext(owner: number, account: number, attempt: number | null): Promise<string> {
  const report = await executionReport(owner, account, attempt);
  if (!report.owned) return 'UNAVAILABLE';
  const stats = executionStatistics(report.dated, report.unallocated.length);
  if (!stats.complete) return 'Reported net is unknown. Closing-session or net P&L evidence is incomplete.';
  if (!stats.total_trades) return 'NO_DATA';
  const lines = [
    `Confirmed net ${stats.currency} ${stats.total_pnl} across ${stats.total_trades} closed trades.`,
    `Wins ${stats.wins}, losses ${stats.losses}, breakeven ${stats.breakeven}, win rate ${stats.win_rate}. Profit factor ${stats.profit_factor ?? 'unknown'}.`,
    `Best ${stats.best_trade}, worst ${stats.worst_trade}, average win ${stats.avg_win ?? 'unknown'}, average loss ${stats.avg_loss ?? 'unknown'} (all ${stats.currency}).`,
  ];
  const byDay = new Map<string, ProjectedExecution[]>();
  for (const row of report.dated) {
    const group = byDay.get(row.trade_date);
    if (group) group.push(row);
    else byDay.set(row.trade_date, [row]);
  }
  for (const day of [...byDay.keys()].sort().reverse().slice(0, 10)) {
    const daily = executionStatistics(byDay.get(day)!, 0);
    lines.push(`Exchange closing session ${day}: ${daily.total_trades} trades, net ${stats.currency} ${daily.total_pnl ?? 'unknown'}.`);
  }
  return lines.join('\n');
}

const SYSTEM = `You are a sharp, direct trading coach for a retail futures scalper trading NQ/MNQ (and prop-firm challenges). You are given the trader's REAL aggregated statistics. Coach from the numbers only — cite specific figures. Be concrete and blunt, not generic. Prioritize the single biggest leak. Give 2-4 specific, actionable changes. Prop context: consistency, drawdown discipline, and overtrading are what blow challenges. Keep replies under ~220 words. Never invent numbers not present in the data. If asked something the data can't answer, say so.`;

router.post('/coach', requirePro('the AI coach'), async (req: Request, res: Response) => {
  try {
    const user_id = req.userId!;
    const { account_id, attempt, question, history } = req.body || {};
    if (!account_id || !question) return res.status(400).json({ error: 'account_id and question required' });

    const own = await pool.query('SELECT id, account_name FROM accounts WHERE id=$1 AND user_id=$2', [account_id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });

    if (!process.env.ANTHROPIC_API_KEY) {
      return res.json({ configured: false, answer: 'AI coach is not configured yet. The server needs an ANTHROPIC_API_KEY environment variable set on Railway. Once that is added, I can analyze your trades and answer questions.' });
    }

    const context = await buildContext(user_id!, Number(account_id), attempt === undefined ? null : Number(attempt));
    if (context === 'UNAVAILABLE' || context.startsWith('Reported net is unknown')) {
      return res.json({ configured: true, answer: 'The journal cannot verify financial results for this account and period.' });
    }
    if (context === 'NO_DATA') {
      return res.json({ configured: true, answer: "There's no trade data for this account/attempt yet. Import your trades first, then ask me anything." });
    }

    const priorTurns = Array.isArray(history)
      ? history.filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
              .slice(-8)
              .map((m: any) => ({ role: m.role, content: m.content }))
      : [];

    const anthropic = new Anthropic();
    const msg = await anthropic.messages.create({
      model: 'claude-opus-4-8',
      max_tokens: 1200,
      thinking: { type: 'adaptive' },
      system: SYSTEM,
      messages: [
        { role: 'user', content: `Here is my trading data for account "${own.rows[0].account_name}":\n\n${context}` },
        { role: 'assistant', content: 'Got it — I have your stats in front of me. What do you want to work on?' },
        ...priorTurns,
        { role: 'user', content: String(question) },
      ],
    });

    const answer = msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    res.json({ configured: true, answer: answer || 'No response.' });
  } catch (error: any) {
    const emsg = String(error?.message || error);
    console.error('Coach error:', emsg);
    // Fail gracefully for common operational issues so the UI shows a clean message, not a 500
    if (/credit balance|billing/i.test(emsg)) {
      return res.json({ configured: false, answer: 'The AI coach is temporarily unavailable — the server needs Anthropic API credits topped up. Everything else works normally.' });
    }
    if (/rate.?limit|429|overloaded|529/i.test(emsg)) {
      return res.json({ configured: true, answer: 'The coach is busy right now. Give it a few seconds and ask again.' });
    }
    res.status(500).json({ error: 'Coach failed. Please try again.' });
  }
});

router.get('/coach/week', requirePro('the trading coach'), async (req: Request, res: Response) => {
  const id=(v: unknown) => typeof v==='string' && /^[1-9]\d{0,9}$/.test(v) && Number(v)<=2147483647 ? Number(v) : null;
  const account=id(req.query.account_id), attempt=id(req.query.attempt), trade=id(req.query.trade);
  const range=weekEnding(String(req.query.end??''));
  const offset=req.query.offset===undefined || req.query.offset==='0' ? 0 : id(req.query.offset);
  if (!account || !range || (req.query.attempt!==undefined && !attempt) || (req.query.trade!==undefined && !trade)
    || offset===null || offset>2000) return res.status(400).json({error:'Invalid coaching scope'});
  res.set('Cache-Control','private, no-store');
  try {
    const db=await pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await db.query("SET LOCAL statement_timeout = '4s'");
      const data=await readCoachWeek(db,req.userId!,account,attempt,range,trade,offset);
      await db.query('COMMIT');
      if (!data) return res.status(404).json({error:'Coaching evidence unavailable'});
      res.json(data);
    } catch (error) {
      await db.query('ROLLBACK');throw error;
    } finally {db.release();}
  } catch {res.status(503).json({error:'Coaching evidence temporarily unavailable'});}
});

type CalendarCheck = {
  status: 'off' | 'unavailable' | 'incomplete' | 'complete';
  releases: number[];
  coverage: { source: string; reference: string; from: string; until: string } | null;
};
const categories = ['CPI', 'NFP', 'PPI', 'RETAIL', 'FOMC', 'USD_HIGH_IMPACT'];

// Only server configuration can attest a complete archive. The independently pinned digest
// binds its exact UTF-8 JSON bytes, including category scope, time bounds, source and edition.
async function calendarCheck(window: { before: number; after: number } | null, entries: (number | null)[]): Promise<CalendarCheck> {
  const empty = (status: CalendarCheck['status']): CalendarCheck => ({ status, releases: [], coverage: null });
  if (!window) return empty('off');
  if (!entries.length || entries.some(t => t === null) ||
      ![window.before,window.after].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 240)) return empty('unavailable');
  const raw = process.env.COACH_BLACKOUT_ARCHIVE, digest = process.env.COACH_BLACKOUT_ARCHIVE_SHA256;
  if (!raw && !digest) {
    try { return empty((await getReleases()).length ? 'incomplete' : 'unavailable'); }
    catch { return empty('unavailable'); }
  }
  if (!raw || !digest || createHash('sha256').update(raw, 'utf8').digest('hex') !== digest) return empty('incomplete');
  let archive;
  try { archive = JSON.parse(raw); } catch { return empty('incomplete'); }
  if (archive?.version !== 1 || typeof archive.source !== 'string' || !archive.source.trim() ||
      typeof archive.reference !== 'string' || !archive.reference.trim() || !Array.isArray(archive.events) ||
      !Array.isArray(archive.categories) || archive.categories.length !== categories.length ||
      !categories.every(c => archive.categories.includes(c))) return empty('incomplete');
  const from = instantMs(archive.from), until = instantMs(archive.until);
  // A release can affect the entry if entry - after < release <= entry + before.
  if (from === null || until === null || from >= until ||
      entries.some(t => t! - window.after * 60000 < from || t! + window.before * 60000 >= until)) return empty('incomplete');
  const releases: number[] = [];
  for (const event of archive.events) {
    const utc = instantMs(event?.utc);
    if (!categories.includes(event?.category) || utc === null || utc < from || utc >= until) return empty('incomplete');
    releases.push(utc);
  }
  return { status: 'complete', releases, coverage: { source: archive.source, reference: archive.reference,
    from: archive.from, until: archive.until } };
}

// Aggregate each identified trade once. An unlocated legacy close can belong to this scope.
router.get('/coach/findings', async (req: Request, res: Response) => {
  const acc = Number(req.query.account_id);
  const attempt = req.query.attempt == null ? null : Number(req.query.attempt);
  if (!Number.isSafeInteger(acc) || acc < 1 || (attempt !== null && (!Number.isSafeInteger(attempt) || attempt < 1))) {
    return res.status(400).json({ error: 'Invalid account or attempt' });
  }
  try {
    const a = await pool.query(
      `SELECT prop_daily_loss_limit, news_blackout_before_min, news_blackout_after_min, currency
       FROM accounts WHERE id = $1 AND user_id = $2`, [acc, req.userId]);
    if (!a.rows.length) return res.status(404).json({ error: 'Account not found' });
    const report = await executionReport(req.userId!, acc, attempt);
    if (!report.owned) return res.status(404).json({ error: 'Account or attempt unavailable' });
    const account = a.rows[0];
    const blackout = account.news_blackout_before_min != null || account.news_blackout_after_min != null
      ? { before: Number(account.news_blackout_before_min ?? 0), after: Number(account.news_blackout_after_min ?? 0) } : null;
    const uncheckedStatus = blackout ? 'unavailable' : 'off';
    const grouped = groupedTrades(report.dated);
    const result = { trades: grouped.length, currency: account.currency, unallocated: report.unallocated.length };
    const unknown = () => res.json({ ...result, complete: false, chronologyAvailable: false, blackoutStatus: uncheckedStatus, blackoutCoverage: null, findings: [] });
    if (report.unallocated.length || grouped.some(row => row.net === null)) return unknown();

    // Rule sums run in integer account cents. Bound the absolute sum before numeric arithmetic.
    const magnitude = grouped.reduce((sum, row) => sum + (row.net! < 0n ? -row.net! : row.net!), 0n);
    if (magnitude > BigInt(Number.MAX_SAFE_INTEGER)) return unknown();
    const trades = grouped.map(row => {
      const exit = instantMs(row.close_instant);
      const fills = row.price_basis === 'execution' && Array.isArray(row.entries) ? row.entries : [];
      const times = fills.map(f => instantMs(f?.instantUtc));
      const entry = exit !== null && times.length && times.every((v): v is number => v !== null && v <= exit)
        ? times.reduce((first, v) => Math.min(first, v), Infinity) : null;
      const day = entry === null ? null : exchangeDay(row.delivery_contract, entry);
      return { id: row.id, day, entry, exit, pnl: Number(row.net!), qty: row.quantity == null ? null : Number(row.quantity),
        tags: row.tags ?? [], sameSession: day !== null && day === row.trade_date };
    });

    // Entry-order rules require the prior outcome to have been known at the next entry.
    // Close-only attempt membership cannot establish the opening run.
    const ordered = [...trades].sort((x, y) => (x.entry ?? Infinity) - (y.entry ?? Infinity));
    const chronologyAvailable = attempt === null && ordered.every((row, i) => row.sameSession && row.entry !== null &&
      row.exit !== null && (!i || (ordered[i - 1].exit !== null && ordered[i - 1].exit! < row.entry)));
    const calendar = await calendarCheck(blackout, trades.map(row => row.entry));
    const findings = coachFindings(trades, {
      chronological: chronologyAvailable,
      dailyLossLimit: account.prop_daily_loss_limit == null ? null : Math.round(Number(account.prop_daily_loss_limit) * 100),
      blackout: calendar.status === 'complete' ? blackout : null, releasesUtc: calendar.releases,
    }).map(f => ({ ...f, pnl: f.pnl / 100, avg: f.avg / 100 }));
    res.json({ ...result, complete: true, chronologyAvailable, blackoutStatus: calendar.status, blackoutCoverage: calendar.coverage, findings });
  } catch (error) {
    console.error('[coach/findings]', (error as Error).message);
    res.status(500).json({ error: 'Could not compute the findings' });
  }
});

export default router;
