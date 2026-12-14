import { executionReport, groupedTrades } from '../services/executionReports';
import { modeledOriginSql } from '../db/tradeOrigin';
import { genuineDateSql, reportEvidenceSql, sessionTimestamp } from '../db/reportEvidence';
import { confirmedCents, dailyReports, reportMoney } from '../shared/dailyReports';
import { COLS, packTradePage, PAGE_SIZE, SortKey, orderedTradeLogRows, tradeLogView, tradeLogCsv } from '../shared/tradeLog';
import { Router, Request, Response } from 'express';
import pool from '../db';
import { randomUUID } from 'node:crypto';
import { journalR, instrumentSpec, malformedDeliverySymbol } from '../shared/financialEngine';
import { accountGross, tradeEvidence } from '../shared/tradeEvidence';
import { instantMs } from '../shared/executionAttribution';
import { tradeCache } from '../cache';
import { getCurrentAttemptId } from './attempts';

const router = Router();

// Keep the original recorded amount separate, including for historical CSV exports.
function priced(t: Record<string,any>, dayNet?: Map<number,number|null>) {
  const {valuation, ...row}=t;
  const cents = (basis:'gross'|'net') => !valuation ? null : confirmedCents({...valuation,
    currency:row.currency,account_id:row.account_id,trade_date:''}, basis);
  const gross=cents('gross'), net=cents('net');
  const net_pnl = dayNet ? dayNet.get(row.id) ?? null : net===null?null:reportMoney(net,0);
  return {...row, net_pnl, net_r:journalR({...row,side:valuation?.side,delivery_contract:valuation?.delivery_contract},net_pnl),
    gross_pnl:gross===null?null:reportMoney(gross,0)};
}
// A different owner, query, or data revision gets a new array from projectOwned.
// Keep the projection only while that exact cache entry remains reachable.
type LogRows = readonly Readonly<Record<string, any>>[];
const netRows = new WeakMap<LogRows, LogRows>();
function netViewRows(rows: LogRows): LogRows {
  const hit = netRows.get(rows);
  if (hit) return hit;
  const result = rows.map(r => {
    const entry = priced(r);
    return {...entry, recorded_pnl: r.pnl, pnl: entry.net_pnl};
  });
  netRows.set(rows, result);
  return result;
}

function logRow(t: Readonly<Record<string, any>>, table: boolean) {
  if (!table) return {...t, pnl: t.recorded_pnl};
  // The table and its edit dialog use the recorded amount, net and net R.
  const {broker_trade_id, recorded_pnl, gross_pnl, attempt_id, ...visible} = t;
  return {...visible, pnl: recorded_pnl};
}

const logValuation = `a.currency, CASE WHEN t.financial_evidence IS NOT NULL AND NOT ${modeledOriginSql}
  THEN (SELECT row_to_json(e) FROM (SELECT ${reportEvidenceSql},
    t.financial_evidence->>'closeInstantUtc' AS "valuationInstant", t.financial_evidence->>'side' AS side) e) END AS valuation`;

// Get trades by date and account
router.get('/trades', async (req: Request, res: Response) => {
  try {
    const { date, account_id, attempt } = req.query;
    const user_id = req.userId;

    // Exclude the heavy screenshot blob from the list; expose a flag instead
    const netView=req.query.basis==='net';
    const projection=netView || req.query.page===undefined ? logValuation+', ' : '';
    let query = `
      SELECT ${projection}t.id, t.account_id, t.broker_trade_id, t.symbol, t.entry_time, t.exit_time,
             t.entry_price, t.exit_price, t.quantity, t.pnl, t.setup_tag, t.notes,
             t.tags, t.stop_loss, t.target, t.rating, t.grade, t.attempt_id,
             t.session, t.test_type, t.timeframe, t.tf_align, t.planned_rr,
             (t.screenshot IS NOT NULL OR t.screenshots IS NOT NULL) AS has_screenshot
      FROM trades t
      JOIN accounts a ON t.account_id = a.id
      WHERE a.user_id = $1
    `;
    const params: any[] = [user_id];

    if (req.query.page !== undefined && date) return res.status(400).json({error:'A Trade Log page uses an account and optional attempt'});
    let dayNet: Map<number,number|null> | undefined;
    if (date && req.query.basis !== 'journal-activity') {
      const report = await executionReport(user_id!,account_id ? Number(account_id) : null,attempt ? Number(attempt) : null);
      const selected = groupedTrades(report.dated.filter(t => t.trade_date === date));
      dayNet = new Map(selected.map(t => [t.id,t.net === null ? null : reportMoney(t.net,0)]));
      const ids = selected.map(t => t.id);
      query += ' AND t.id = ANY($2::int[])';
      params.push(ids);
    }
    if (!date && req.query.exclude_practice === '1') query += ` AND NOT ${modeledOriginSql}`;
    if (date && req.query.basis === 'journal-activity') {
      query += ` AND NOT ${modeledOriginSql} AND ${genuineDateSql} AND DATE(${sessionTimestamp}) = $${params.length + 1}`;
      params.push(date);
    }

    if (account_id) {
      query += ` AND t.account_id = $${params.length + 1}`;
      params.push(account_id);
    }

    if (attempt) {
      query += ` AND t.attempt_id = $${params.length + 1}`;
      params.push(attempt);
    }

    if (req.query.page !== undefined) {
      const page = Number(req.query.page), acc = Number(account_id);
      const sort = req.query.sort ?? 'entry_time', dir = req.query.dir ?? '-1';
      if (typeof req.query.page !== 'string' || !/^\d+$/.test(req.query.page) || !Number.isSafeInteger(page) ||
          !Number.isSafeInteger(acc) || acc < 1 || date || (attempt && !/^\d+$/.test(String(attempt))) ||
          !COLS.some(c => c.key === sort && c.sortable) || (dir !== '-1' && dir !== '1'))
        return res.status(400).json({error:'Invalid Trade Log page'});
      const filters: Record<string,string> = {};
      for (const key of ['session','test_type','timeframe','setup_tag','grade','result'])
        if (typeof req.query[key] === 'string') filters[key] = String(req.query[key]);
      let locale: string | undefined;
      if (req.query.locale !== undefined) {
        try { [locale] = Intl.getCanonicalLocales(String(req.query.locale)); }
        catch { return res.status(400).json({error:'Invalid sorting locale'}); }
      }
      const csv = req.query.format === 'csv';
      const result = await tradeCache.projectOwned(acc, user_id!, query + ' ORDER BY t.entry_time DESC NULLS LAST, t.id DESC', params,
        (rows, revision) => {
          if (req.query.revision !== undefined && req.query.revision !== revision) return { stale:true } as const;
          const text = String(req.query.q ?? '');
          if (!netView) {
            if (csv) return { csv: tradeLogCsv(orderedTradeLogRows(rows, text, filters, sort as SortKey, Number(dir), locale)) };
            const {ordered, totals, setups} = tradeLogView(rows, text, filters, sort as SortKey, Number(dir), locale);
            const current = Math.min(page, Math.max(0, Math.ceil(ordered.length / PAGE_SIZE) - 1));
            return { data: ordered.slice(current * PAGE_SIZE,(current+1)*PAGE_SIZE),totals,setups,revision,sourceCount:rows.length,page:current };
          }
          const evaluated = netViewRows(rows);
          if (csv) {
            const selected=orderedTradeLogRows(evaluated,text,filters,sort as SortKey,Number(dir),locale);
            return {csv:tradeLogCsv(selected.map(t=>({...t,pnl:t.recorded_pnl})))};
          }
          const {ordered, totals, setups} = tradeLogView(evaluated, text, filters, sort as SortKey, Number(dir), locale);
          const current = Math.min(page, Math.max(0, Math.ceil(ordered.length / PAGE_SIZE) - 1));
          const table = req.query.view === 'table';
          const items = ordered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(t => logRow(t, table));
          return { data: table ? packTradePage(items) : items, totals: {...totals, net_pnl:rows[0]?.currency ? totals.recordedTotal : null, currency:rows[0]?.currency}, setups, revision, sourceCount: rows.length, page: current };
        });
      if (!result) return res.status(404).json({error:'Account unavailable'});
      if ('stale' in result) return res.status(409).json({error:'Trade history changed'});
      if (typeof result.csv === 'string') return res.type('text/csv').send(result.csv);
      return res.json(result);
    }

    query += ` ORDER BY t.entry_time DESC`;

    // Big accounts (backtests) are tens of thousands of rows: serve repeat reads from the cache
    const acc = account_id ? parseInt(String(account_id)) : NaN;
    const result = Number.isInteger(acc) && acc > 0
      ? await tradeCache.query(acc, query, params)
      : await pool.query(query, params);
    res.json({ data: result.rows.map(t=>priced(t,dayNet)) });
  } catch (error) {
    console.error('Error fetching trades:', error);
    res.status(500).json({ error: 'Failed to fetch trades' });
  }
});

// Get a single full trade (incl. screenshot) — for the detail modal
router.get('/trades/:id', async (req: Request, res: Response) => {
  try {
    const user_id = req.userId;
    const { id } = req.params;
    const r = await pool.query(
      `SELECT t.*, ${logValuation} FROM trades t JOIN accounts a ON t.account_id = a.id
       WHERE t.id = $1 AND a.user_id = $2`,
      [id, user_id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ data: priced(r.rows[0]) });
  } catch (error) {
    console.error('Error fetching trade:', error);
    res.status(500).json({ error: 'Failed to fetch trade' });
  }
});

// Get daily summary for calendar — computed live from trades so any trade
// (webhook, manual, or synced) shows up immediately without a separate table.
router.get('/daily-summary', async (req: Request, res: Response) => {
  try {
    const { month, year, account_id, attempt } = req.query;
    const user_id = req.userId;

    const startDate = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
    const endDate = new Date(Date.UTC(Number(year), Number(month), 0));

    const params: any[] = [
      user_id,
      startDate.toISOString().split('T')[0],
      endDate.toISOString().split('T')[0],
    ];
    let accountFilter = '';
    if (account_id) {
      params.push(account_id);
      accountFilter = ` AND t.account_id = $${params.length}`;
    }
    if (attempt) {
      params.push(attempt);
      accountFilter += ` AND t.attempt_id = $${params.length}`;
    }

    // Read only valuation evidence. Legacy pnl and configured fee estimates have no reliable basis.
    const report = req.query.basis === 'journal-activity' ? null :
      await executionReport(user_id!,account_id ? Number(account_id) : null,attempt ? Number(attempt) : null);
    let legacy: any[] = [];
    if (!report) {
    legacy = (await pool.query(
      `SELECT t.account_id, a.currency, CASE WHEN ${genuineDateSql} THEN to_char(DATE(${sessionTimestamp}), 'YYYY-MM-DD') END AS trade_date,
              ${reportEvidenceSql}
       FROM trades t JOIN accounts a ON t.account_id = a.id
       WHERE a.user_id = $1 AND (NOT (${genuineDateSql}) OR DATE(${sessionTimestamp}) BETWEEN $2 AND $3)${accountFilter}
       ORDER BY trade_date, t.account_id`, params
    )).rows;

    }

    // Merge in "blown" (and other) account events for this month
    const evParams: any[] = [user_id, startDate.toISOString().split('T')[0], endDate.toISOString().split('T')[0]];
    let evAccFilter = '';
    if (account_id) { evParams.push(account_id); evAccFilter = ` AND ae.account_id = $${evParams.length}`; }
    const events = await pool.query(
      `SELECT ae.account_id, a.currency, to_char(ae.event_date,'YYYY-MM-DD') AS trade_date, ae.type
       FROM account_events ae JOIN accounts a ON ae.account_id = a.id
       WHERE a.user_id = $1 AND ae.event_date BETWEEN $2 AND $3${evAccFilter}`,
      evParams
    );

    const from = String(params[1]), to = String(params[2]);
    const dated = report ? groupedTrades(report.dated.filter(row => row.trade_date >= from && row.trade_date <= to),true)
      .map(row=>({...row,resolved:{gross:row.gross,net:row.net}})) :
      legacy.filter(row => row.trade_date != null);
    const unallocated = report ? report.unallocated : legacy.filter(row => row.trade_date == null);
    // Account events have no attempt binding and cannot establish a breach in a selected attempt.
    res.json({ data: dailyReports(dated,attempt && report ? [] : events.rows),
      unallocated: dailyReports(unallocated,[]), dateBasis:report ? 'exchange-close' : 'journal-activity' });
  } catch (error) {
    console.error('Error fetching daily summary:', error);
    res.status(500).json({ error: 'Failed to fetch daily summary' });
  }
});

// Create manual trade entry
router.post('/trades', async (req: Request, res: Response) => {
  try {
    const { account_id, symbol, entry_time, exit_time, entry_price, exit_price, quantity, setup_tag, notes, stop_loss, target } = req.body;
    const user_id = req.userId;

    // Verify user owns this account
    if (malformedDeliverySymbol(symbol)) return res.status(400).json({ error: 'Invalid delivery code' });
    const spec = instrumentSpec(symbol);
    if (spec) {
      const { side, commissionCents, exchangeFeeCents } = req.body;
      const opened = instantMs(entry_time);
      const closed = instantMs(exit_time);
      if (side !== 'long' && side !== 'short') return res.status(400).json({ error: 'Choose long or short' });
      if (opened === null || (exit_price == null) !== (exit_time == null) ||
          (exit_time != null && (closed === null || closed < opened))) {
        return res.status(400).json({ error: 'Use dated fills with offsets and an exit time for each exit price' });
      }
      if (!Number.isSafeInteger(quantity) || quantity < 1 ||
          [entry_price, ...(exit_price == null ? [] : [exit_price])].some(price =>
            !Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(price / spec.tickSize)) ||
          [commissionCents, exchangeFeeCents].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) {
        return res.status(400).json({ error: 'Check contract quantity, tick prices and fees' });
      }
      const entry = new Date(opened).toISOString();
      const exit = closed === null ? null : new Date(closed).toISOString();
      const evidence = tradeEvidence(symbol, side,
        [{ price: entry_price, quantity, contract: req.body.entryContract, instantUtc: entry }],
        exit === null ? [] : [{ price: exit_price, quantity, contract: req.body.exitContract, instantUtc: exit }],
        [], commissionCents, exchangeFeeCents);
      if ((!evidence.contract && (req.body.entryContract != null || req.body.exitContract != null)) ||
          (exit && evidence.contract && evidence.reason)) {
        return res.status(400).json({ error: 'Check the delivery contract and execution prices' });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const account = await client.query('SELECT currency FROM accounts WHERE id=$1 AND user_id=$2 FOR UPDATE', [account_id,user_id]);
        if (!account.rowCount) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Unauthorized' });
        }
        const attempt = await getCurrentAttemptId(client, account_id);
        // Preserve settlement evidence. Only record a supported account-currency gross.
        const result = await client.query(
          `INSERT INTO trades (account_id, broker_trade_id, symbol, entry_time, exit_time,
             entry_price, exit_price, quantity, pnl, setup_tag, notes, stop_loss, target, attempt_id, financial_evidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [account_id, 'manual_v2_' + randomUUID(), symbol, entry, exit, entry_price, exit_price, quantity,
           accountGross(evidence,account.rows[0].currency), setup_tag, notes, stop_loss ?? null, target ?? null, attempt,
           { ...evidence, source: 'manual', closeInstantUtc: exit }]);
        await client.query('COMMIT');
        return res.json({ data: result.rows[0] });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    }

    const accountCheck = await pool.query(
      'SELECT id FROM accounts WHERE id = $1 AND user_id = $2',
      [account_id, user_id]
    );

    if (accountCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    // Calculate PnL if exit_price exists
    let pnl = null;
    if (exit_price) {
      pnl = (exit_price - entry_price) * quantity;
    }

    const attemptId = await getCurrentAttemptId(pool, Number(account_id));

    const result = await pool.query(
      `INSERT INTO trades (account_id, broker_trade_id, symbol, entry_time, exit_time,
       entry_price, exit_price, quantity, pnl, setup_tag, notes, stop_loss, target, attempt_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [account_id, `manual_${Date.now()}`, symbol, entry_time, exit_time, entry_price, exit_price, quantity, pnl, setup_tag, notes, stop_loss ?? null, target ?? null, attemptId]
    );

    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error creating trade:', error);
    res.status(500).json({ error: 'Failed to create trade' });
  }
});

// Bulk-tag many trades at once (fast setup/grade for scalpers)
router.post('/trades/bulk-tag', async (req: Request, res: Response) => {
  try {
    const user_id = req.userId;
    const { ids, setup_tag, grade, session, test_type, timeframe, tf_align, planned_rr } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array required' });
    }
    // Journal fields clear on '' (chip toggled off) — see PUT /trades/:id
    const vals: any[] = [setup_tag ?? null, grade ?? null];
    const extra: string[] = [];
    const setClearable = (col: string, v: any, num = false) => {
      if (v === undefined) return;
      const clean = v === '' || v === null ? null : (num ? Number(v) : v);
      vals.push(Number.isNaN(clean as number) ? null : clean);
      extra.push(`${col} = $${vals.length}`);
    };
    setClearable('session', session);
    setClearable('test_type', test_type);
    setClearable('timeframe', timeframe);
    setClearable('tf_align', tf_align, true);
    setClearable('planned_rr', planned_rr);

    vals.push(user_id, ids);
    const result = await pool.query(
      `UPDATE trades t SET
         setup_tag = COALESCE($1, setup_tag),
         grade = COALESCE($2, grade)${extra.length ? ', ' + extra.join(', ') : ''},
         updated_at = NOW()
       FROM accounts a
       WHERE t.account_id = a.id AND a.user_id = $${vals.length - 1} AND t.id = ANY($${vals.length}::int[])`,
      vals
    );
    res.json({ success: true, updated: result.rowCount });
  } catch (error: any) {
    console.error('Bulk tag error:', error);
    res.status(500).json({ error: 'Failed to bulk-tag' });
  }
});

// Update trade (notes, setup_tag, tags, stop_loss, target, rating)
router.put('/trades/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { setup_tag, notes, tags, stop_loss, target, rating, grade, screenshot, screenshots,
            session, test_type, timeframe, tf_align, planned_rr } = req.body;
    const user_id = req.userId;

    // Verify user owns this trade
    const tradeCheck = await pool.query(
      `SELECT t.id FROM trades t
       JOIN accounts a ON t.account_id = a.id
       WHERE t.id = $1 AND a.user_id = $2`,
      [id, user_id]
    );

    if (tradeCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    // Normalize tags: accept array or comma-separated string
    let tagArr: string[] | null = null;
    if (Array.isArray(tags)) tagArr = tags.map((t: any) => String(t).trim()).filter(Boolean);
    else if (typeof tags === 'string') tagArr = tags.split(',').map(t => t.trim()).filter(Boolean);

    // Journal fields (session/test type/timeframe/TF align/RR) are chip toggles, so an
    // empty value must CLEAR them — unlike the COALESCE fields above, where null = leave alone.
    const vals: any[] = [setup_tag ?? null, notes ?? null, tagArr, stop_loss ?? null, target ?? null,
      rating ?? null, grade ?? null, screenshot ?? null, screenshots ? JSON.stringify(screenshots) : null];
    const extra: string[] = [];
    const setClearable = (col: string, v: any, num = false) => {
      if (v === undefined) return;                       // key absent → leave as-is
      const clean = v === '' || v === null ? null : (num ? Number(v) : v);
      vals.push(Number.isNaN(clean as number) ? null : clean);
      extra.push(`${col} = $${vals.length}`);
    };
    setClearable('session', session);
    setClearable('test_type', test_type);
    setClearable('timeframe', timeframe);
    setClearable('tf_align', tf_align, true);
    setClearable('planned_rr', planned_rr);
    // Pair picker rewrites the instrument; never allow blanking it (symbol is required)
    if (typeof req.body.symbol === 'string' && req.body.symbol.trim()) {
      vals.push(req.body.symbol.trim().slice(0, 50));
      extra.push(`symbol = $${vals.length}`);
      // A new instrument cannot inherit the old manual contract or cash amount.
      const stale = `symbol IS DISTINCT FROM $${vals.length}::varchar AND financial_evidence->>'source' = 'manual'`;
      extra.push(`pnl = CASE WHEN ${stale} THEN NULL ELSE pnl END`);
      extra.push(`financial_evidence = CASE WHEN ${stale} THEN jsonb_build_object('source','manual','priorInstrument',symbol,'priorEvidence',financial_evidence) ELSE financial_evidence END`);
    }

    vals.push(id);
    const result = await pool.query(
      `UPDATE trades SET
         setup_tag = COALESCE($1, setup_tag),
         notes = COALESCE($2, notes),
         tags = COALESCE($3, tags),
         stop_loss = COALESCE($4, stop_loss),
         target = COALESCE($5, target),
         rating = COALESCE($6, rating),
         grade = COALESCE($7, grade),
         screenshot = COALESCE($8, screenshot),
         screenshots = COALESCE($9, screenshots)${extra.length ? ', ' + extra.join(', ') : ''},
         updated_at = NOW()
       WHERE id = $${vals.length} RETURNING id`,
      vals
    );

    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error updating trade:', error);
    res.status(500).json({ error: 'Failed to update trade' });
  }
});

export default router;
