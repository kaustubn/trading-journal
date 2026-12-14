import { useEffect, useRef, useState } from 'react';
import { dispose, init } from 'klinecharts';
import { BarsResp, mergeSettings, periodOf, Settings, toK } from '../chart/config';
import { chartStyles } from '../chart/theme';
import { TZ } from '../chart/time';

type Session = {contract:number; ticker:string; day:string};
function useRead<T>(path:string, token:string) {
  const [result,setResult]=useState<{path:string; token:string; value?:T; failed?:boolean}>();
  useEffect(()=>{
    if(!path) return;
    const abort=new AbortController();
    fetch(path,{headers:{Authorization:'Bearer '+token}, cache:'no-store',signal:abort.signal})
      .then(async r=>{if(!r.ok) throw Error(); return await r.json() as T})
      .then(value=>{if(!abort.signal.aborted)setResult({path,token,value})})
      .catch(()=>{if(!abort.signal.aborted)setResult({path,token,failed:true})});
    return ()=>abort.abort();
  },[path,token]);
  return result?.path===path && result.token===token ? result : undefined;
}

function Candles({settings,bars,ticker}:{settings:Settings;bars:BarsResp['bars'];ticker:string}) {
  const box=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const element=box.current;
    if(!element)return;
    const chart=init(element,{timezone:TZ[settings.clock],locale:'en-US',styles:settings.theme});
    if(!chart)return;
    chart.setStyles(chartStyles(settings.theme,settings.chart));
    chart.setSymbol({ticker,pricePrecision:2,volumePrecision:0});
    chart.setPeriod(periodOf(1));
    chart.setDataLoader({getBars:({type,callback})=>callback(type==='init'?bars.map(toK):[],false)});
    const observer=new ResizeObserver(()=>chart.resize()); observer.observe(element);
    return ()=>{observer.disconnect();dispose(element)};
  },[settings,bars,ticker]);
  return <div ref={box} aria-label="Historical candlestick chart" style={{height:'min(65vh, 740px)',minHeight:260,width:'100%'}}/>;
}

export default function HistoricalViewer({token}:{token:string}) {
  const prefix='/api/historical/';
  const catalog=useRead<Session[]>(prefix+'sessions',token);
  const styles=useRead<{settings:unknown}>('/api/chart/settings',token);
  const [contract,setContract]=useState('');
  const [day,setDay]=useState('');
  const [minute,setMinute]=useState(0);
  const choices=catalog?.value || [];
  const contracts=Array.from(new Map(choices.map(row=>[String(row.contract),row.ticker])));
  const sessions=choices.filter(x=>String(x.contract)===contract);
  const session=sessions.find(x=>x.day===day);
  const query='?contract='+encodeURIComponent(contract)+'&day='+encodeURIComponent(day);
  const minutes=useRead<number[]>(session?prefix+'minutes'+query:'',token);
  const observed=minutes?.value || [];
  const at=observed.includes(minute)?minute:observed[0];
  const series=useRead<BarsResp>(session && at ? prefix+'series'+query+'&at='+(at+60000):'',token);
  const [settings,setSettings]=useState<Settings>();
  useEffect(()=>{if(styles?.value)setSettings(mergeSettings(styles.value.settings))},[styles]);
  const clock=new Intl.DateTimeFormat('en-CA',{hour:'2-digit',minute:'2-digit',timeZone:'America/New_York',hourCycle:'h23'});
  return <section aria-label="Historical chart">
    <h2>Historical chart</h2><p>Observed NQ one-minute candles. Read-only. Times are Eastern and mark the candle close.</p>
    <label>Delivery <select value={contract} onChange={e=>{setContract(e.target.value);setDay('');setMinute(0)}}>
      <option value="">Select delivery</option>{contracts.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>{' '}
    <label>Session <select value={day} disabled={!contract} onChange={e=>{setDay(e.target.value);setMinute(0)}}>
      <option value="">Select date</option>{sessions.map(s=><option key={s.day}>{s.day}</option>)}</select></label>{' '}
    <label>Observed close <select value={at || ''} disabled={!observed.length} onChange={e=>setMinute(Number(e.target.value))}>
      {observed.map(t=><option key={t} value={t}>{new Date(t+60000).toLocaleDateString('en-CA',{timeZone:'America/New_York'})} {clock.format(t+60000)} ET</option>)}</select></label>
    {(catalog?.failed || styles?.failed || minutes?.failed || series?.failed) && <p role="alert">Historical chart unavailable. Return to Market Chart or try again later.</p>}
    {settings && series?.value && session && <Candles settings={settings} bars={series.value.bars} ticker={session.ticker}/>}
  </section>;
}
