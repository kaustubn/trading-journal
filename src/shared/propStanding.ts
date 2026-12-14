import { markedDrawdown, type DrawdownVersion } from './propEquityPath';
import { confirmedCents, reportMoney, type DailyInput } from './dailyReports';
import type { VerifiedPropRule } from '../services/propRuleBinding';

export type PropState = 'confirmed_breach' | 'confirmed_no_breach' | 'potential_breach' | 'indeterminate' | 'not_applicable';
export interface PropObservation extends DailyInput {
  instant: string | null;
  assigned: boolean;
}
export function exactCents(value: unknown): bigint | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const s = String(value);
  const m = /^(-?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(s);
  if (!m) return null;
  const magnitude = BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -magnitude : magnitude;
}
const money = (n: bigint | null) => n === null ? null : reportMoney(n, 0);
const add = (a: bigint | null, b: bigint | null) => a === null || b === null ? null : a + b;
const flag = (state: PropState) => state === 'confirmed_breach' ? true : state === 'confirmed_no_breach' ? false : null;

function assess(threshold: bigint | null, hit: boolean, possible: boolean, complete: boolean, verified: boolean): PropState {
  if (!verified) return 'indeterminate';
  if (threshold === null) return 'not_applicable';
  if (hit) return 'confirmed_breach';
  if (possible) return 'potential_breach';
  return complete ? 'confirmed_no_breach' : 'indeterminate';
}

/** Rows must be chronological. Simultaneous closes form a single unordered group.
 * Prior unknown offsets invalidate later path inferences, while later unknowns cannot erase a proven breach.
 */
export function evaluatePropStanding(rows: readonly PropObservation[], firmToday: string | null, start: bigint | null,
  rule: VerifiedPropRule | null, asOf: string, currentTermsMatch = true) {
  const usable = rows.filter(row => row.price_basis !== 'reference' && (!row.instant || row.instant <= asOf));
  const unordered = usable.some(r => !r.instant || !r.trade_date);
  const unallocated = unordered || usable.some(r => !r.assigned);
  const limit = exactCents(rule?.dailyLossLimit), drawdown = exactCents(rule?.maxDrawdown);
  const floor = start === null || drawdown === null ? null : start - drawdown;
  const datedHistory = !!rule && !unordered && rule.completeThrough <= asOf &&
    usable.every(row => row.trade_date >= rule.from);
  const inPeriod = !!rule && currentTermsMatch && !!firmToday && rule.from <= firmToday && firmToday <= rule.through;
  const fullyCovered = datedHistory && !unallocated && inPeriod && rule!.completeThrough === asOf;
  const historicalStart = exactCents(rule?.startingBalance);
  const historicalFloor = historicalStart !== null && drawdown !== null ? historicalStart - drawdown : null;
  // A verified close can support attempt-lifetime money even when the firm day is unknown.
  let net: bigint | null = usable.some(row => !row.instant) ? null : 0n, gross: bigint | null = net;
  let daily: bigint | null = unordered || !firmToday ? null : 0n;
  let historicalBreachDay: string | null = null, dailyHit = false, dailyPossible = false, ddPossible = false;
  for (let i = 0; i < usable.length;) {
    const first = usable[i];
    let group: bigint | null = 0n, losses = 0n;
    do {
      const row = usable[i++];
      // FX is valued at closing execution time. The firm's session label can already be tomorrow.
      const valuationRow = row.instant && row.fx_quote ? {...row,trade_date:row.instant.slice(0,10)} : row;
      const amount = row.assigned ? confirmedCents(valuationRow,'net') : null;
      group = add(group, amount);
      gross = add(gross,row.assigned ? confirmedCents(valuationRow,'gross') : null);
      if (amount !== null && amount < 0n) losses += amount;
    } while (i < usable.length && usable[i].instant === first.instant);
    const equityBefore = add(historicalStart,net);
    net = add(net,group);
    const equity = add(historicalStart,net);
    const covered = datedHistory && first.instant !== null && first.instant <= rule!.completeThrough &&
      first.trade_date <= rule!.through;
    if (covered && historicalFloor !== null && equityBefore !== null && group !== null) {
      if (equity !== null && equity <= historicalFloor) historicalBreachDay ??= first.trade_date;
      else if (equityBefore + losses <= historicalFloor) ddPossible = true;
    }
    if (first.trade_date === firmToday) {
      const before = daily;
      daily = add(daily,group);
      if (covered && limit !== null && before !== null && group !== null) {
        if (daily !== null && daily <= -limit) dailyHit = true;
        else if (before + losses <= -limit) dailyPossible = true;
      }
    }
  }
  if (!fullyCovered) {
    if (!usable.length) { gross = null; net = null; }
    if (!usable.some(row => row.trade_date === firmToday)) daily = null;
  }
  const equity = add(start,net);
  const dailyState = assess(limit,dailyHit,dailyPossible,fullyCovered && daily !== null,inPeriod);
  const drawdownState = assess(drawdown,historicalBreachDay !== null,ddPossible,fullyCovered && equity !== null,inPeriod);
  const journal = {grossPnl:money(gross),netPnl:money(net),todayPnl:money(daily),equity:money(equity),dailyState,drawdownState,
    dailyBreached:flag(dailyState),drawdownBreached:flag(drawdownState),historicalBreachDay,
    dailyHeadroom:fullyCovered ? money(add(limit,daily)) : null,drawdownFloor:inPeriod ? money(floor) : null,
    drawdownHeadroom:fullyCovered && equity !== null && floor !== null ? money(equity-floor) : null,
    currentRuleApplicable:inPeriod,tradeCount:usable.length,unallocated};
  if (rule?.basis !== 'net-liquidation') return journal;
  // Realized journal P&L and the firm's net liquidation observations are distinct evidence.
  // A drawdown-only version cannot qualify a daily loss rule from journal closes.
  return {...journal,...markedDrawdown(rule.version as DrawdownVersion,rule.equityEvidence,rule.from,rule.through,
    rule.completeThrough,asOf,inPeriod),dailyState:(inPeriod && limit===null ? 'not_applicable' : 'indeterminate') as PropState,
    dailyBreached:null,dailyHeadroom:null};
}
