import {sizeEstimate, verifiedContract, type SizeInputs, type Spec} from './riskProfile';

export interface Bar {
  timestamp:number; symbol:string; open:number; high:number; low:number; close:number; volume:number;
}
export type Plan = SizeInputs & {target:number; side:'long'|'short'; note:string};
export type Position = Plan & {entry:number; symbol:string; time:number; stopPrice:number; targetPrice:number};
type Reason = 'stop'|'target'|'manual'|'both levels'|'missing interval'|'contract changed'|'session ended';
export type Result = Position & {
  end:number; reason:Reason; exit:number|null; gross:number|null; net:number|null;
  outcome:'simulated'|'unresolved';
};
export type Frame = {
  bar:Bar; position?:Position; pending?:Plan; closing?:boolean;
  results:readonly Result[]; warning?:string; ended?:boolean;
};
const fail=():never=>{throw Error('Check CSV order, interval, instrument and numeric values.')};
const number=(s:string)=>{
  if(!/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(s)) return fail();
  const [a,b='']=s.split('.');
  if(a.length>9 || /[1-9]/.test(b.slice(6)))return fail();
  return Number(s);
};
function units(n:number) {
  const u=Math.round(n*1e6);
  if(!Number.isSafeInteger(u)||u/1e6!==n)return fail();
  return u;
}
function ticks(n:number,tick:number){
  const a=units(n), b=units(tick);
  if(a<=0 || b<=0 || a%b)return fail();
  return a/b;
}
const price=(base:number,offset:number)=>(units(base)+units(offset))/1e6;

export function parseBar(line:string,tick:number):Bar {
  const cols=line.split(',');
  if(cols.length!==7)return fail();
  const [clock,o,h,l,c,v,symbol]=cols;
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?Z?$/.test(clock) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/!-]{0,39}$/.test(symbol))return fail();
  const utc=clock.replace(/Z$/,'');
  const timestamp=Date.parse(utc+'Z');
  if(!Number.isFinite(timestamp)||new Date(timestamp).toISOString().slice(0,utc.length)!==utc)return fail();
  const [open,high,low,close]=[o,h,l,c].map(number);
  for(const x of [open,high,low,close])ticks(x,tick);
  if(low>Math.min(open,close)||high<Math.max(open,close))return fail();
  const volume=number(v);
  if(volume===0)return fail();
  return {timestamp,symbol,open,high,low,close,volume};
}

// Dates and the optional window refer to UTC bar starts. A session never crosses a UTC day.
export function sessionRows(csv:string,day:string,from:string,until:string) {
  const start=day+'T'+from, end=day+'T'+until;
  const time=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if(!/^\d{4}-\d\d-\d\d$/.test(day)||!time.test(from)||(!time.test(until)&&until!=='24:00')||start>=end)
    throw Error('Choose a valid UTC day and time range.');
  if(!/^\uFEFF?ts_utc,open,high,low,close,volume,symbol\r?\n/.test(csv))
    throw Error('Expected ts_utc,open,high,low,close,volume,symbol.');
  const prefix=day+'T';
  const offset=csv.indexOf('\n'+prefix);
  if(offset<0)throw Error('No bars on this UTC date.');
  const lines:string[]=[];
  let at=offset+1;
  while(at<csv.length && csv.startsWith(prefix,at)){
    const next=csv.indexOf('\n',at);
    const row=csv.slice(at,next<0?undefined:next).replace(/\r$/,'');
    const stamp=row.slice(0,16);
    if(stamp>=start && stamp<end)lines.push(row);
    if(next<0)break;
    at=next+1;
  }
  if(at<csv.length && !csv.startsWith(prefix,at) && csv.includes('\n'+prefix,at))
    throw Error('Interrupted UTC day. Remove blank rows and check CSV order.');
  if(!lines.length)throw Error('No bars in the selected window.');
  if(lines.length>86400)throw Error('Limit the UTC window to 86,400 bars.');
  return lines;
}

export function replaySpec(symbol:string,tick:number,point:number,currency:string):Spec {
  if(!/^[A-Z]{3}$/.test(currency)||units(tick)<=0||units(point)<=0)return fail();
  const known=verifiedContract(symbol);
  if(known && (known.spec.tick!==tick||known.spec.point!==point||known.spec.currency!==currency))
    throw Error('Values conflict with the reviewed instrument specification.');
  return known?.spec ?? {symbol,exchange:'User supplied',asset:'futures',currency,tick,point};
}
export function preview(spec:Spec,plan:Plan){
  if(!['long','short'].includes(plan.side)||!Number.isSafeInteger(plan.quantity)||plan.quantity<=0||
     plan.quantity>1e6||!Number.isFinite(plan.target)||plan.target<=0||plan.note.length>500)return null;
  const p=sizeEstimate(spec,spec.currency,plan);
  if(!p)return null;
  if([plan.entrySlip,plan.exitSlip,plan.fee].some(n=>n!==undefined && (!Number.isFinite(n)||n<0||n>=1e9||Math.round(n*1e6)/1e6!==n)))return null;
  if([plan.entrySlip,plan.exitSlip].some(n=>n!==undefined && units(n)%units(spec.tick!)))return null;
  if([plan.entrySlip,plan.exitSlip,plan.fee].every(n=>n!==undefined) && (p.modelled===null || p.reward===null))return null;
  return p;
}

function finish(spec:Spec,p:Position,b:Bar,reason:Reason,exit:number|null):Result {
  const end=b.timestamp;
  if(exit===null)return {...p,exit,end,reason,outcome:'unresolved',gross:null,net:null};
  const move=(p.side==='long'?1:-1)*(units(exit)-units(p.entry));
  const amount=BigInt(move)*BigInt(units(spec.point!))*BigInt(p.quantity);
  const dollars=(v:bigint)=>{
    if(v%10000000000n!==0n || !Number.isSafeInteger(Number(v/10000000000n)))return null;
    return Number(v/10000000000n)/100;
  };
  const slip=reason==='target'?0:p.exitSlip;
  let net=null;
  if(slip!==undefined && p.fee!==undefined && p.entrySlip!==undefined){
    const charge=BigInt(p.quantity)*((BigInt(units(slip))+BigInt(units(p.entrySlip)))*BigInt(units(spec.point!))+BigInt(units(p.fee))*1000000n);
    net=dollars(amount-charge);
  }
  return {...p,exit,end,reason,outcome:'simulated',gross:dollars(amount),net};
}

// Compare in integer ticks. The opening print precedes extremes. Never invent their sequence.
function bracket(spec:Spec,p:Position,b:Bar,closing:boolean):Result|undefined{
  const sign=p.side==='long'?1:-1;
  const distance=(n:number)=>sign*(units(n)-units(p.entry));
  const stop=-units(p.stop), target=units(p.target);
  const through=target+units(spec.tick!);
  const later=b.timestamp>p.time;
  const open=distance(b.open);
  if(open<=stop)return finish(spec,p,b,'stop',b.open);
  if(later && open>=through)return finish(spec,p,b,'target',p.targetPrice);
  if(closing)return finish(spec,p,b,'manual',b.open);
  const hitStop=Math.min(distance(b.low),distance(b.high))<=stop;
  const best=Math.max(distance(b.low),distance(b.high));
  if(hitStop && best>=target)return finish(spec,p,b,'both levels',null);
  if(hitStop)return finish(spec,p,b,'stop',p.stopPrice);
  if(later && best>=through)return finish(spec,p,b,'target',p.targetPrice);
}

// A decision made after a completed bar can only enter/exit at the next observed open.
export function advance(last:Frame|undefined,b:Bar,spec:Spec,intervalMs:number):Frame {
  if(!Number.isSafeInteger(intervalMs)||intervalMs<1000||last?.ended)return fail();
  const out:Frame={bar:b,results:last?.results??[]};
  if(!last)return out;
  const delta=b.timestamp-last.bar.timestamp;
  if(delta<intervalMs || delta%intervalMs)return fail();
  let p=last.position;
  const reason=b.symbol!==last.bar.symbol?'contract changed':delta>intervalMs?'missing interval':null;
  if(reason){
    if(p)out.results=[...last.results,finish(spec,p,b,reason,null)];
    out.warning=reason+'. No carry or pending entry across this boundary.';
    return out;
  }
  if(!p && last.pending){
    const plan=last.pending;
    if(!preview(spec,plan))return fail();
    const sign=plan.side==='long'?1:-1;
    p={...plan,time:b.timestamp,symbol:b.symbol,entry:b.open,stopPrice:price(b.open,-sign*plan.stop),
      targetPrice:price(b.open,sign*plan.target)};
    if(p.stopPrice<=0 || p.targetPrice<=0)return fail();
  }
  if(p){
    const result=bracket(spec,p,b,!!last.closing);
    if(result)out.results=[...last.results,result];
    else out.position=p;
  }
  return out;
}

export class LocalReplay {
  readonly #history:Frame[]=[];
  readonly #lines:string[];
  readonly #interval:number;
  #beforeEnd?:Frame;
  readonly spec:Spec;
  readonly #root:string;
  constructor(lines:string[],seconds:number,tick:number,point:number,currency:string){
    if(!lines.length||!Number.isSafeInteger(seconds)||seconds<1||!Number.isSafeInteger(seconds*1000))throw Error('Choose a positive whole bar length in seconds.');
    this.#lines=lines.slice();this.#interval=seconds*1000;
    const bar=parseBar(lines[0],tick);
    this.spec=Object.freeze(replaySpec(bar.symbol,tick,point,currency));
    this.#root=bar.symbol;
    this.#history.push(advance(undefined,bar,this.spec,this.#interval));
  }
  get current(){return this.#history[this.#history.length-1];}
  get visible(){return this.#history.slice(-240).map(f=>f.bar);}
  get count(){return this.#history.length;}
  private update(f:Frame){this.#history[this.count-1]=f;}
  queue(plan:Plan){
    const f=this.current;
    if(f.ended||f.position||f.pending||!preview(this.spec,plan))throw Error('Check size, tick grid and costs.');
    this.update({...f,pending:{...plan}});
  }
  cancel(){this.update({...this.current,pending:undefined,closing:false});}
  close(){if(this.current.position)this.update({...this.current,closing:true});}
  step(){
    const f=this.current;
    if(f.ended)return;
    if(this.count===this.#lines.length){
      const results=f.position?[...f.results,finish(this.spec,f.position,f.bar,'session ended',null)]:f.results;
      this.#beforeEnd=f;
      this.update({bar:f.bar,results,ended:true,warning:'End of observed window. No assumed closing fill.'});
      return;
    }
    const b=parseBar(this.#lines[this.count],this.spec.tick!);
    if(b.symbol!==this.#root){
      const known=verifiedContract(this.#root);
      if(!known || verifiedContract(b.symbol)?.spec.symbol!==known.spec.symbol)throw Error('Different instrument. Start a separate replay.');
    }
    this.#history.push(advance(f,b,this.spec,this.#interval));
  }
  rewind(){
    if(this.#beforeEnd){
      this.update(this.#beforeEnd);
      this.#beforeEnd=undefined;
      this.cancel();
      return;
    }
    if(this.count===1)return this.reset();
    this.#history.pop();
    this.cancel();
  }
  reset(){
    this.#beforeEnd=undefined;
    this.#history.length=1;
    this.update({bar:this.current.bar,results:[]});
  }
}
