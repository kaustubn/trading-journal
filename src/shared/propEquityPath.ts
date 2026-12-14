import { isCalendarInstant } from './financialEngine';
import { reportMoney } from './dailyReports';

export type DrawdownModel = 'static' | 'eod' | 'intraday';

// Reviewed rule snapshots apply only to the selected product and platform.
// Topstep session/optional DLL: https://help.topstep.com/en/articles/8284197-trading-combine-parameters
// Apex session: https://apextraderfunding.com/help-center/getting-started/futures-trading-times/
// Apex evaluation/no DLL: https://apextraderfunding.com/help-center/evaluation-accounts/ea/intraday-trailing-drawdown-evaluations/
export const checkedOn = '2026-12-01';
export const drawdownVersions = {
  'topstep-50k-static-20261201': {
    plan:'Topstep Labs 50K Static Trading Combine', model:'static',
    source:'https://help.topstep.com/en/articles/15520357-topstep-labs', timezone:'America/Chicago', boundaryHour:17,
  },
  'topstep-50k-eod-20261201': {
    plan:'Topstep 50K Standard Trading Combine', model:'eod',
    source:'https://help.topstep.com/en/articles/8284204-what-is-the-maximum-loss-limit', timezone:'America/Chicago', boundaryHour:17,
  },
  'apex-tradovate-50k-intraday-20261201': {
    plan:'Apex Tradovate 50K Intraday Evaluation', model:'intraday',
    source:'https://apextraderfunding.com/help-center/intraday-trailing-drawdown-accounts/intraday-trailing-drawdown-explained/',
    timezone:'America/New_York', boundaryHour:18,
  },
} as const;
export type DrawdownVersion = keyof typeof drawdownVersions;
export function instantUtc(s:unknown):s is string {
  return typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && isCalendarInstant(s)
    && new Date(s).toISOString()===s;
}
interface EquityInterval {
  from:string; through:string;
  openCents:number; highCents:number; lowCents:number; closeCents:number;
  /** Explicit official daily settlement; never infer it from the last recorded trade. */
  settlement:boolean;
}
interface EquityEvidence {
  source:'firm-net-liquidation'; reference:string; attemptOpenedAt:string;
  completeFromAttemptOpen:true; includesAllMarksAndSettlements:true; intervals:EquityInterval[];
}
const isRecord=(x:unknown):x is Record<string,unknown> => typeof x==='object' && x!==null;
function isEvidence(x:unknown):x is EquityEvidence {
  return isRecord(x) && x.source==='firm-net-liquidation' && typeof x.reference==='string' && !!x.reference.trim()
    && instantUtc(x.attemptOpenedAt) && x.completeFromAttemptOpen===true && x.includesAllMarksAndSettlements===true
    && Array.isArray(x.intervals) && x.intervals.length>0;
}
function isInterval(x:unknown):x is EquityInterval {
  return isRecord(x) && instantUtc(x.from) && instantUtc(x.through) && x.from<x.through
    && typeof x.settlement==='boolean' && [x.openCents,x.highCents,x.lowCents,x.closeCents].every(Number.isSafeInteger)
    && Number(x.lowCents)<=Math.min(Number(x.openCents),Number(x.closeCents))
    && Number(x.highCents)>=Math.max(Number(x.openCents),Number(x.closeCents));
}

export function firmDayFormatter(timezone: string | null, hour: number | null) {
  if (!timezone || hour===null || !Number.isInteger(hour) || hour<0 || hour>23) return () => '';
  try {
    const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
    return (instant:Date) => {
      const p=Object.fromEntries(fmt.formatToParts(instant).map(v=>[v.type,v.value]));
      return new Date(Date.UTC(+p.year,+p.month-1,+p.day+(hour>0 && +p.hour>=hour ? 1:0))).toISOString().slice(0,10);
    };
  } catch {return () => '';}
}

/** Pure cent arithmetic shared by observed accounts and synthetic rule profiles. */
export function nextFloor(previous:bigint, mark:bigint, distance:bigint, cap:bigint|null) {
  const proposed=mark-distance;
  const limited=cap!==null && proposed>cap ? cap : proposed;
  return limited>previous ? limited : previous;
}

/** The three named USD evaluation versions above use a $2,000 distance on $50,000.
 * Rechecked 2026-12-07: Topstep Labs static and standard MLL pages above;
 * Apex 50K table: https://apextraderfunding.com/help-center/evaluation-accounts/ea/intraday-trailing-drawdown-evaluations/
 * Product-level evidence alone never establishes terms for an owner, account or attempt.
 * Input is attempt-scoped observed NET ACCOUNT equity in USD cents, including open positions and costs.
 * A price candle, MAE/MFE in points or a list of closes cannot satisfy this contract.
 */
export function markedDrawdown(version:DrawdownVersion, raw:unknown, from:string, through:string, coveredThrough:string,
  asOf:string, applicable:boolean) {
  const policy=drawdownVersions[version];
  const day=firmDayFormatter(policy.timezone,policy.boundaryHour);
  let floor=4800000n, close=5000000n;
  let historicalBreachDay:string|null=null, uncertain=false, last:string|null=null, settlementDay='';
  let complete=false;
  if(isEvidence(raw) && day(new Date(raw.attemptOpenedAt))===from) {
    let expected=raw.attemptOpenedAt;
    for(const bar of raw.intervals) {
      if(isRecord(bar) && instantUtc(bar.from) && bar.from>=asOf) continue;
      if(!isInterval(bar) || bar.from!==expected || BigInt(bar.openCents)!==close) {
        if(isRecord(bar) && instantUtc(bar.from) && bar.from<expected) historicalBreachDay=null;
        last=null;break;
      }
      if(bar.through>asOf || bar.through>coveredThrough) break;
      const label=day(new Date(bar.through)), earlier=day(new Date(bar.from));
      if(label>through || label<from) break;
      const high=BigInt(bar.highCents), low=BigInt(bar.lowCents);
      // A firm-day change inside a moving interval makes its event day unknowable.
      // A complete EOD series must identify each settlement before the next session.
      if ((earlier!==label && (high!==low || policy.model==='eod' && settlementDay!==earlier)) ||
          (settlementDay===label && (high!==low || bar.settlement))) break;
      close=BigInt(bar.closeCents);
      const endFloor=policy.model==='intraday' ? nextFloor(floor,high,200000n,null) : floor;
      // Low touching the opening floor, or close touching the raised floor, breaches under every path.
      // A low only below the potential intrabar high-water floor has unresolved ordering.
      if(low<=floor || close<=endFloor) historicalBreachDay??=label;
      else if(low<=endFloor) uncertain=true;
      floor=endFloor;
      if(policy.model==='eod' && bar.settlement) {
        floor=nextFloor(floor,close,200000n,5000000n);
        settlementDay=label;
      }
      expected=bar.through;last=bar.through;
    }
    // Any overlapping, duplicate or ill-formed record up to the evaluation time
    // invalidates the report; a future record cannot contribute its values.
    complete=last===asOf && coveredThrough===asOf;
  }
  const state=!applicable ? 'indeterminate' : historicalBreachDay ? 'confirmed_breach'
    : complete && !uncertain ? 'confirmed_no_breach' : 'indeterminate';
  return {drawdownState:state as 'indeterminate'|'confirmed_breach'|'confirmed_no_breach',
    drawdownBreached:state==='indeterminate'?null:state==='confirmed_breach',historicalBreachDay,
    drawdownFloor:applicable && (complete || policy.model==='static') ? reportMoney(floor,0) : null,
    drawdownHeadroom:applicable && complete ? reportMoney(close-floor,0):null,
    observedNetLiquidation:applicable && complete ? reportMoney(close,0):null};
}
