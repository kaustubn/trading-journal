import {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {LocalReplay, preview, sessionRows, type Bar, type Plan, type Result} from '../../../src/shared/localReplay';
import {verifiedContract} from '../../../src/shared/riskProfile';
import {ArrowLeft, ArrowRight, Play, Pause, RotateCcw, LockKeyhole, FileChartColumn, ChevronRight} from 'lucide-react';

declare const LOCAL_REPLAY_ENABLED:boolean;
const clock=(n:number)=>new Date(n).toISOString().slice(11,19);
const price=(v:number)=>v.toLocaleString('en-US',{maximumFractionDigits:6});
const date=(n:number)=>new Date(n).toISOString().slice(0,10);
const optional=(s:string)=>s.trim()===''?undefined:Number(s);
const dollars=(v:number|null,ccy:string)=>v==null?'Unavailable':ccy+' '+v.toFixed(2);
const presets=verifiedContract('NQ')!;
const empty={quantity:'',stop:'',target:'',fee:'',entrySlip:'',exitSlip:''};
const fields={quantity:'Quantity',stop:'Stop distance',target:'Limit distance',fee:'Round-trip fee / unit',entrySlip:'Entry slippage',exitSlip:'Stop / exit slippage'};
const moneyTotal=(values:(number|null)[])=>{
  let cents=0;
  for(const n of values){
    if(n===null)return null;
    cents+=Math.round(n*100);
    if(!Number.isSafeInteger(cents))return null;
  }
  return cents/100;
};

function Candles({data}:{data:Bar[]}){
  const ref=useRef<HTMLDivElement>(null);
  const [width,setWidth]=useState(680);
  useEffect(()=>{
    const obs=new ResizeObserver(([entry])=>setWidth(Math.max(240,entry.contentRect.width)));
    obs.observe(ref.current!);return ()=>obs.disconnect();
  },[]);
  const count=Math.floor((width-90)/10);
  const bars=data.slice(-count);
  const top=Math.max(...bars.map(x=>x.high)),bottom=Math.min(...bars.map(x=>x.low));
  const y=(n:number)=>top===bottom?142:25+235*(top-n)/(top-bottom);
  const last=bars[bars.length-1];
  return <div ref={ref} className="plot">
    <svg width="100%" height="310" role="img" aria-label="Observed bars through the displayed UTC minute">
      {[0,1,2,3,4].map(i=><g key={i}><line x1="0" x2={width-82} y1={25+58.75*i} y2={25+58.75*i} stroke="#26384a"/>
        <text x={width-76} y={29+58.75*i}>{price(top-(top-bottom)*i/4)}</text></g>)}
      {bars.map((b,i)=>{
        const x=8+i*10, up=b.close>=b.open, color=up?'#48d6b3':'#ff907e';
        return <g key={b.timestamp}>
          <line x1={x} x2={x} y1={y(b.low)} y2={y(b.high)} stroke={color}/>
          <rect x={x-3} y={y(Math.max(b.open,b.close))} width={6} height={Math.max(1,Math.abs(y(b.open)-y(b.close)))} fill={color}/>
          {i%9===0 && <text x={x-5} y="288">{clock(b.timestamp)}</text>}
          <title>{clock(b.timestamp)+' UTC · '+b.symbol+' · O '+b.open+' H '+b.high+' L '+b.low+' C '+b.close}</title>
        </g>;
      })}
      <line x1="0" x2={width-82} y1={y(last.close)} y2={y(last.close)} stroke="#79b3ff" strokeDasharray="3 5"/>
    </svg>
  </div>;
}

function Review({rows,currency}:{rows:readonly Result[];currency:string}){
  const known=rows.filter(t=>t.outcome==='simulated');
  const unresolved=rows.length-known.length;
  return <section>
    <div className="row"><h2>Session review</h2><span className="tag">Simulated</span></div>
    <div className="metrics">
      <div>Resolved<strong>{known.length}</strong></div>
      <div>Unresolved<strong>{unresolved}</strong></div>
      <div>Session gross<strong>{dollars(!unresolved && known.length?moneyTotal(known.map(t=>t.gross)):null,currency)}</strong></div>
      <div>Session net<strong>{dollars(!unresolved && known.length?moneyTotal(known.map(t=>t.net)):null,currency)}</strong></div>
    </div>
    {unresolved>0&&<p className="warning">Session totals unavailable. At least one outcome is unresolved.</p>}
    {!rows.length&&<p>Completed simulations will appear here. Review your decisions before starting another session.</p>}
    {rows.slice().reverse().map(t=><article key={t.time}>
      <b>{t.symbol} · {t.side} × {t.quantity}</b>
      <span>{clock(t.time)} → {clock(t.end)} UTC · {price(t.entry)} → {t.exit===null?'unresolved':price(t.exit)}</span>
      <span>{t.reason} · {t.outcome==='unresolved'?'unresolved':'Gross '+dollars(t.gross,currency)+' · Net '+dollars(t.net,currency)}</span>
      {t.note && <p>{t.note}</p>}
    </article>)}
  </section>;
}

function Practice({run,leave,seconds}:{run:LocalReplay;leave:()=>void;seconds:number}){
  const [form,setForm]=useState(empty);
  const [note,setNote]=useState(''),[review,setReview]=useState('');
  const [playing,play]=useState(false),[speed,setSpeed]=useState(1);
  const [,render]=useState(0);
  const [message,setMessage]=useState('');
  const refresh=()=>render(v=>v+1);
  const step=()=>{
    try{
      run.step();refresh();
      if(run.current.warning||run.current.ended)play(false);
    }catch{play(false);setMessage('Bar refused. Check order, interval, symbol, positive volume and tick grid. No step was applied.');}
  };
  useEffect(()=>{
    if(!playing)return;
    const id=window.setInterval(step,1000/speed);
    const pause=()=>play(false);
    document.addEventListener('visibilitychange',pause);
    return ()=>{window.clearInterval(id);document.removeEventListener('visibilitychange',pause)};
  },[run,playing,speed]);
  const back=(reset:boolean)=>{
    play(false);setForm(empty);setNote('');setReview('');setMessage('');
    if(reset)run.reset();else run.rewind();
    refresh();
  };
  const plan:Plan={quantity:Number(form.quantity),stop:Number(form.stop),target:Number(form.target),
    fee:optional(form.fee),entrySlip:optional(form.entrySlip),exitSlip:optional(form.exitSlip),note,side:'long'};
  const f=run.current,b=f.bar,ccy=run.spec.currency!,p=f.position;
  const model=preview(run.spec,plan);
  const queue=(side:Plan['side'])=>{
    play(false);run.queue({...plan,side});setNote('');refresh();
  };
  const blocked=playing||!!message||!!f.ended;
  return <>
    <div className="row head"><div><h1>{b.symbol} <small>{seconds}s</small></h1><p>{date(b.timestamp)} · {clock(b.timestamp)} UTC bar start · {run.count} revealed</p></div>
      <button onClick={()=>{play(false);if(window.confirm('Clear this session and all simulated records?'))leave()}}>Change session</button></div>
    <div className="layout"><div className="stack">
      <section><div className="ohlc">{(['open','high','low','close','volume'] as const).map(k=><span key={k}>{k} <b>{price(b[k])}</b></span>)}</div>
        <Candles data={run.visible}/>
        <div className="controls">
          <button aria-label="Reset" title="Reset session" onClick={()=>back(true)}><RotateCcw size={17}/></button>
          <button onClick={()=>back(false)} disabled={run.count===1 && !f.ended}><ArrowLeft size={16}/> Rewind</button>
          <button className="primary" disabled={!!f.ended||!!message} onClick={()=>play(!playing)}>{playing?<Pause size={16}/>:<Play size={16}/>}{playing?'Pause':'Play'}</button>
          <button disabled={blocked} onClick={step}>Step <ArrowRight size={16}/></button>
          <select aria-label="Bars per second" value={speed} onChange={e=>setSpeed(+e.target.value)}>
            {[0.5,1,2,4,8,16,32].map(n=><option key={n} value={n}>{n} bars/s</option>)}</select>
        </div>
        <div role="status" className="warning">{message||f.warning}</div>
        <p>Observed OHLCV · bars spaced by observation. Rewind removes later decisions, drafts and all session notes. Reset clears this session.</p>
      </section>
      <Review rows={f.results} currency={ccy}/>
      <section><label>Session notes<textarea rows={3} value={review} maxLength={4000} onChange={e=>setReview(e.target.value)} placeholder="What did you follow? What would you change?"/></label>
      <p>Rewind clears session notes to avoid revealing later observations. Reset, session change and close erase all practice records.</p></section>
    </div>
    <section className="ticket">
      <div className="row"><h2>Size Lab</h2><span className="tag">Practice only</span></div>
      <p>{run.spec.symbol} · {ccy} {run.spec.point} per point · tick {run.spec.tick}</p>
      {p?<><h3>{p.side} × {p.quantity} at {price(p.entry)}</h3>
        <p>Stop {price(p.stopPrice)} · Target {price(p.targetPrice)}</p>
        <button disabled={blocked} onClick={()=>{if(f.closing)run.cancel();else run.close();refresh()}}>{f.closing?'Cancel exit':'Exit next open'}</button></>:
        f.pending?<><h3>{f.pending.side} × {f.pending.quantity} pending</h3><p>Entry at the next observed open.</p>
          <button disabled={blocked} onClick={()=>{run.cancel();refresh()}}>Cancel entry</button></>:
        <><div className="pair">{Object.entries(fields).map(([k,label])=><label key={k}>{label}
          <input type="number" min="0" step={k==='quantity'?'1':'any'} value={form[k as keyof typeof form]} onChange={e=>setForm({...form,[k]:e.target.value})} placeholder="Unknown"/></label>)}</div>
        <p>Distances and slippage in points. Enter costs explicitly, including known zeros.</p>
        <div className="metrics">
          <div>Planned loss<strong>{dollars(model?.planned??null,ccy)}</strong></div>
          <div>Modelled loss<strong>{dollars(model?.modelled??null,ccy)}</strong></div>
        </div>
        <label>Trade note<textarea rows={2} maxLength={500} value={note} onChange={e=>setNote(e.target.value)}/></label>
        <div className="pair"><button className="long" disabled={blocked||!model} onClick={()=>queue('long')}>Sim long</button>
          <button className="short" disabled={blocked||!model} onClick={()=>queue('short')}>Sim short</button></div></>}
      <details><summary>How fills work</summary>
        <p>Decide after each completed bar. Entry uses the next open. This model assumes full fills without order book or partial fill evidence. Stops apply immediately at the stop or a worse gap open. Limit fills need one tick through from the bar after entry, at the limit price. Opening prints take priority.</p>
        <p>Both levels touched without known order means unresolved, even on entry or a limit touch. A touch cannot prove a fill or rule one out. Missing time, rolls and open positions at the end also stay unresolved. Gross uses observed reference prices. Net deducts supplied costs. Limit exits have no exit slippage. No real orders.</p>
      </details>
    </section></div>
  </>;
}

function App(){
  const [run,setRun]=useState<LocalReplay>();
  const [file,setFile]=useState<File>();
  const [day,setDay]=useState(''),[from,start]=useState('00:00'),[end,until]=useState('24:00');
  const [seconds,period]=useState('60'),[custom,choose]=useState(false);
  const [tick,setTick]=useState(''),[point,setPoint]=useState(''),[currency,setCurrency]=useState('');
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const load=async()=>{
    if(!file||busy)return;
    setBusy(true);setError('');
    try{
      if(file.size>200*1024*1024)throw Error('Choose a CSV smaller than 200 MiB.');
      const lines=sessionRows(await file.text(),day,from,end);
      const s=presets.spec;
      const next=new LocalReplay(lines,+seconds,custom?+tick:s.tick!,custom?+point:s.point!,custom?currency:s.currency!);
      if(!custom && next.spec.symbol!==s.symbol)throw Error('Select a matching specification for this instrument.');
      setRun(next);setFile(undefined);
    }catch(e){setError(e instanceof Error?e.message:'Could not read this session.');}
    finally{setBusy(false);}
  };
  return <main>
    <header><b><FileChartColumn size={21}/>Journal <span>/</span> Local replay</b><span><LockKeyhole size={13}/>Offline</span></header>
    {run?<Practice run={run} seconds={+seconds} leave={()=>setRun(undefined)}/>:
      <div className="welcome">
        <div><span className="tag">Private practice</span><h1>Replay a session</h1>
        <p>Open your local bars and practise decisions one completed bar at a time. Nothing is uploaded or added to your trading journal.</p></div>
        <section><fieldset disabled={busy}>
          <label>Local OHLCV file<input type="file" accept=".csv" onChange={e=>{setFile(e.target.files?.[0]);setError('')}}/></label>
          <div className="pair"><label>UTC date<input type="date" value={day} onChange={e=>setDay(e.target.value)}/></label>
          <label>Bar length in seconds<input type="number" value={seconds} min="1" onChange={e=>period(e.target.value)}/></label>
          <label>From UTC<input type="time" value={from} onChange={e=>start(e.target.value)}/></label>
          <label>Until UTC, exclusive<input placeholder="24:00" value={end} onChange={e=>until(e.target.value)}/></label></div>
          <label>Specification<select value={custom?'custom':'nq'} onChange={e=>choose(e.target.value==='custom')}>
            <option value="nq">NQ · CME · USD</option><option value="custom">User supplied · linear contract</option></select></label>
          {custom?<div className="pair"><label>Tick size<input type="number" value={tick} onChange={e=>setTick(e.target.value)}/></label>
            <label>Value per point<input type="number" value={point} onChange={e=>setPoint(e.target.value)}/></label>
            <label>Currency<input value={currency} maxLength={3} onChange={e=>setCurrency(e.target.value.toUpperCase())}/></label></div>:
            <p>CME · {presets.version} · checked {presets.checked} · {presets.source}</p>}
          <button className="primary full" disabled={busy||!file||!day} onClick={load}>{busy?'Reading locally…':'Open session'} <ChevronRight size={16}/></button>
          <div className="warning" role="alert">{error}</div>
        </fieldset></section>
        <details><summary>CSV and session requirements</summary>
          <p>Use ordered rows with one instrument, positive volume, one bar per interval and UTC start timestamps. Header <code>ts_utc,open,high,low,close,volume,symbol</code>. Example timestamp <code>2026-01-06T15:00</code>. One UTC day per practice window.</p>
          <p>Use a fixed contract or roll based on prior observations. A file selected by same-day volume can reveal future information. This tool cannot verify an external file’s selection policy.</p>
        </details>
      </div>}
  </main>;
}
if(typeof LOCAL_REPLAY_ENABLED!=='undefined' && LOCAL_REPLAY_ENABLED && location.protocol==='file:'){
  createRoot(document.getElementById('root')!).render(<App/>);
}
