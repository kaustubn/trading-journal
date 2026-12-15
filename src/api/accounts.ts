import profiles from './profiles';
import { accountKinds } from '../shared/riskProfile';
import { executionReport, executionStatistics } from '../services/executionReports';
import {getPropStatus} from '../services/propStatus';
import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import pool from '../db';
import { replaceCredentials } from '../services/replaceCredentials';
import { encrypt } from '../utils/crypto';
import { getPlan, FREE_MAX_ACCOUNTS } from '../middleware/plan';
import { bufferLevel, DdType } from '../shared/propRules';
import { computeEvalStatus, splitByWindow } from '../shared/evalGuard';

// Optional positive money input: undefined = not sent, null = cleared, number = value. Anything else is invalid.
function moneyInput(v: unknown): number | null | undefined | 'bad' {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n < 1e9 && Math.round(n * 100) / 100 === n ? n : 'bad';
}
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDay(day: unknown): day is string {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return false;
  const d = new Date(day + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

const router = Router();
router.use(profiles);

// Get all accounts for user
router.get('/accounts', async (req: Request, res: Response) => {
  try {
    const user_id = req.userId;

    // Never send credential secrets to the client — expose only whether creds exist
    const result = await pool.query(
      `SELECT a.*, EXISTS (SELECT 1 FROM broker_credentials bc WHERE bc.account_id=a.id) AS has_credentials
       FROM accounts a
       WHERE a.user_id = $1
       ORDER BY a.created_at DESC`,
      [user_id]
    );

    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error fetching accounts:', error);
    res.status(500).json({ error: 'Failed to fetch accounts' });
  }
});

// Link new broker account
router.post('/accounts', async (req: Request, res: Response) => {
  try {
    const { broker, account_number, account_name, api_key, api_secret, access_token, account_type, currency } = req.body;
    const user_id = req.userId;
    const fields = [api_key, api_secret, access_token];
    if (fields.some(value => value != null && typeof value !== 'string')) {
      return res.status(400).json({ error: 'Credential fields must be strings' });
    }
    const webhookToken = crypto.randomBytes(24).toString('hex');
    const type = [...accountKinds, 'simulation', 'live'].includes(account_type) ? account_type : 'live';
    const cur = currency == null ? null : currency;
    if (cur!==null && (typeof cur!=='string' || !/^[A-Z]{3}$/.test(cur))) return res.status(400).json({error:'Use a three-letter currency code'});

    // Free tier: cap number of accounts
    const plan = await getPlan(user_id);
    if (plan !== 'pro') {
      const cnt = await pool.query('SELECT COUNT(*)::int AS n FROM accounts WHERE user_id = $1', [user_id]);
      if (cnt.rows[0].n >= FREE_MAX_ACCOUNTS) {
        return res.status(402).json({ error: `Free plan is limited to ${FREE_MAX_ACCOUNTS} account. Upgrade to Pro for unlimited accounts.`, upgrade: true });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Create account
      const accountResult = await client.query(
        `INSERT INTO accounts (user_id, broker, account_number, account_name, status, webhook_token, account_type, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [user_id, broker, account_number, account_name || account_number, 'active', webhookToken, type, cur]
      );

      const account = accountResult.rows[0];

      // Every account starts with "Attempt 1" so trades have somewhere to land
      await client.query(
        `INSERT INTO account_attempts (account_id, seq, label, status) VALUES ($1, 1, 'Attempt 1', 'active')`,
        [account.id]
      );

      // Store credentials (only if provided — webhook/manual accounts need none)
      if (fields.some(Boolean)) {
        const encrypted = fields.map(value => {
          if (!value) return null;
          const stored = encrypt(value);
          if (!stored || !/^enc:v[12]:/.test(stored)) throw new Error('Credential encryption failed');
          return stored;
        });
        await client.query(
          `INSERT INTO broker_credentials (account_id, api_key, api_secret, access_token)
           VALUES ($1, $2, $3, $4)`,
          [account.id, ...encrypted]
        );
      }

      await client.query('COMMIT');

      res.json({ data: account });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Account creation failed');
    res.status(500).json({ error: 'Failed to create account' });
  }
});

router.patch('/accounts/:id/credentials', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (typeof req.params.id !== 'string') return res.status(400).json({ error: 'Invalid account' });
    const code = await replaceCredentials(pool, req.userId, req.params.id, req.get('Idempotency-Key'), req.body);
    if (code === 200) return res.json({ success: true });
    return res.status(code).json({ error: code === 409 ? 'Request already applied' :
      code === 400 ? 'Invalid replacement' : 'Account unavailable' });
  } catch {
    return res.status(500).json({ error: 'Could not confirm replacement' });
  }
});

// Rename an account
router.put('/accounts/:id/name', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const name = String(req.body?.account_name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    await pool.query('UPDATE accounts SET account_name = $1 WHERE id = $2', [name.slice(0, 100), id]);
    res.json({ success: true, account_name: name });
  } catch (error: any) {
    console.error('Rename account error:', error);
    res.status(500).json({ error: 'Failed to rename account' });
  }
});

// Delete an entire account (cascades to its trades, attempts, events, credentials, notes)
router.delete('/accounts/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const own = await pool.query('SELECT id, account_name FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    await pool.query('DELETE FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    res.json({ success: true, deleted: own.rows[0].account_name });
  } catch (error: any) {
    console.error('Delete account error:', error);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

// Clear ALL trades for an account (wipe & re-import)
router.delete('/accounts/:id/trades', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    const del = await pool.query('DELETE FROM trades WHERE account_id = $1', [id]);
    res.json({ success: true, deleted: del.rowCount });
  } catch (error: any) {
    console.error('Clear trades error:', error);
    res.status(500).json({ error: 'Failed to clear trades' });
  }
});

// Mark / unmark a day as a blow-up (or other account event) on the prop account
router.post('/accounts/:id/events', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const { date, type = 'blown', note } = req.body;
    if (!date) return res.status(400).json({ error: 'date required' });
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    await pool.query(
      `INSERT INTO account_events (account_id, event_date, type, note) VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_id, event_date, type) DO UPDATE SET note = EXCLUDED.note`,
      [id, date, type, note ?? null]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error('Add event error:', error);
    res.status(500).json({ error: 'Failed to add event' });
  }
});

router.delete('/accounts/:id/events', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const { date, type = 'blown' } = req.query;
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    await pool.query('DELETE FROM account_events WHERE account_id = $1 AND event_date = $2 AND type = $3', [id, date, type]);
    res.json({ success: true });
  } catch (error: any) {
    console.error('Delete event error:', error);
    res.status(500).json({ error: 'Failed to delete event' });
  }
});

// Set the account's "trading day starts at" hour (futures session roll). 0 = normal midnight.
router.put('/accounts/:id/day-boundary', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    let hour = parseInt(String(req.body?.hour));
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) hour = 0;
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    await pool.query('UPDATE accounts SET day_boundary_hour = $1 WHERE id = $2', [hour, id]);
    res.json({ success: true, hour });
  } catch (error: any) {
    console.error('Set day boundary error:', error);
    res.status(500).json({ error: 'Failed to set day boundary' });
  }
});

// Allow initial assignment. Never relabel a profile or closing balance in a different currency.
router.put('/accounts/:id/currency', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const cur = req.body.currency;
    if (typeof cur!=='string' || !/^[A-Z]{3}$/.test(cur)) return res.status(400).json({error:'Use a three-letter currency code'});
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    const changed=await pool.query(
      `UPDATE accounts SET currency=$1 WHERE id=$2 AND user_id=$3 AND (currency IS NULL OR currency=$1 OR (
        NOT EXISTS (SELECT FROM account_rules WHERE account_id=$2 AND risk_profile IS NOT NULL) AND
        NOT EXISTS (SELECT FROM account_attempts WHERE account_id=$2 AND risk_profile IS NOT NULL) AND
        NOT EXISTS (SELECT FROM eval_closes WHERE account_id=$2)))`,[cur,id,user_id]);
    if (!changed.rowCount) return res.status(409).json({error:'Existing profiles or recorded balances use the original currency.'});
    res.json({ success: true, currency: cur });
  } catch (error: any) {
    console.error('Set currency error:', error);
    res.status(500).json({ error: 'Failed to set currency' });
  }
});

// Clock zones an account's trade times can be recorded in (NULL = New York)
export const ACCOUNT_TIMEZONES: { value: string; label: string }[] = [
  { value: 'America/New_York', label: 'New York (ET)' },
  { value: 'America/Chicago', label: 'Chicago (CT)' },
  { value: 'BC', label: 'BC (UTC-7, no DST since Mar 2026)' },
  { value: 'America/Vancouver', label: 'Vancouver (Pacific)' },
  { value: 'Europe/London', label: 'London' },
  { value: 'Asia/Kolkata', label: 'India (IST)' },
  { value: 'UTC', label: 'UTC' },
];

// Set the clock zone an account's trade times are recorded in
router.put('/accounts/:id/timezone', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const raw = req.body?.timezone;
    let timezone: string | null;
    if (raw === null || raw === undefined || raw === '') {
      timezone = null;
    } else if (typeof raw === 'string' && ACCOUNT_TIMEZONES.some(z => z.value === raw)) {
      timezone = raw;
    } else {
      return res.status(400).json({ error: 'Unsupported timezone' });
    }
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(404).json({ error: 'Account not found' });
    await pool.query('UPDATE accounts SET timezone = $1 WHERE id = $2', [timezone, id]);
    res.json({ ok: true, timezone });
  } catch (error: any) {
    console.error('Set timezone error:', error);
    res.status(500).json({ error: 'Failed to set timezone' });
  }
});

// Set estimated cost/charges per round-trip trade (for true net P&L)
router.put('/accounts/:id/cost', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const { cost_per_trade, micro_cost_per_trade } = req.body;
    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    if (micro_cost_per_trade !== undefined) {
      await pool.query('UPDATE accounts SET cost_per_trade = $1, micro_cost_per_trade = $2 WHERE id = $3',
        [Number(cost_per_trade) || 0, Number(micro_cost_per_trade) || 0, id]);
    } else {
      await pool.query('UPDATE accounts SET cost_per_trade = $1 WHERE id = $2', [Number(cost_per_trade) || 0, id]);
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error('Set cost error:', error);
    res.status(500).json({ error: 'Failed to set cost' });
  }
});

// Set prop-firm rules for an account
router.put('/accounts/:id/prop-rules', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user_id = req.userId;
    const { starting_balance, profit_target, max_drawdown, daily_loss_limit, trailing, consistency_pct, min_trading_days, dd_type, lock_at_start, preset } = req.body;
    const ddType: DdType = dd_type === 'eod' || dd_type === 'intraday' || dd_type === 'static' ? dd_type : (trailing === false ? 'static' : 'intraday');
    const presetId = typeof preset === 'string' && /^[a-z0-9-]{1,40}$/.test(preset) ? preset : null;

    // Eval Guard fields are optional: an older client that does not send them leaves them unchanged.
    const lockTrigger = moneyInput(req.body.lock_trigger), lockFloor = moneyInput(req.body.lock_floor);
    const dailyStop = moneyInput(req.body.daily_stop);
    if (lockTrigger === 'bad' || lockFloor === 'bad' || dailyStop === 'bad')
      return res.status(400).json({ error: 'Lock and daily stop must be positive dollar amounts' });
    if ((lockTrigger === null) !== (lockFloor === null) && lockTrigger !== undefined && lockFloor !== undefined)
      return res.status(400).json({ error: 'Set both the lock trigger and the lock floor, or neither' });
    if (typeof lockTrigger === 'number' && typeof lockFloor === 'number' && lockFloor >= lockTrigger)
      return res.status(400).json({ error: 'The lock floor must be below the lock trigger' });

    const own = await pool.query('SELECT id FROM accounts WHERE id = $1 AND user_id = $2', [id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });

    if (lockTrigger !== undefined || lockFloor !== undefined || dailyStop !== undefined) {
      await pool.query(
        `UPDATE accounts SET
           prop_lock_trigger = CASE WHEN $2 THEN $3::numeric ELSE prop_lock_trigger END,
           prop_lock_floor   = CASE WHEN $2 THEN $4::numeric ELSE prop_lock_floor END,
           prop_daily_stop   = CASE WHEN $5 THEN $6::numeric ELSE prop_daily_stop END
         WHERE id = $1 AND user_id = $7`,
        [id, lockTrigger !== undefined && lockFloor !== undefined, lockTrigger ?? null, lockFloor ?? null,
         dailyStop !== undefined, dailyStop ?? null, user_id]);
    }

    await pool.query(
      `UPDATE accounts SET prop_starting_balance=$1, prop_profit_target=$2,
         prop_max_drawdown=$3, prop_daily_loss_limit=$4, prop_trailing=$5,
         prop_consistency_pct=$6, prop_min_trading_days=$7, prop_dd_type=$9, prop_lock_at_start=$10, prop_preset=$11 WHERE id=$8`,
      [starting_balance ?? null, profit_target ?? null, max_drawdown ?? null,
       daily_loss_limit ?? null, ddType !== 'static',
       consistency_pct ?? null, min_trading_days ?? null, id, ddType, lock_at_start === true, presetId]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error('Set prop rules error:', error);
    res.status(500).json({ error: 'Failed to save prop rules' });
  }
});

// Live prop-firm standing: computes equity curve from trades vs the account's rules
router.get('/accounts/:id/prop-status', async (req: Request, res: Response) => {
  const valid = (raw: unknown) => typeof raw === 'string' && /^[1-9]\d*$/.test(raw) && Number(raw) <= 2147483647;
  if (!valid(req.params.id) || (req.query.attempt !== undefined && !valid(req.query.attempt)))
    return res.status(400).json({error:'Invalid account or attempt'});
  const id=Number(req.params.id), owner=req.userId!, attempt=req.query.attempt === undefined ? undefined : Number(req.query.attempt);
  const client=await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const standing=await getPropStatus(id,owner,attempt,new Date(),client);
    if (!standing || (attempt !== undefined && standing.attemptId !== attempt)) {
      await client.query('ROLLBACK');
      return res.status(403).json({error:'Account or attempt unavailable'});
    }
    const numbers=(await client.query('SELECT prop_lock_trigger,prop_lock_floor,prop_daily_stop FROM accounts WHERE id=$1 AND user_id=$2',[id,owner])).rows[0];
    const money=(v:unknown)=>v == null ? null : Number(v);
    const config={lockTrigger:money(numbers.prop_lock_trigger),lockFloor:money(numbers.prop_lock_floor),dailyStop:money(numbers.prop_daily_stop)};
    if (standing.profile) {
      config.lockTrigger=standing.profile.rules.lockTrigger ?? null;
      config.lockFloor=config.lockTrigger == null ? null : standing.profile.rules.lock ?? null;
    }
    let evalGuard=null;
    if (standing.ddType==='eod' && standing.maxDrawdown!=null) {
      const all=(await client.query(`SELECT to_char(day,'YYYY-MM-DD') AS day,balance FROM eval_closes WHERE account_id=$1 ORDER BY day`,[id])).rows.map(r=>({day:String(r.day),balance:Number(r.balance)}));
      let closes=all, ignored=null;
      if (attempt!==undefined || standing.profile && standing.attemptId) {
        const win=(await client.query(`SELECT to_char(started_at,'YYYY-MM-DD') AS first,to_char(ended_at,'YYYY-MM-DD') AS last FROM account_attempts WHERE account_id=$1 AND id=$2`,[id,attempt ?? standing.attemptId])).rows[0];
        const split=splitByWindow(all,win.first,win.last);
        closes=split.inside;
        if(split.outside.length) ignored={count:split.outside.length,days:split.outside.map(c=>c.day)};
      }
      const from=standing.profile?.rules.startDate;
      if (from) closes=closes.filter(c=>c.day>=from);
      // A configured trading day can label a manual close. It cannot attest firm standing.
      const today=standing.profile ? standing.configuredRisk.day : standing.firmToday;
      const status=standing.firmToday && today && standing.startingBalance!=null && standing.target!=null ? computeEvalStatus({
        ...config,start:Number(standing.startingBalance),target:Number(standing.target),maxLoss:Number(standing.maxDrawdown),
        consistencyPct:money(standing.consistencyPct),dailyLossLimit:money(standing.dailyLossLimit)
      },closes,{day:today,pnl:standing.todayPnl}) : null;
      evalGuard={config,today,closes,ignored,status,currency:standing.currency};
    }
    await client.query('COMMIT');
    const level=standing.drawdownBreached===true ? 'breached' : standing.drawdownHeadroom!==null && standing.maxDrawdown>0 ? bufferLevel(standing.drawdownHeadroom,Number(standing.maxDrawdown)) : null;
    res.json({data:{...standing,...config,evalGuard,bufferLevel:level}});
  } catch {
    await client.query('ROLLBACK').catch(()=>{});
    res.status(500).json({error:'Failed to compute prop status'});
  } finally {client.release();}
});

// Eval Guard: record the broker's end-of-day closing balance for a day (upsert)
router.put('/accounts/:id/eval-closes', async (req: Request, res: Response) => {
  try {
    const { day, balance } = req.body ?? {};
    const value = moneyInput(balance);
    if (!validDay(day) || typeof value !== 'number')
      return res.status(400).json({ error: 'Enter a date (YYYY-MM-DD) and a positive closing balance' });
    const result = await pool.query(
      `INSERT INTO eval_closes (account_id, day, balance)
       SELECT a.id, $3::date, $4 FROM accounts a WHERE a.id = $1 AND a.user_id = $2 AND $3::date <= CURRENT_DATE + 1
       ON CONFLICT (account_id, day) DO UPDATE SET balance = EXCLUDED.balance, updated_at = NOW()
       RETURNING to_char(day,'YYYY-MM-DD') AS day, balance`,
      [req.params.id, req.userId, day, value]);
    if (!result.rows.length) return res.status(403).json({ error: 'Account not found or date in the future' });
    res.json({ success: true, data: { day: result.rows[0].day, balance: Number(result.rows[0].balance) } });
  } catch (error) {
    console.error('Save eval close error:', error);
    res.status(500).json({ error: 'Failed to save closing balance' });
  }
});

// Eval Guard: remove one day's closing balance
router.delete('/accounts/:id/eval-closes/:day', async (req: Request, res: Response) => {
  try {
    if (!validDay(req.params.day)) return res.status(400).json({ error: 'Invalid date' });
    const result = await pool.query(
      `DELETE FROM eval_closes c USING accounts a
       WHERE c.account_id = a.id AND a.id = $1 AND a.user_id = $2 AND c.day = $3::date`,
      [req.params.id, req.userId, req.params.day]);
    if (!result.rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Delete eval close error:', error);
    res.status(500).json({ error: 'Failed to delete closing balance' });
  }
});


router.get('/accounts/:id/stats', async (req: Request, res: Response) => {
  try {
    const account = Number(req.params.id);
    if (!Number.isSafeInteger(account) || account <= 0) return res.status(400).json({ error: 'Invalid account' });

    const report = await executionReport(req.userId!, account, null);
    if (!report.owned) return res.status(403).json({ error: 'Unauthorized' });

    const stats = executionStatistics(report.dated, report.unallocated.length);
    res.json({ data: { ...stats, max_win: stats.best_trade, max_loss: stats.worst_trade } });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

export default router;
