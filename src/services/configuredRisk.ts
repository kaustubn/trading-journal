import { confirmedCents, reportMoney } from '../shared/dailyReports';
import { firmDayFormatter } from '../shared/propEquityPath';
import { drawdownFloor, type DdType } from '../shared/propRules';
import { exactCents, type PropObservation } from '../shared/propStanding';

interface Settings {
  timezone: string | null; day_boundary_hour: number | null; prop_starting_balance: number | null;
  prop_max_drawdown: number | null; prop_daily_loss_limit: number | null; prop_dd_type: DdType | null;
  prop_lock_at_start: boolean | null; prop_lock_trigger: number | null; prop_lock_floor: number | null;
}

export const configuredLabel = 'Based on your configured rules — unverified.';

// A journal-close monitor. It cannot establish the firm's live liquidation equity.
export function configuredRisk(settings: Settings, rows: PropObservation[], asOf: Date) {
  const {timezone,day_boundary_hour:hour} = settings;
  const format = firmDayFormatter(timezone==='BC'?'Etc/GMT+7':timezone,hour);
  const earlyBC = timezone==='BC' ? firmDayFormatter('America/Vancouver',hour) : format;
  const day = (d:Date) => d.getTime()<Date.UTC(2026,2,8,10) ? earlyBC(d) : format(d);
  const today=day(asOf);
  const start=exactCents(settings.prop_starting_balance), dd=exactCents(settings.prop_max_drawdown);
  const daily=exactCents(settings.prop_daily_loss_limit);
  const result = {label:configuredLabel, basis:'recorded realized closes', day:today || null,
    dailyHeadroom:null as number|null, drawdownHeadroom:null as number|null, reason:''};
  if (!today) return {...result,reason:'Account timezone or trading-day boundary unavailable.'};
  const points=new Map<string,bigint>();
  let dailyNet=0n, dailyKnown=true, todayObserved=false, historyKnown=true, magnitude=0n;
  for (const row of rows) {
    if (!row.instant) {historyKnown=false;dailyKnown=false;continue;}
    const session=day(new Date(row.instant));
    const net=row.assigned ? confirmedCents({...row,trade_date:row.instant.slice(0,10)},'net') : null;
    if (net===null) {historyKnown=false;if(session===today)dailyKnown=false;continue;}
    points.set(row.instant,(points.get(row.instant)??0n)+net);
    magnitude+=net<0n?-net:net;
    if(session===today){todayObserved=true;dailyNet+=net;}
  }
  if (todayObserved && dailyKnown && daily!==null && daily>0n) result.dailyHeadroom=reportMoney(daily+dailyNet,0);
  const kind=settings.prop_dd_type, trigger=exactCents(settings.prop_lock_trigger), cap=exactCents(settings.prop_lock_floor);
  const lockValid=(trigger===null && cap===null) || (kind==='eod' && trigger!==null && cap!==null && trigger>cap && cap>0n);
  if(historyKnown && points.size && start!==null && start>0n && dd!==null && dd>0n &&
    start+dd+magnitude<=BigInt(Number.MAX_SAFE_INTEGER) && lockValid &&
    (kind==='static' || kind==='eod' || kind==='intraday')) {
    const path=[...points].sort(([x],[y])=>x.localeCompare(y)).map(([instant,n])=>({day:day(new Date(instant)),pnl:Number(n)}));
    // Only completed days advance an EOD peak. Reuse the existing floor implementation in whole cents.
    const prior=kind==='eod'?path.filter(p=>p.day<today):path;
    const floor=drawdownFloor(prior,Number(start),Number(dd),kind,settings.prop_lock_at_start===true);
    let floorCents=BigInt(floor.floor);
    if(trigger!==null && cap!==null && BigInt(floor.peak)>=trigger && floorCents>cap)floorCents=cap;
    const balance=start+[...points.values()].reduce((a,b)=>a+b,0n);
    result.drawdownHeadroom=reportMoney(balance-floorCents,0);
  }
  if(result.dailyHeadroom===null || result.drawdownHeadroom===null)
    result.reason='One or more limits unavailable. Check account settings, session dates and recorded net results.';
  return result;
}
