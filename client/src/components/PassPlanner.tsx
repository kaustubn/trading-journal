import { useEffect,useState } from 'react';
import { checkLabels,sizeEstimate } from '../../../src/shared/riskProfile';
import type { Profile, Review, SizeInputs } from '../../../src/shared/riskProfile';
import { request, type Scope } from './ProfileSettings';

interface Status {
  profile:Profile|null; currency:string|null; attemptId:number|null; asOf:string;
  configuredRisk:{net:number|null; dailyHeadroom:number|null; drawdownHeadroom:number|null; reason:string};
  coach:{total:number;over:number|null;inside:number;outside:number;unknown:number}|null;
}
const cash=(value:number|null|undefined,currency:string|null)=>value==null || !currency ? 'Unavailable' :
  currency+' '+value.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:6});
const display=(v:unknown)=>v==null?'Unavailable':String(v);

function Metrics({items}:{items:[string,string][]}) {
  return <dl className="kit-metrics">{items.map(([label,value])=>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
export function Monitor({data}:{data:Status}) {
  const {profile,currency,configuredRisk:risk}=data;
  if (!profile) return <p>No confirmed profile. Open Settings → Rules &amp; instrument.</p>;
  const {rules:r,spec:s}=profile;
  return <>
    <div className="kit-kicker">{r.kind ?? 'Account'} · {r.firm??'Custom'} · {s.symbol??'Instrument unavailable'}</div>
    <h3>Recorded risk</h3>
    <small>User-confirmed rules · unverified by firm · {new Date(data.asOf).toLocaleString()}</small>
    <Metrics items={[[ 'Recorded net',cash(risk.net,currency)],['Drawdown room',cash(risk.drawdownHeadroom,currency)],
      ['Daily room',cash(risk.dailyHeadroom,currency)],['Max quantity',display(r.maxContracts)]]}/>
    {r.drawdown==='intraday'&&<p>Intraday trailing is based on closed trades; intraday peak unknown. Live liquidation equity is unavailable.</p>}
    {s.asset && s.asset!=='futures' && <p>Planning and session counts only. Verified trade P&amp;L is unavailable for custom instruments.</p>}
    {risk.reason&&<p>{risk.reason}</p>}
    <details><summary>Rules and payout eligibility</summary>
      <p>Start {display(r.startDate)} · Target {cash(r.target,currency)} · Daily loss {cash(r.dailyLoss,currency)} ·
        Drawdown {display(r.drawdown)} {cash(r.distance,currency)} · Floor lock {cash(r.lock,currency)}</p>
      <p>Consistency {r.consistency==null?'Unavailable':r.consistency+'%'} · Minimum days {display(r.minDays)}</p>
      <p>Payout rules · {r.payout || 'Unavailable'}</p>
    </details>
  </>;
}

function Sizing({data}:{data:Status}) {
  const [entry,edit]=useState<Partial<SizeInputs>>({});
  if(!data.profile) return null;
  const {spec,rules}=data.profile;
  const premium=spec.asset==='option';
  const money=(v:number|null|undefined)=>cash(v,data.currency);
  const result=entry.stop && entry.quantity ? sizeEstimate(spec,data.currency??undefined,entry as SizeInputs) : null;
  const input=(name:keyof SizeInputs,label:string)=><label>{label}
    <input type="number" step={name==='quantity'?1:'any'} min={name==='quantity'?1:0} placeholder="Unavailable"
      value={entry[name]??''} onChange={e=>edit({...entry,[name]:e.target.value===''?undefined:e.target.valueAsNumber})}/></label>;
  return <>
    <h3>{premium?'Premium debit':'Size Lab'}</h3>
    <p>{spec.exchange} · {spec.symbol} · {spec.asset} · Tick {display(spec.tick)} ·
      {premium?' Lot size '+display(spec.lot):' Value per point '+cash(spec.point,spec.currency??null)}</p>
    <div className="kit-grid">
      {input('quantity',premium?'Lots':'Quantity')}{input('stop',premium?'Premium per unit':'Stop distance in points')}
      {!premium&&input('target','Limit target distance')}
      {input('fee','Round-trip fees per '+(premium?'lot':'unit'))}
      {input('entrySlip','Entry slippage in points')}{input('exitSlip','Stop slippage in points')}
    </div>
    {entry.quantity && rules.maxContracts && entry.quantity>rules.maxContracts ?
      <p role="alert">Quantity exceeds your configured maximum.</p>:null}
    {spec.currency!==data.currency?<p>Currency mismatch. Conversion unavailable.</p>:
      !result?<p>Check the specification, whole quantity and tick increments. No amount is assumed.</p>:<>
        <Metrics items={[[premium?'Premium paid':'Planned risk',money(result.planned)],
          ['Modelled cost at risk',money(result.modelled)],['Tick value',money(result.tickValue)],
          ...(!premium?([['Modelled reward',money(result.reward)],['Reward / risk',result.ratio?.toFixed(2)??'Unavailable']] as [string,string][]):[])]}/>
        {result.modelled===null&&<p>Net unavailable. Enter fees and slippage explicitly, including any known zeros.</p>}
        {result.modelled!==null&&[data.configuredRisk.dailyHeadroom,data.configuredRisk.drawdownHeadroom].some(v=>v!==null&&v<=result.modelled!)&&
          <p role="alert">Modelled loss reaches a recorded limit. Stop and review.</p>}
        <p>{premium?'Long premium only. No Greeks or short-option risk.':'Limit targets assume no exit slippage.'} Actual trade risk is unavailable without execution evidence.</p>
      </>}
  </>;
}
function SessionCoach({data}:{data:Status}) {
  const c=data.coach,s=data.profile?.spec;
  if (!s) return null;
  if (!c) return <p>Session Coach unavailable. Check the attempt, rule day and start date.</p>;
  return <>
    <h3>Session Coach</h3>
    <p>Recorded entries · {s.exchange} {s.open??'?'} to {s.close??'?'} · {s.zone??'Clock unavailable'}. Weekday schedule only. Holidays and split sessions pending.</p>
    {!c?.total?<p>No matched entries for this instrument and attempt.</p>:<>
      <Metrics items={[[ 'In session',String(c.inside)],['Outside',String(c.outside)],['Clock unknown',String(c.unknown)],['Over size',display(c.over)]]}/>
      <p>{c.over?'Review entries over your quantity limit before your next session.':
        c.outside?'Review the timestamps of entries outside your configured hours.':
        c.unknown?'Check the account clock and instrument hours.':'No outside-session entries in this sample.'}</p>
    </>}
  </>;
}
function Playbooks({scope}:{scope:Scope}) {
  const [saved,setSaved]=useState<Record<string,Review>>({});
  const [ready,setReady]=useState(false);
  const [msg,message]=useState('');
  const [busy,setBusy]=useState(false);
  const blank={day:'',setup:'',checks:[] as string[],note:''};
  const [review,set]=useState<Review>(blank);
  const {token,accountId,attempt}=scope;
  useEffect(()=>{
    if(!attempt) return;
    const req=new AbortController();
    request({token,accountId,attempt},'playbook',undefined,req.signal).then(x=>{
      if (!req.signal.aborted) {setSaved(x.reviews);setReady(true);}
    }).catch(()=>{if(!req.signal.aborted)message('Could not load reviews.');});
    return ()=>req.abort();
  },[token,accountId,attempt]);
  if (!attempt) return <p>Select a single attempt to keep a daily playbook.</p>;
  return <form onSubmit={async e=>{
    e.preventDefault();setBusy(true);
    try {await request(scope,'playbook',review);setSaved({...saved,[review.day]:review});message('Review saved.');}
    catch {message('Could not save review.');} finally {setBusy(false);}
  }} onChange={()=>message('')}>
    <h3>Playbooks</h3>
    <p>One checklist and review per attempt and day. Select a saved day to edit it.</p>
    <fieldset disabled={!ready || busy}>
      <div className="kit-grid"><label>Trading day<input type="date" required value={review.day} onChange={e=>set(saved[e.target.value]??{...blank,day:e.target.value})}/></label>
        <label>Setup<input required maxLength={100} value={review.setup} onChange={e=>set({...review,setup:e.target.value})}/></label></div>
      {Object.entries(checkLabels).map(([key,label])=><label className="kit-check" key={key}>
        <input type="checkbox" checked={review.checks.includes(key)} onChange={e=>set({...review,checks:e.target.checked?
          [...review.checks,key]:review.checks.filter(x=>x!==key)})}/>{label}</label>)}
      <label>Post-trade review<textarea value={review.note} maxLength={1000} onChange={e=>set({...review,note:e.target.value})}/></label>
      <button type="submit">{saved[review.day]?'Update review':'Save review'}</button>
    </fieldset>
    <p role="status">{msg}</p>
    {Object.keys(saved).sort().reverse().map(day=><button type="button" key={day} disabled={busy}
      onClick={()=>{set(saved[day]);message('');}}>{day} · {saved[day].setup} · {saved[day].checks.length}/4</button>)}
  </form>;
}
export default function PassPlanner({scope,view}:{scope:Scope;view:string}) {
  const [data,setData]=useState<Status|null>(null);
  const [failed,fail]=useState(false);
  const {token,accountId,attempt}=scope;
  useEffect(()=>{
    const req=new AbortController();
    request({token,accountId,attempt},'prop-status',undefined,req.signal).then(x=>{
      if(!req.signal.aborted) setData(x.data);
    }).catch(()=>{if (!req.signal.aborted) fail(true);});
    return ()=>req.abort();
  },[token,accountId,attempt]);
  if (!data) return <p role="status">{failed?'Account risk unavailable.':'Loading account risk…'}</p>;
  return <section className="kit kit-panel" aria-label="Account rules and risk">
    <Monitor data={data}/>
    {view==='sizelab'&&<Sizing data={data}/>}
    {view==='coach'&&<SessionCoach data={data}/>}
    {view==='strategy'&&<Playbooks scope={scope}/>}
  </section>;
}
