import {averageMoney, reportMoney} from './dailyReports';

export interface CashRow {
  id:number; account_id:number; currency:string|null; trade_date:string;
  delivery_contract?:string|null; verifiedSide?:string|null;
  net:bigint|null; gross:bigint|null; finalDay?:string|null; valuationConflict?:boolean;
}
type Undated = Pick<CashRow,'id'|'account_id'|'currency'|'delivery_contract'>;
const key=(row:Undated)=>row.account_id+'/'+row.id;
function amounts(values:(bigint|null)[], unknown:number, comparable:boolean) {
  const known=values.filter((n):n is bigint=>n!==null);
  const population=values.length+unknown, valued=comparable?known.length:0;
  const missing=population-valued;
  const subtotal=valued ? reportMoney(known.reduce((s,n)=>s+n,0n),0) : null;
  const status=!population?'empty':!comparable?'unavailable':!valued?'unknown':subtotal===null?'unavailable':missing?'incomplete':'complete';
  return {population,valued,missing,knownSubtotal:subtotal,total:status==='complete'?subtotal:null,status};
}

export function periodPerformance(rows:readonly CashRow[], unallocated:readonly Undated[], from?:string,to?:string) {
  const inPeriod=(day:string)=>(!from || day>=from) && (!to || day<=to);
  const currencies=new Set([...rows,...unallocated].map(row=>row.currency));
  const currency=currencies.size===1 ? [...currencies][0] : null;
  const comparable=currency!=null && ['USD','CAD','INR'].includes(currency);
  const period=rows.filter(row=>inPeriod(row.trade_date));
  const byTrade=new Map<string,CashRow[]>();
  for(const row of rows){
    const id=key(row), list=byTrade.get(id);
    if(list) list.push(row); else byTrade.set(id,[row]);
  }
  const uncertain=new Set(unallocated.map(key)), excluded=new Set(uncertain);
  const nets:(bigint|null)[]=[], grossValues:(bigint|null)[]=[];
  const earlier:(bigint|null)[]=[], outside:(bigint|null)[]=[];
  let wins=0,losses=0,flat=0,positive=0n,negative=0n,partiallyClosedAtPeriodEnd=0;
  const sum=(list:CashRow[],basis:'net'|'gross')=>list.reduce<bigint|null>((s,r)=>s===null||r[basis]===null?null:s+r[basis],0n);
  for(const [id,list] of byTrade){
    const inside=list.filter(r=>inPeriod(r.trade_date));
    const last=list[0].finalDay;
    if(!last || !list.every(r=>r.finalDay===last) || uncertain.has(id)){
      if(inside.length){excluded.add(id);uncertain.add(id);}
      for(const row of inside)outside.push(row.net);
      continue;
    }
    if(!inPeriod(last)){
      if(inside.length){excluded.add(id);partiallyClosedAtPeriodEnd++;for(const row of inside)outside.push(row.net);}
      continue;
    }
    const net=sum(list,'net');nets.push(net);grossValues.push(sum(list,'gross'));
    for(const row of list)if(!inPeriod(row.trade_date))earlier.push(row.net);
    if(net===null)continue;
    if(net>0n){wins++;positive+=net;}else if(net<0n){losses++;negative-=net;}else flat++;
  }
  const cash={net:amounts(period.map(r=>r.net),unallocated.length,comparable),
    gross:amounts(period.map(r=>r.gross),unallocated.length,comparable),datedTrades:new Set(period.map(key)).size,
    distinctSessions:new Set(period.map(r=>r.trade_date)).size,unallocated:unallocated.length,
    conflicts:period.filter(r=>r.valuationConflict).length};
  const net=amounts(nets,uncertain.size,comparable);
  const complete=net.status==='complete';
  const ratioState=uncertain.size || (nets.length && !complete)?'incomplete':!nets.length?'unavailable':
    negative?'finite':positive?'no_losses':'all_flat';
  const profitFactor={state:ratioState,value:ratioState==='finite'?averageMoneyRatio(positive,negative):null};
  // Empty bridge adjustments are structural zero; uncertain classifications leave the bridge open.
  const adjustment=(v:(bigint|null)[])=>!uncertain.size && comparable ? (v.length?amounts(v,0,true).total:0):null;
  function buckets(dimension:'session'|'instrument'|'side'|'account') {
    const groups=new Map<string,(bigint|null)[]>();
    function add(label:string,value:bigint|null){
      const values=groups.get(label);
      if(values)values.push(value);else groups.set(label,[value]);
    }
    for(const row of period){
      const label=dimension==='account'?String(row.account_id):dimension==='session'?row.trade_date:
        dimension==='instrument'?row.delivery_contract:row.verifiedSide;
      add(label || 'Unclassified',row.net);
    }
    for(const row of unallocated) add(dimension==='session'?'Unallocated':
      dimension==='account'?String(row.account_id):dimension==='instrument' && row.delivery_contract?row.delivery_contract:'Unclassified',null);
    return [...groups].map(([label,values])=>({label,net:amounts(values,0,comparable)}));
  }
  const dimensions={account:buckets('account'),session:buckets('session'),instrument:buckets('instrument'),side:buckets('side')};
  return {currency,cash,dimensions,closed:{population:nets.length,excludedTrades:excluded.size,partiallyClosedAtPeriodEnd,unverifiedTrades:uncertain.size,
    net,complete,wins:complete?wins:null,losses:complete?losses:null,breakeven:complete?flat:null,
    grossZeroCount:complete && grossValues.every(v=>v!==null)?grossValues.filter(v=>v===0n).length:null,
    winRate:complete?100*wins/nets.length:null,averageWin:complete?averageMoney(positive,wins):null,
    averageLoss:complete?averageMoney(negative,losses):null,averageNet:complete?averageMoney(positive-negative,nets.length):null,profitFactor},
    bridge:{earlierCashForClosedTrades:adjustment(earlier),periodCashOutsideClosedCohort:adjustment(outside)}};
}

// A dimensionless ratio rounded to two decimal places, without converting ledger sums to binary floats.
function averageMoneyRatio(numerator:bigint,denominator:bigint) {
  const hundredths=(200n*numerator+denominator)/(2n*denominator);
  return (hundredths/100n).toString()+'.'+(hundredths%100n).toString().padStart(2,'0');
}
export type PeriodPerformance=ReturnType<typeof periodPerformance>;
