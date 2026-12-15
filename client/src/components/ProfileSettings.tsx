import { useEffect, useState } from 'react';
import { accountKinds, assetKinds, firmNames, template, verifiedContract, validProfile } from '../../../src/shared/riskProfile';
import type { Profile, Rules, Spec } from '../../../src/shared/riskProfile';
import '../styles/RiskProfile.css';

export interface Scope {token:string; accountId:number; attempt:number|null}
export function endpoint({accountId,attempt}:Scope,path:string) {
  return '/api/accounts/'+accountId+'/'+path+(attempt ? '?attempt='+attempt : '');
}
export async function request(scope:Scope,path:string,body?:unknown,signal?:AbortSignal) {
  const response=await fetch(endpoint(scope,path),{signal,method:body?'PUT':'GET',
    cache:'no-store',headers:{Authorization:'Bearer '+scope.token,'Content-Type':'application/json'},
    body:body ? JSON.stringify(body) : undefined});
  if(!response.ok) throw new Error('Request failed');
  return response.json();
}
type Info={attempt:number|null;base:Profile;override:Profile|null;currency:string|null};
const ruleAmounts: [keyof Rules,string,number?][]=[
  ['balance','Starting balance'],['distance','Drawdown amount'],['lock','Lock floor'],['lockTrigger','EOD lock trigger'],
  ['dailyLoss','Daily loss limit'],['target','Profit target'],['consistency','Consistency %'],
  ['maxContracts','Max quantity',1],['minDays','Minimum days',1],['boundary','Day boundary hour',1]
];
export default function ProfileSettings({scope,onSaved}:{scope:Scope;onSaved:(currency?:string)=>void}) {
  const [data,setData]=useState<Info|null>(null);
  const [override,setOverride]=useState(false);
  const [draft,setDraft]=useState<Profile>({rules:{},spec:{},confirmed:false});
  const [code,setCode]=useState('');
  const [busy,setBusy]=useState(false);
  const [msg,setMsg]=useState('Loading profile…');
  const {accountId,attempt,token}=scope;
  useEffect(()=>{
    const controller=new AbortController();
    request({accountId,attempt,token},'profile',undefined,controller.signal).then((info:Info)=>{
      if (controller.signal.aborted) return;
      setData(info);
      setDraft({...((attempt && info.override) || info.base),confirmed:false});
      setOverride(!!(attempt && info.override));
      setMsg('');
    }).catch(()=>{if (!controller.signal.aborted) setMsg('Could not load profile. Reopen Settings.');});
    return ()=>controller.abort();
  },[accountId,attempt,token]);
  if (!data) return <p role="status">{msg}</p>;
  const {rules:r,spec:s}=draft;
  const update=(section:'rules'|'spec',key:string,value:string|number)=>{
    const identity=section==='spec' && ['symbol','exchange','asset'].includes(key);
    const copy:Record<string,unknown>=identity ?
      Object.fromEntries(Object.entries(draft.spec).filter(([field])=>['symbol','exchange','asset'].includes(field))) :
      {...draft[section]};
    if(value==='') delete copy[key]; else copy[key]=value;
    setDraft({...draft,[section]:copy,confirmed:false}); setMsg('');
  };
  const number=(section:'rules'|'spec',key:keyof Rules|keyof Spec,label:string,step=0.01)=>{
    const val=section==='rules'?r[key as keyof Rules]:s[key as keyof Spec];
    return <label key={key}>{label}<input type="number" step={step} min={key==='boundary'?0:step}
      max={key==='boundary'?23:undefined} placeholder="Unavailable" value={val??''}
      onChange={e=>update(section,key,e.target.value===''?'':e.target.valueAsNumber)} /></label>;
  };
  const pick=(section:'rules'|'spec',key:string,label:string,value:string|undefined,options:readonly string[])=>
    <label>{label}<select value={value??''} onChange={e=>update(section,key,e.target.value)}>
      <option value="">Unavailable</option>{options.map(x=><option value={x} key={x}>{x==='eod'?'End-of-day trailing':x==='intraday'?'Intraday trailing':x}</option>)}</select></label>;
  const field=(section:'rules'|'spec',key:string,label:string,value:string|undefined,type='text')=>
    <label>{label}<input type={type} placeholder="Unavailable" value={value??''} onChange={e=>
      update(section,key,key==='currency'?e.target.value.toUpperCase():e.target.value)} /></label>;
  const save=async(inherit=false)=>{
    if(!inherit && !validProfile(draft)) {setMsg('Confirm the profile. Check dates, zones and contract values. EOD trigger must equal floor plus drawdown.'); return;}
    setBusy(true);
    try {
      await request({...scope,attempt:override?attempt:null},'profile',inherit?{inherit:true}:draft);
      setData(override?{...data,override:inherit?null:draft}:{...data,base:draft});
      setDraft({...inherit ? data.base : draft,confirmed:false});
      if(inherit) setOverride(false);
      setMsg(inherit?'Using account settings.':!override && data.override?'Account saved. The attempt still has an override.':'Profile saved.');
      onSaved();
    } catch {setMsg('Could not confirm save. Check inputs and try again.');}
    finally {setBusy(false);}
  };
  const setAccountCurrency=async()=>{
    if (!/^[A-Z]{3}$/.test(code) || busy || data.currency!=null) return;
    if (!window.confirm('Use '+code+' for this account and any existing balances? No conversion will be made.')) return;
    setBusy(true);
    try {
      await request({...scope,attempt:null},'currency',{currency:code});
      setData({...data,currency:code}); setMsg('Account currency saved.'); onSaved(code);
    } catch {setMsg('Could not set currency. Reopen Settings to check the account.');}
    finally {setBusy(false);}
  };
  const built=verifiedContract(s.symbol??'');
  const verified=built && Object.entries(built.spec).every(([k,v])=>s[k as keyof Spec]===v);
  return <details className="kit settings-profile">
    <summary>Rules &amp; instrument · {data.currency??'Currency unavailable'}</summary>
    {data.currency==null && <fieldset disabled={busy}>
      <legend>Account currency</legend>
      <label>Account currency code<input value={code} maxLength={3} placeholder="Unavailable"
        onChange={e=>setCode(e.target.value.toUpperCase())}/></label>
      <button type="button" disabled={!/^[A-Z]{3}$/.test(code)} onClick={setAccountCurrency}>Set account currency</button>
    </fieldset>}
    {!attempt && data.override && <p role="status">Active attempt #{data.attempt} uses separate settings.
      Changes here apply to the account. Select the attempt in Risk attempt to edit its override.</p>}
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      <fieldset disabled={busy}>
        <legend>Applies to</legend>
        <select aria-label="Profile scope" value={override?'attempt':'account'} onChange={e=>{
          const local=e.target.value==='attempt';
          setOverride(local); setDraft({...local && data.override || data.base,confirmed:false}); setMsg('');
        }}><option value="account">This account</option>{attempt&&<option value="attempt">Selected attempt only</option>}</select>
        <p>{override?'This replaces the full account profile for this attempt.':data.override?'This attempt has separate settings.':'Attempts inherit these settings unless overridden.'}</p>
        {override && data.override && <button type="button" onClick={()=>save(true)}>Use account settings again</button>}
        <label>Blank firm profile<select value="" onChange={e=>{
          if(e.target.value) { setDraft({...template(e.target.value),spec:s}); setMsg(''); }
        }}><option value="">Choose to clear rule fields</option>{firmNames.map(x=><option key={x}>{x}</option>)}</select></label>
        <p>Use the rules on your own dashboard. All fields are optional. Enter times in the named time zone.</p>
        <div className="kit-grid">
          {field('rules','firm','Firm or plan',r.firm)}
          {pick('rules','kind','Account type / stage',r.kind,accountKinds)}
          {field('rules','startDate','Start date',r.startDate,'date')}
          {pick('rules','drawdown','Drawdown',r.drawdown,['static','eod','intraday'])}
          {ruleAmounts.map(([k,label,step])=>number('rules',k,label,step))}
          {field('rules','zone','Rule time zone (IANA)',r.zone)}
        </div>
        <label>Payout eligibility notes<textarea maxLength={500} value={r.payout??''} onChange={e=>update('rules','payout',e.target.value)}/></label>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Instrument</legend>
        <label>Specification<select value={verified?s.symbol:''} onChange={e=>{
          setDraft({...draft,spec:verifiedContract(e.target.value)?.spec??{},confirmed:false});
        }}><option value="">User-entered</option>{['NQ','MNQ'].map(t=><option key={t}>{t}</option>)}</select></label>
        {verified&&built ? <p><a href={built.source} rel="noreferrer" target="_blank">CME specifications</a> · {built.checked} · {built.version}</p>:
          <p>User-entered. Configure lot sizes yourself. Forex and crypto sizing are unavailable.</p>}
        <div className="kit-grid">
          {field('spec','symbol','Symbol',s.symbol)}{field('spec','exchange','Exchange',s.exchange)}
          {pick('spec','asset','Asset',s.asset,assetKinds)}{field('spec','currency','Currency code',s.currency)}
          {number('spec','tick','Tick size',0.000001)}{number('spec','point','Value per point',0.000001)}
          {number('spec','lot','Units per lot',1)}{field('spec','zone','Exchange time zone',s.zone)}
          {field('spec','open','Session opens',s.open,'time')}{field('spec','close','Session closes',s.close,'time')}
        </div>
      </fieldset>
      <label className="kit-check"><input type="checkbox" checked={draft.confirmed} disabled={busy}
        onChange={e=>setDraft({...draft,confirmed:e.target.checked})}/>I checked these settings for this account and attempt.</label>
      <button type="submit" disabled={busy||!draft.confirmed}>Save profile</button>
      <p role="status">{msg}</p>
    </form>
  </details>;
}
