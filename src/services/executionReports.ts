import { partialRealizations, verifiedPartialEntries } from '../shared/partialAttribution';
import pool from '../db';
import {executionContract} from '../shared/financialEngine';
import { closeWallMillisSql, reportEvidenceSql } from '../db/reportEvidence';
import { modeledOriginSql } from '../db/tradeOrigin';
import { attemptAt, executionDay, exchangeDay, instantMs, verifiedAttemptWindows, type AttemptBoundary } from '../shared/executionAttribution';
import { averageMoney, confirmedCents, reportMoney, type DailyInput } from '../shared/dailyReports';

export interface ExecutionRow extends DailyInput {
  id: number; symbol: string; attempt_id: number | null; close_instant: string | null; close_wall: string | null;
  setup_tag?: string; grade?: string; session?: string; test_type?: string; timeframe?: string; tf_align?: number; planned_rr?: string; entry_hour?: number; hold_min?: number;
  tags?: string[] | null; entries: unknown; exits: unknown; stop_loss: number | null; entry_price: number | null; quantity: number | null;
}
export interface ProjectedExecution extends ExecutionRow {
  gross: bigint | null; net: bigint | null; attempt: number | null; finalDay?:string|null; verifiedSide?:string|null; valuationConflict?:boolean;
}

// A report period can contain several closing fills of the same trade. Count
// that trade once and classify its combined realized outcome for this period.
export function groupedTrades(rows: readonly ProjectedExecution[], byDay = false): ProjectedExecution[] {
  const groups = new Map<string, ProjectedExecution>();
  for (const row of rows) {
    const key = [row.account_id,row.id,byDay ? row.trade_date : ''].join('/');
    const prior = groups.get(key);
    if (!prior) { groups.set(key,row); continue; }
    const gross = prior.gross === null || row.gross === null ? null : prior.gross + row.gross;
    const net = prior.net === null || row.net === null ? null : prior.net + row.net;
    groups.set(key,{...row,gross,net});
  }
  return [...groups.values()].sort((a,b) => String(a.close_instant).localeCompare(String(b.close_instant)) || a.id-b.id);
}

// Verify closure independently of the stored P&L. Missing entry or exit evidence cannot
// turn a period's partial realization into a completed trade.
function evidencedFinalDay(row: ExecutionRow, close: number|null, day:string|null):string|null {
  if(!day || close===null || row.price_basis!=='execution' || !row.delivery_contract ||
      !Array.isArray(row.entries) || !row.entries.length || !Array.isArray(row.exits) || !row.exits.length) return null;
  const fills=[...row.entries,...row.exits];
  if(executionContract(row.delivery_contract,fills)!==row.delivery_contract ||
      fills.some(f=>!f || !Number.isSafeInteger(f.quantity) || f.quantity<=0 || !Number.isFinite(f.price) || f.price<=0)) return null;
  const events=new Map<number,bigint>();
  let lastExit=-Infinity;
  for(const [list,sign] of [[row.entries,1n],[row.exits,-1n]] as const){
    for(const f of list){
      const at=instantMs(f.instantUtc);
      if(at===null || at>close || !exchangeDay(row.delivery_contract,at)) return null;
      if(sign<0) lastExit=Math.max(lastExit,at);
      events.set(at,(events.get(at)??0n)+sign*BigInt(f.quantity));
    }
  }
  let outstanding=0n;
  for(const [,change] of [...events].sort(([a],[b])=>a-b)){
    outstanding+=change;if(outstanding<0n)return null;
  }
  return outstanding===0n && lastExit===close?day:null;
}

export async function executionReport(owner: number, account: number | number[] | null, attempt: number | null,
    db: Pick<typeof pool,'query'> = pool, mode: 'report'|'realization-path'|'dimensions'|'performance' = 'report') {
  // One database snapshot binds all accounts, declared attempts and protected rows.
  const result = await db.query(`WITH owned AS MATERIALIZED (
    SELECT a.id, a.currency,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',p.id,'status',p.status,
        'started_wall',to_char(p.started_at,'YYYY-MM-DD"T"HH24:MI:SS.US'),
        'ended_wall',to_char(p.ended_at,'YYYY-MM-DD"T"HH24:MI:SS.US'))),'[]')
       FROM account_attempts p WHERE p.account_id=a.id) AS windows
    FROM accounts a WHERE a.user_id=$1 AND ${Array.isArray(account) ? 'a.id=ANY($2::int[])' : '($2::int IS NULL OR a.id=$2)'}
      AND ($3::int IS NULL OR EXISTS (SELECT 1 FROM account_attempts p WHERE p.id=$3 AND p.account_id=a.id))
  ) SELECT a.id AS account_id, a.currency, a.windows, t.id,t.symbol,t.attempt_id,t.quantity,to_jsonb(t)->'tags' AS tags,
    ${mode === 'dimensions' ? 't.setup_tag,t.grade,t.session,t.test_type,t.timeframe,t.tf_align,t.planned_rr,EXTRACT(HOUR FROM t.entry_time)::int AS entry_hour,EXTRACT(EPOCH FROM (t.exit_time-t.entry_time))/60 AS hold_min,' : ''}
    t.stop_loss,t.entry_price,
    t.financial_evidence->>'closeInstantUtc' AS close_instant,${closeWallMillisSql} AS close_wall,
    t.financial_evidence->>'side' AS side,t.financial_evidence->'commissionCents' AS commission,
    t.financial_evidence->'exchangeFeeCents' AS exchange_fee,t.financial_evidence->'entries' AS entries,t.financial_evidence->'exits' AS exits,
    ${reportEvidenceSql}
    FROM owned a LEFT JOIN trades t ON t.account_id=a.id AND NOT ${modeledOriginSql}
    ORDER BY a.id,t.exit_time NULLS LAST,t.id`,[owner,account,attempt]);
  const dated: ProjectedExecution[] = [], unallocated: ExecutionRow[] = [];
  let last = -1;
  let windows: ReturnType<typeof verifiedAttemptWindows> = null;
  for (const raw of result.rows) {
    if (raw.account_id !== last) {
      last = raw.account_id;
      windows = verifiedAttemptWindows(owner,last,raw.windows as AttemptBoundary[]);
    }
    if (raw.id == null) continue;
    const partial = Array.isArray(raw.exits) && raw.exits.length > 1;
    const invalidEntries = partial && !verifiedPartialEntries(raw.delivery_contract,raw.entries);
    // Preserve a separately observed broker amount when its closing day is known.
    const row: ExecutionRow = invalidEntries ? {...raw,gross_cents:null,net_cents:null} : raw;
    const close = instantMs(row.close_instant);
    const day = close !== null && new Date(close).toISOString() === row.close_wall ? executionDay(row.symbol,row.delivery_contract,close) : null;
    const finalDay=mode==='performance' ? evidencedFinalDay(row,close,day) : undefined;
    const verifiedSide=finalDay && (raw.side==='long' || raw.side==='short') ? raw.side : null;
    const assignment = close !== null && windows ? attemptAt(close,row.attempt_id,windows) : null;


    // A whole-trade amount cannot be assigned to its final fill day when its partial
    // exits have unknown times, straddle sessions, or have ambiguous attempt coverage.
    const split = Array.isArray(row.exits) && row.exits.length > 1 && (mode === 'realization-path' || row.exits.some(fill => {
      const at = instantMs(fill?.instantUtc);
      return at === null || close === null || at > close || exchangeDay(row.delivery_contract,at) !== day ||
        (windows !== null && attemptAt(at,row.attempt_id,windows) !== assignment);
    }));
    if (split && day && close !== null && row.price_basis === 'execution' && row.delivery_contract &&
        (!Array.isArray(row.broker) || !row.broker.length)) {
      const parts = partialRealizations(row.delivery_contract,raw.side,raw.entries,raw.exits,close,
        raw.commission,raw.exchange_fee,row.gross_cents,row.net_cents);
      // Without an execution sequence, FIFO assignments between tied exits may
      // change their individual signs even when their combined net is known.
      const tiedPartials = parts?.some((part,i) => i > 0 && part.instant === parts[i-1].instant);
      if (parts && !(mode === 'realization-path' && tiedPartials)) {
        const accountWindows=windows;
        const scopedFinalDay = attempt===null || (accountWindows && parts.every(p=>attemptAt(p.instant,row.attempt_id,accountWindows)===attempt)) ? finalDay : null;
        for (const part of parts) {
          const id = windows ? attemptAt(part.instant,row.attempt_id,windows) : null;
          if (attempt !== null && id !== null && id !== attempt) continue;
          const item = {...row,trade_date:part.day,gross_cents:part.grossCents,net_cents:part.netCents,
            legacy_pnl:null,estimate_pnl:null,close_instant:new Date(part.instant).toISOString(),
            valuationInstant:new Date(part.instant).toISOString()};
          if (attempt !== null && id !== attempt) unallocated.push({...item,trade_date:''});
          else dated.push({...item,gross:confirmedCents(item,'gross'),net:confirmedCents(item,'net'),attempt:id,verifiedSide,finalDay:scopedFinalDay});
        }
        continue;
      }
    }
    if (attempt !== null && assignment !== null && assignment !== attempt && !split) continue;
    if (!day || split || (attempt !== null && assignment !== attempt)) {
      unallocated.push({...row,trade_date: '',valuationInstant: row.close_instant ?? undefined});
      continue;
    }
    const input = {...row,trade_date:day,valuationInstant:row.close_instant!};
    const gross = confirmedCents(input,'gross'), net = confirmedCents(input,'net');
    if (invalidEntries && gross === null && net === null) unallocated.push({...input,trade_date:''});
    else dated.push({...input,gross,net,attempt:assignment,finalDay,verifiedSide,valuationConflict:mode==='performance' && (gross===null || net===null) && hasConflict(input)});
  }
  dated.sort((a,b)=>String(a.close_instant).localeCompare(String(b.close_instant)) || a.id-b.id);
  return { owned:result.rows.length > 0, dated, unallocated };
}

function hasConflict(row:DailyInput):boolean {
  if(!Array.isArray(row.broker) || !row.broker.length)return false;
  for(const basis of ['gross','net'] as const){
    const values=new Set<bigint>();
    const calculated=confirmedCents({...row,broker:[]},basis);
    if(calculated!==null)values.add(calculated);
    for(const observed of row.broker){
      const amount=confirmedCents({...row,gross_cents:null,net_cents:null,broker:[observed]},basis);
      if(amount!==null)values.add(amount);
    }
    if(values.size>1)return true;
  }
  return false;
}

export function executionStatistics(rows: ProjectedExecution[], unallocated: number) {
  rows = groupedTrades(rows);
  let sum = 0n, positives = 0n, negatives = 0n, wins = 0, losses = 0, missing = 0;
  let best: bigint | null = null, worst: bigint | null = null;
  for (const {net} of rows) {
    if (net === null) { missing++; continue; }
    sum += net;
    if (best === null || net > best) best = net;
    if (worst === null || net < worst) worst = net;
    if (net > 0n) { wins++; positives += net; }
    if (net < 0n) { losses++; negatives -= net; }
  }
  const currencies = new Set(rows.map(row => row.currency));
  const currencyConflict = currencies.size > 1 || currencies.has(null);
  const total = reportMoney(sum,missing + unallocated + Number(currencyConflict));
  const complete = total !== null;
  return {total_trades:rows.length,unallocated,missing,complete,currency:currencyConflict ? null : rows[0]?.currency ?? null,
    wins:complete ? wins : null,losses:complete ? losses : null,breakeven:complete ? rows.length-wins-losses : null,
    total_pnl:total?.toFixed(2) ?? null,avg_pnl:complete ? averageMoney(sum,rows.length) : null,
    win_rate:complete && rows.length ? (100*wins/rows.length).toFixed(2)+'%' : null,
    best_trade:complete && best !== null ? reportMoney(best,0)?.toFixed(2) : null,
    worst_trade:complete && worst !== null ? reportMoney(worst,0)?.toFixed(2) : null,
    avg_win:complete ? averageMoney(positives,wins) : null,
    avg_loss:complete ? averageMoney(negatives,losses) : null,
    profit_factor:complete && negatives ? (Number(positives)/Number(negatives)).toFixed(2) : complete && positives ? '∞' : null};
}

