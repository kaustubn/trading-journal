import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LocalReplay,parseBar,sessionRows,preview,type Plan} from '../src/shared/localReplay';

const header='ts_utc,open,high,low,close,volume,symbol';
const day='2026-01-05';
function line(minute:number,o=100,h=101,l=99,c=100,symbol='NQH6'){
  return [day+'T14:'+String(minute).padStart(2,'0'),o,h,l,c,1,symbol].join(',');
}
const plan:Plan={quantity:2,stop:3,target:6,fee:1,entrySlip:.25,exitSlip:.5,side:'long',note:'decision'};
const make=(...later:string[])=>new LocalReplay([line(0),line(1),...later],60,.25,20,'USD');
function trade(last:string,order=plan){
  const r=make(last);
  r.queue(order);r.step();r.step();
  return r;
}

test('UTC window is half open and parses UTC minute labels without local timezone inference',()=>{
  const s=[header,line(0),line(1),line(2)].join('\r\n');
  assert.deepEqual(sessionRows(s,day,'14:01','14:02'),[line(1)]);
  assert.equal(parseBar(line(1),.25).timestamp,Date.UTC(2026,0,5,14,1));
  assert.throws(()=>sessionRows(s,day,'14:02','14:01'));
  assert.throws(()=>sessionRows(s,'2026-02-01','00:00','24:00'));
  assert.throws(()=>sessionRows('wrong\n'+s,day,'00:00','24:00'));
});
test('invalid OHLC, bad dates, fractional ticks and reordered or duplicate minutes fail closed',()=>{
  for(const row of [line(0,100,99),line(0,100.13),line(0).replace(day,'2026-02-30'),line(2)+',extra'])
    assert.throws(()=>parseBar(row,.25));
  for(const row of [line(0),line(1),line(2).replace('14:02','14:02:12'),line(2,100,101,99,100,'MNQH6')]){
    const r=make(row);r.step();assert.throws(()=>r.step());assert.equal(r.count,2);
  }
});
test('a blank line or another date cannot silently truncate a selected UTC day',()=>{
  for(const interruption of ['',line(2).replace(day,'2026-01-06')]){
    const csv=[header,line(0),interruption,line(1)].join('\n');
    assert.throws(()=>sessionRows(csv,day,'00:00','24:00'),/Interrupted/);
  }
});
test('rewind from end restores the last observed open position without adding a bar',()=>{
  const r=make();r.queue(plan);r.step();const last=r.current;
  r.step();assert.equal(r.current.results[0].reason,'session ended');
  r.rewind();assert.equal(r.count,2);assert.equal(r.current.position,last.position);
  assert.equal(r.current.results.length,0);assert.ok(!r.current.ended);
  r.step();r.reset();r.rewind();assert.equal(r.count,1);assert.equal(r.current.position,undefined);
});
test('a touch is uncertain even if insufficient to award a limit fill',()=>{
  for(const side of ['long','short'] as const){
    const r=trade(side==='long'?line(2,100,106,96):line(2,100,104,94),{...plan,side});
    assert.equal(r.current.results[0].outcome,'unresolved');assert.equal(r.current.results[0].net,null);
  }
});
test('zero volume cannot trigger pending entry, manual exit or protective fills',()=>{
  const zero=line(2,100,108,92).replace(',1,NQ',',0,NQ');
  for(const mode of ['entry','manual','bracket']){
    const r=make(zero);
    if(mode!=='entry')r.queue(plan);
    r.step();
    if(mode==='entry')r.queue(plan);
    if(mode==='manual')r.close();
    const before=r.current;
    assert.throws(()=>r.step());
    assert.equal(r.current,before);assert.equal(r.current.results.length,0);
  }
});
test('rewind restores a single-bar session after the end',()=>{
  const r=new LocalReplay([line(0)],60,.25,20,'USD');
  const start=r.current;r.queue(plan);r.step();assert.equal(r.current.ended,true);
  r.rewind();assert.deepEqual(r.current.bar,start.bar);assert.ok(!r.current.ended&&!r.current.pending);
});
test('future bars including corrupt data cannot affect visible decisions or earlier state',()=>{
  const a=make(line(2,100,130)),b=make('bad');
  for(const run of [a,b]){run.queue(plan);assert.equal(run.current.position,undefined);run.step();}
  assert.deepEqual(a.current,b.current);assert.deepEqual(a.visible,b.visible);
  assert.equal(JSON.stringify(a),JSON.stringify(b));
  assert.throws(()=>b.step());assert.equal(b.visible.length,2);
});
test('decision fills only at the following open and target must trade through on a later bar',()=>{
  const r=new LocalReplay([line(0),line(1,102,115,101,108),line(2,104,108,103,106),line(3,106,108.25,105,107)],60,.25,20,'USD');
  r.queue(plan);assert.throws(()=>r.queue(plan));r.step();
  assert.equal(r.current.position?.entry,102);r.step();assert.equal(r.current.results.length,0);
  r.step();const t=r.current.results[0];
  assert.deepEqual([t.exit,t.gross,t.net],[108,240,228]);
});
test('gross and adverse costs match Size Lab for NQ stop and short target',()=>{
  const r=trade(line(2,100,101,96,98)),s=trade(line(2,100,101,93,98),{...plan,side:'short'});
  assert.equal(preview(r.spec,plan)?.modelled,152);
  assert.deepEqual([r.current.results[0].gross,r.current.results[0].net],[-120,-152]);
  assert.equal(s.current.results[0].net,228);
});
test('both bracket levels in an OHLC bar are unresolved in either direction, including entry',()=>{
  for(const side of ['long','short'] as const){
    const bar=line(2,100,108,92);
    for(const n of [1,2]){
      const r=n===1?new LocalReplay([line(0),bar.replace('14:02','14:01')],60,.25,20,'USD'):make(bar);
      r.queue({...plan,side});for(let k=0;k<n;k++)r.step();
      const t=r.current.results[0];assert.deepEqual([t.outcome,t.exit,t.gross,t.net],['unresolved',null,null,null]);
      assert.equal(r.current.position,undefined);
    }
  }
});
test('known gap open has priority, adverse stop gap and favorable target limit have different prices',()=>{
  assert.equal(trade(line(2,94,109,93)).current.results[0].exit,94);
  assert.equal(trade(line(2,109,110,91)).current.results[0].exit,106);
});
test('missing minutes, delivery rolls and end of session do not fabricate fills',()=>{
  for(const row of [line(4),line(2,100,101,99,100,'NQM6')]){
    const r=trade(row);assert.equal(r.current.results[0].outcome,'unresolved');
    assert.ok(r.current.warning);
    const pending=new LocalReplay([line(0),row],60,.25,20,'USD');pending.queue(plan);pending.step();
    assert.ok(!pending.current.pending&&!pending.current.position);
  }
  const r=make();r.queue(plan);r.step();r.step();
  assert.equal(r.current.results[0].reason,'session ended');assert.equal(r.current.results[0].net,null);
});
test('rewinding past a decision drops the note, invalid position and future result',()=>{
  const r=trade(line(2,100,107));
  assert.equal(r.current.results.length,1);r.rewind();
  assert.equal(r.current.results.length,0);assert.equal(r.current.position?.note,'decision');
  r.rewind();assert.equal(r.count,1);assert.equal(r.current.pending,undefined);
  r.step();assert.equal(r.current.position,undefined);assert.ok(!JSON.stringify(r.current).includes('decision'));
  r.reset();assert.equal(r.visible.length,1);
});
test('manual exit is queued and unknown fees never become zero',()=>{
  const r=make(line(2,101,103,98));r.queue({...plan,fee:undefined});r.step();r.close();
  assert.equal(r.current.results.length,0);r.step();
  assert.deepEqual([r.current.results[0].reason,r.current.results[0].gross,r.current.results[0].net],['manual',40,null]);
  r.reset();r.queue(plan);r.cancel();r.step();assert.equal(r.current.position,undefined);
});
test('user specified synthetic symbol and five-minute bars use their own currency and point value',()=>{
  const lines=[0,5,10].map(n=>line(n,100,n===10?107:101,99,100,'EXAMPLE'));
  const r=new LocalReplay(lines,300,.05,5,'INR');
  r.queue({...plan,fee:0,entrySlip:0,exitSlip:0});r.step();r.step();assert.equal(r.current.results[0].net,60);
  assert.equal(r.spec.currency,'INR');assert.throws(()=>new LocalReplay([line(0)],60,.25,2,'USD'));
  assert.throws(()=>new LocalReplay([line(0)],60,.25,20,'INR'));
});
test('invalid costs, invalid distances and oversized orders cannot be queued',()=>{
  for (const change of [{quantity:-1},{quantity:1.2},{stop:.1},{target:0},{fee:-1},{entrySlip:.1,fee:undefined},{quantity:Infinity}]){
    const r=make();assert.throws(()=>r.queue({...plan,...change}));assert.equal(r.current.pending,undefined);
  }
});
