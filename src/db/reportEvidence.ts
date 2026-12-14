import { dailyReports } from '../shared/dailyReports';
import { modeledOriginSql } from './tradeOrigin';

// entry_time stores account wall time. Shift each joined row to its session date.
export const sessionTimestamp = `(t.entry_time + CASE WHEN a.day_boundary_hour BETWEEN 1 AND 23
  THEN (24 - a.day_boundary_hour) * interval '1 hour' ELSE interval '0 hours' END)`;

export const genuineDateSql = `COALESCE(t.financial_evidence->>'entryDateBasis','trade') NOT IN ('import-time','report-end')`;

// The evidence stores millisecond instants. A PostgreSQL microsecond must never
// match a different instant merely because the formatted display rounds it down.
export const closeWallMillisSql = `CASE WHEN t.exit_time = date_trunc('milliseconds', t.exit_time)
  THEN to_char(t.exit_time,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;

export const reportEvidenceSql = `t.financial_evidence->>'currency' AS settlement_currency,
              t.financial_evidence->>'contract' AS delivery_contract,
              t.financial_evidence->'fxQuote' AS fx_quote,
              CASE WHEN ${modeledOriginSql} THEN 'reference'
                   WHEN t.broker_trade_id ~ '^(manual_v2_|ob_|csv_)'
                     OR t.financial_evidence->>'source' IN ('csv','manual','execution-log')
                     THEN t.financial_evidence->>'priceBasis'
                   ELSE 'unverified' END AS price_basis,
              t.financial_evidence->'grossCents' AS gross_cents,
              t.financial_evidence->'netCents' AS net_cents,
              t.financial_evidence->'broker' AS broker,
              t.pnl AS legacy_pnl,
              t.financial_evidence->'pnlEstimate'->'value' AS estimate_pnl,
              t.financial_evidence->'pnlEstimate'->>'currency' AS estimate_currency`;

// The cache is account-wide. Attempt-specific risk reads live evidence instead.
export async function refreshSessionSummaries(client: import('pg').PoolClient, accountId: number, ids: string[]) {
  if (!ids.length) return;
  // Serialize cache refreshes so a concurrent writer sees the preceding commit.
  await client.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE', [accountId]);
  const result = await client.query(
    `SELECT t.account_id, a.currency, to_char(DATE(${sessionTimestamp}),'YYYY-MM-DD') AS trade_date,
            ${reportEvidenceSql}
     FROM trades t JOIN accounts a ON a.id=t.account_id
     WHERE a.id=$1 AND ${genuineDateSql} AND DATE(${sessionTimestamp}) IN (
       SELECT DATE(${sessionTimestamp}) FROM trades t
       WHERE t.account_id=a.id AND t.broker_trade_id=ANY($2::text[]) AND ${genuineDateSql})
     ORDER BY trade_date`, [accountId, ids]);
  for (const day of dailyReports(result.rows, [])) {
    await client.query(
      `INSERT INTO daily_summaries(account_id,trade_date,daily_pnl,trade_count,wins,losses)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id,trade_date) DO UPDATE SET
       daily_pnl=EXCLUDED.daily_pnl,trade_count=EXCLUDED.trade_count,wins=EXCLUDED.wins,losses=EXCLUDED.losses`,
      [accountId,day.trade_date,day.net_pnl,day.trade_count,day.wins,day.losses]);
  }
}
