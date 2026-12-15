import { computeEvalStatus } from '../shared/evalGuard';
import { confirmedCents, reportMoney } from '../shared/dailyReports';
import { firmDayFormatter } from '../shared/propEquityPath';
import { drawdownFloor, type DdType } from '../shared/propRules';
import { exactCents, type PropObservation } from '../shared/propStanding';

interface Settings {
  profileStart?: string | null; floorCap?: number | null;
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
    net:null as number|null, dailyHeadroom:null as number|null, drawdownHeadroom:null as number|null, reason:''};
  if (!today) return {...result,reason:'Account timezone or trading-day boundary unavailable.'};
  const points=new Map<string,bigint>();
  let dailyNet=0n, dailyKnown=true, todayObserved=false, historyKnown=true, magnitude=0n;
  for (const row of rows) {
    if (!row.instant) {historyKnown=false;dailyKnown=false;continue;}
    const session=day(new Date(row.instant));
    if (settings.profileStart && session<settings.profileStart) continue;
    const net=row.assigned ? confirmedCents({...row,trade_date:row.instant.slice(0,10)},'net') : null;
    if (net===null) {historyKnown=false;if(session===today)dailyKnown=false;continue;}
    points.set(row.instant,(points.get(row.instant)??0n)+net);
    magnitude+=net<0n?-net:net;
    if(session===today){todayObserved=true;dailyNet+=net;}
  }
  if (todayObserved && dailyKnown && daily!==null && daily>0n) result.dailyHeadroom=reportMoney(daily+dailyNet,0);
  const kind=settings.prop_dd_type, trigger=exactCents(settings.prop_lock_trigger), cap=exactCents(settings.prop_lock_floor);
  const lockValid=(trigger===null && cap===null) || (kind==='eod' && trigger!==null && cap!==null && trigger>cap && cap>0n);
  if (settings.profileStart===null || (settings.profileStart && settings.profileStart>today)) {
    return {...result, dailyHeadroom:null, reason:'Evaluation start unavailable or in the future.'};
  }
  if (historyKnown && points.size && magnitude<=BigInt(Number.MAX_SAFE_INTEGER))
    result.net=reportMoney([...points.values()].reduce((sum,n)=>sum+n,0n),0);
  if(historyKnown && points.size && start!==null && start>0n && dd!==null && dd>0n &&
    start+dd+magnitude<=BigInt(Number.MAX_SAFE_INTEGER) && lockValid &&
    (kind==='static' || kind==='eod' || kind==='intraday')) {
    const path=[...points].sort(([x],[y])=>x.localeCompare(y)).map(([instant,n])=>({day:day(new Date(instant)),pnl:Number(n)}));
    // Only completed days advance an EOD peak. Reuse the existing floor implementation in whole cents.
    const prior=kind==='eod'?path.filter(p=>p.day<today):path;
    const floor=drawdownFloor(prior,Number(start),Number(dd),kind,settings.prop_lock_at_start===true);
    let floorCents=BigInt(floor.floor);
    if(trigger!==null && cap!==null && BigInt(floor.peak)>=trigger && floorCents>cap)floorCents=cap;
    const profileCap=exactCents(settings.floorCap);
    if (kind!=='static' && profileCap!==null) {
      if (profileCap<start-dd) return {...result,reason:'Lock floor below initial floor.'};
      if (floorCents>profileCap) floorCents=profileCap;
    }
    const balance=start+[...points.values()].reduce((a,b)=>a+b,0n);
    result.drawdownHeadroom=reportMoney(balance-floorCents,0);
  }
  if(result.dailyHeadroom===null || result.drawdownHeadroom===null)
    result.reason='One or more limits unavailable. Check account settings, session dates and recorded net results.';
  return result;
}


// Keep the firm's published rules, selected options and observed equity distinct.
// Reuse Eval Guard for the EOD high-water mark, lock and consistency arithmetic.
// Never promote the reconstructed close sequence to a firm pass or equity observation.
export function lucidMonitor(a: Settings & {
  prop_preset:string|null; currency:string|null; prop_profit_target:number|null;
  attempt_id:number|null; prop_consistency_pct:number|null;
}, rows:PropObservation[], asOf:Date, active:boolean) {
  if (a.prop_preset!=='lucid-25k') return null;
  // Legacy custom-size accounts can retain the preset name. They only use configured monitoring.
  const size=exactCents(a.prop_starting_balance);
  if (size!==null && size>0n && size!==2500000n) return null;
  const warnings: {kind:string;text:string}[]=[];
  const out={attempt:a.attempt_id,day:null as string|null,floor:null as number|null,
    buffer:null as number|null, dailyRoom:null as number|null, profit:null as number|null,
    requiredTotal:null as number|null, remaining:null as number|null, bestDay:null as number|null,
    warnings,reason:'',locked:false};
  const unavailable=(reason:string)=>({...out,reason});
  if(!active || !a.attempt_id) return unavailable('Select one active attempt. Start and attribution must be checked.');
  const pct=Number(a.prop_consistency_pct);
  if (a.currency!=='USD' || a.prop_dd_type!=='eod' || a.prop_lock_at_start ||
      exactCents(a.prop_starting_balance)!==2500000n || exactCents(a.prop_max_drawdown)!==100000n ||
      exactCents(a.prop_profit_target)!==125000n || exactCents(a.prop_lock_trigger)!==2610000n ||
      exactCents(a.prop_lock_floor)!==2510000n || ![40,50].includes(pct))
    return unavailable('Settings differ from the published evaluation. Review the account rules.');
  const day=firmDayFormatter('America/New_York',18);
  const today=day(asOf);
  if(!today) return unavailable('No session clock.');
  const byDay=new Map<string,bigint>();
  for(const row of rows) {
    if(row.price_basis==='reference') continue;
    if(!row.assigned || !row.instant || !Number.isFinite(Date.parse(row.instant)))
      return unavailable('Unallocated trades or incomplete attempt history.');
    if(Date.parse(row.instant)>asOf.getTime()) continue;
    const d=day(new Date(row.instant));
    const net=confirmedCents({...row,trade_date:d,valuationInstant:row.instant},'net');
    if(!d || net===null) return unavailable('Missing confirmed net P&L or closing time.');
    byDay.set(d,(byDay.get(d)??0n)+net);
  }
  if(!byDay.size) return unavailable('No confirmed closes for this attempt.');
  const closes=[];
  let balance=2500000n;
  for(const [d,net] of [...byDay].sort(([a],[b])=>a.localeCompare(b))) {
    if(d===today) continue;
    balance+=net;
    const value=reportMoney(balance,0);
    if(value==null || balance<=0n || balance>1000000000000n) return unavailable('Check reported balance.');
    closes.push({day:d,balance:value});
  }
  const dll=exactCents(a.prop_daily_loss_limit);
  const limit=dll!==null && dll>0n ? reportMoney(dll,0) : null;
  const current=byDay.get(today);
  const pnl=current===undefined?null:reportMoney(current,0);
  if(current!==undefined && (pnl===null || Math.abs(pnl)>10000000000)) return unavailable('Check session P&L.');
  const guard=computeEvalStatus({start:25000,target:1250,maxLoss:1000,lockTrigger:26100,lockFloor:25100,
    consistencyPct:pct,dailyLossLimit:limit,dailyStop:null},closes,{day:today,pnl});
  if(!guard) return unavailable('Check evaluation settings.');
  const dailyRoom=current!==undefined && limit!==null ? reportMoney(dll!+current,0) : null;
  if(current!==undefined) {
    if(dailyRoom!==null && limit!==null && dailyRoom < limit/4)
      warnings.push({kind:'daily',text:dailyRoom<=0?'Configured daily limit reached. Check lockout.':'Daily loss room below 25%.'});
    if(guard.buffer<250) warnings.push({kind:'floor',text:guard.buffer<=0?'Journal at or below the floor.':'Less than USD 250 above the floor.'});
    if(guard.requiredTotal>1250 && guard.profit<guard.requiredTotal)
      warnings.push({kind:'consistency',text:'Largest session raises the consistency target. Check the firm dashboard.'});
    if(guard.profit>=1250) warnings.push({kind:'target',text:'Base target reached on recorded closes. Eligibility unverified.'});
  }
  return {...out,day:today,floor:guard.floor,locked:guard.floorLocked,buffer:guard.buffer,dailyRoom,
    profit:guard.profit,requiredTotal:guard.requiredTotal,bestDay:guard.largestDay,
    remaining:guard.toTarget==null?null:Math.max(0,guard.toTarget),
    reason:[limit===null?'Enter the dashboard daily loss amount.':'',
      current===undefined?'Last recorded close only. No recorded results today.':'',
      guard.breachDay?'Recorded floor touch on '+guard.breachDay+'.':''].filter(Boolean).join(' ')};
}
