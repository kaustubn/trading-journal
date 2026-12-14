import { configuredRisk, lucidMonitor } from './configuredRisk';
import { partialRealizations } from '../shared/partialAttribution';
import { attemptAt, executionDay, verifiedAttemptWindows, type AttemptBoundary } from '../shared/executionAttribution';
import pool from '../db';
import { closeWallMillisSql, genuineDateSql, reportEvidenceSql } from '../db/reportEvidence';
import { modeledOriginSql } from '../db/tradeOrigin';
import { evaluatePropStanding, exactCents, type PropObservation } from '../shared/propStanding';
import { resolvePropRule } from './propRuleBinding';

import { firmDayFormatter } from '../shared/propEquityPath';

export async function getPropStatus(accountId: number, ownerId: number, attempt?: number, asOf = new Date(), db: Pick<typeof pool, 'query'> = pool) {
  // Settings, attempt identity and trade rows share one statement snapshot. An invalid explicit
  // attempt cannot fall back to an account-wide report or read its trades.
  const result = await db.query(`WITH scope AS (
    SELECT a.id,a.user_id,a.currency,a.timezone,a.day_boundary_hour,a.prop_starting_balance,a.prop_profit_target,
      a.prop_lock_trigger,a.prop_lock_floor,a.prop_max_drawdown,a.prop_daily_loss_limit,a.prop_dd_type,a.prop_trailing,a.prop_lock_at_start,a.prop_preset,
      a.prop_consistency_pct,a.prop_min_trading_days,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',w.id,'status',w.status,
           'started_wall',to_char(w.started_at,'YYYY-MM-DD"T"HH24:MI:SS.US'),
           'ended_wall',to_char(w.ended_at,'YYYY-MM-DD"T"HH24:MI:SS.US'))),'[]'::jsonb)
       FROM account_attempts w WHERE w.account_id=a.id) AS windows,
      (SELECT CASE WHEN count(*)=1 THEN min(p.id) END FROM account_attempts p WHERE p.account_id=a.id
       AND (($3::int IS NULL AND p.status='active') OR p.id=$3)) AS attempt_id
    FROM accounts a WHERE a.id=$1 AND a.user_id=$2)
    SELECT a.*, t.symbol,t.id AS trade_id, t.attempt_id AS trade_attempt, ${reportEvidenceSql},
      t.financial_evidence->>'side' AS side,t.financial_evidence->'entries' AS entries,
      t.financial_evidence->'exits' AS exits,t.financial_evidence->'commissionCents' AS commission,
      t.financial_evidence->'exchangeFeeCents' AS exchange_fee,
      CASE WHEN ${genuineDateSql} AND t.exit_time IS NOT NULL AND
        t.financial_evidence->>'closeInstantUtc'=${closeWallMillisSql}
        THEN t.financial_evidence->>'closeInstantUtc' END AS instant
    FROM scope a LEFT JOIN trades t ON t.account_id=a.id
      AND NOT ${modeledOriginSql}
    WHERE $3::int IS NULL OR a.attempt_id IS NOT NULL ORDER BY instant NULLS FIRST,t.id`,[accountId,ownerId,attempt ?? null]);
  const a = result.rows[0];
  if (!a) return null;
  const binding = a.attempt_id === null ? null : resolvePropRule(ownerId,accountId,a.attempt_id);
  const windows = verifiedAttemptWindows(ownerId,accountId,a.windows as AttemptBoundary[]);
  const window = windows?.find(w=>w.id===a.attempt_id);
  const overlaps = window && windows!.some(w=>w.id!==window.id &&
    w.start<(window.end??Infinity) && (w.end??Infinity)>window.start);
  const scoped = window && !overlaps && window.start<=asOf.getTime();
  const rule = scoped && binding?.currency === a.currency ? binding : null;
  const currentWindow = !!scoped && (window.end===null || asOf.getTime()<window.end);
  const currentTermsMatch = currentWindow && !!binding && binding.ddType === a.prop_dd_type &&
    binding.equality === 'touch' &&
    (binding.basis !== 'net-liquidation' || binding.ddType === 'static' || !!a.prop_lock_at_start === (binding.ddType === 'eod')) &&
    exactCents(binding.startingBalance) === exactCents(a.prop_starting_balance) &&
    exactCents(binding.maxDrawdown) === exactCents(a.prop_max_drawdown) &&
    exactCents(binding.dailyLossLimit) === exactCents(a.prop_daily_loss_limit);
  const formatDay = firmDayFormatter(rule?.timezone ?? null,rule?.boundaryHour ?? null);
  const day = (instant: Date) => {
    const label = formatDay(instant);
    return rule && label >= rule.from && label <= rule.through ? label : '';
  };
  const firmToday = day(asOf) || null;
  const observations: PropObservation[] = [];
  const configuredRows: PropObservation[] = [];
  const includedTrades = new Set<number>();
  for (const row of result.rows) {
    if (row.trade_id === null) continue;
    const addObservation = (close:string|null, gross:unknown, net:unknown, sessionKnown = true) => {
      const ms=close ? Date.parse(close) : null;
      if (ms!==null && ms>asOf.getTime()) return;
      const actual=windows && ms!==null ? attemptAt(ms,row.trade_attempt,windows) : null;
      if (actual!==null && actual!==a.attempt_id && row.trade_attempt!==a.attempt_id) return;
      if (ms!==null && window && (ms<window.start || window.end!==null && ms>=window.end) && row.trade_attempt!==a.attempt_id) return;
      // Keep the actual timestamp for attempt exclusion above. A disputed session
      // cannot contribute a priced observation to the applicable attempt.
      if (!sessionKnown) close = null;
      const fx=row.fx_quote;
      observations.push({...row,account_id:accountId,assigned:sessionKnown && !!scoped && actual===a.attempt_id,
        gross_cents:gross,net_cents:net,instant:close,trade_date:close ? day(new Date(close)) : '',
        valuationInstant:close??undefined,
        fx_quote:fx && close && typeof fx.asOf==='string' && fx.asOf.includes('T') &&
          Number.isFinite(Date.parse(fx.asOf)) && Date.parse(fx.asOf)<=Date.parse(close) ? fx : undefined});
      const explicitMatch = a.attempt_id != null && row.trade_attempt===a.attempt_id;
      const accountOnly = a.attempt_id==null && !a.windows.length;
      if (accountOnly || explicitMatch || row.trade_attempt==null || actual===a.attempt_id) {
        configuredRows.push({...observations[observations.length-1],assigned:sessionKnown &&
          (accountOnly || (windows ? !!scoped && actual===a.attempt_id : explicitMatch))});
      }
      includedTrades.add(row.trade_id);
    };
    const close = row.instant && Number.isFinite(Date.parse(row.instant)) ? row.instant as string : null;
    const validSession = close !== null && executionDay(row.symbol,row.delivery_contract,Date.parse(close)) !== null;
    if (!validSession || !Array.isArray(row.exits) || row.exits.length<2) {
      addObservation(close,row.gross_cents,row.net_cents,validSession);
      continue;
    }
    const parts = close && row.price_basis==='execution' && (!Array.isArray(row.broker) || !row.broker.length)
      ? partialRealizations(row.delivery_contract,row.side,row.entries,row.exits,Date.parse(close),
        row.commission,row.exchange_fee,row.gross_cents,row.net_cents) : null;
    if (parts) {
      for (const part of parts) addObservation(new Date(part.instant).toISOString(),part.grossCents,part.netCents);
    } else {
      // A trade total alone cannot establish its intraday realized path or firm days.
      addObservation(null,null,null);
    }
  }
  const rows=observations.sort((x,y)=>(x.instant??'').localeCompare(y.instant??''));
  const marked = rule?.equityEvidence;
  // Observed path coverage must begin at the independently verified attempt start.
  // Closed-attempt evidence cannot spill over a reset or another owner's version.
  const attestedStart = marked && typeof marked==='object' && 'attemptOpenedAt' in marked ? marked.attemptOpenedAt : null;
  const usableRule = rule?.basis==='net-liquidation' && (typeof attestedStart!=='string' ||
    Date.parse(attestedStart)!==window?.start || window?.end!=null && Date.parse(rule.completeThrough)>window.end)
    ? {...rule,equityEvidence:undefined} : rule;
  const standing = evaluatePropStanding(rows,firmToday,exactCents(a.prop_starting_balance),usableRule,asOf.toISOString(),currentTermsMatch);
  // A missing/ambiguous attempt returns no trade rows. Distinguish that from a genuinely empty attempt.
  if (!scoped) Object.assign(standing,{grossPnl:null,netPnl:null,todayPnl:null,equity:null});
  const active=a.windows.filter((w:AttemptBoundary)=>w.status==='active');
  const lucid=lucidMonitor(a,configuredRows,asOf,active.length===1 && active[0].id===a.attempt_id);
  return {lucid,configuredRisk:configuredRisk(a,configuredRows,asOf),configured:a.prop_starting_balance !== null,...standing,tradeCount:includedTrades.size,accountId,attemptId:a.attempt_id,firmToday,
    currency:a.currency,asOf:asOf.toISOString(),ruleVersion:rule?.version ?? null,ruleSource:rule?.source ?? null,
    evidenceThrough:rule?.completeThrough ?? null,
    startingBalance:a.prop_starting_balance,target:a.prop_profit_target,maxDrawdown:a.prop_max_drawdown,
    dailyLossLimit:a.prop_daily_loss_limit,ddType:a.prop_dd_type,trailing:a.prop_trailing,
    lockAtStart:a.prop_lock_at_start,preset:a.prop_preset,consistencyPct:a.prop_consistency_pct,minTradingDays:a.prop_min_trading_days};
}
