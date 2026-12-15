import {test} from 'node:test';
import assert from 'node:assert/strict';
import { accountKinds, activeProfile, coachStats, firmNames, legacyDraft, sessionAt, sizeEstimate, template,
  validProfile, validReview, verifiedContract, type Profile, type Spec } from '../src/shared/riskProfile';
import {configuredRisk} from '../src/services/configuredRisk';

const nq=verifiedContract('NQ')!.spec, mnq=verifiedContract('MNQ')!.spec;
const stock:Spec={asset:'stock',symbol:'EXAMPLE',exchange:'NSE',currency:'INR',point:1,tick:.05,
  zone:'Asia/Kolkata',open:'09:15',close:'15:30'};
const options:Spec={...stock,asset:'option',lot:50};
const plan={quantity:2,stop:3,target:6,fee:1,entrySlip:0.25,exitSlip:0.5};
const today=new Date('2026-12-03T23:00:00Z');
const rows=[8000,-5000,-1000].map((net_cents,i)=>({
  instant:'2026-12-0'+(i===2?'3':'2')+'T1'+(5+i)+':00:00.000Z',assigned:true,account_id:1,currency:'USD',
  trade_date:'',settlement_currency:'USD',delivery_contract:'NQZ2026',price_basis:'execution',
  gross_cents:null,net_cents,broker:null
}));
for (const [kind,room] of [['static',120],['intraday',40],['eod',90]] as const) {
  test(kind+' drawdown uses recorded net closes and completed days only',()=>{
    const settings={prop_dd_type:kind,prop_max_drawdown:100,prop_starting_balance:1000,
      prop_lock_at_start:false,prop_lock_trigger:null,prop_lock_floor:null,
      timezone:'UTC',day_boundary_hour:0,prop_daily_loss_limit:50};
    const risk=configuredRisk(settings,rows,today);
    assert.equal(risk.drawdownHeadroom,room);
    assert.equal(risk.dailyHeadroom,40);
    assert.equal(risk.net,20);
    assert.equal(configuredRisk({...settings,profileStart:null},rows,today).net,null);
    assert.equal(configuredRisk({...settings,profileStart:'2026-12-03'},rows,today).net,-10);
    assert.equal(configuredRisk({...settings,floorCap:920},rows,today).drawdownHeadroom,kind==='static'?120:100);
    assert.equal(configuredRisk(settings,[{...rows[0],net_cents:null}],today).net,null);
  });
}
test('Firm names open empty and require confirmation before use',()=>{
  for(const name of firmNames) {
    const draft=template(name);
    assert.deepEqual(draft.rules,{firm:name});
    assert.equal(activeProfile(draft,null),null);
    assert.equal(validProfile({...draft,confirmed:true}),true);
  }
  for(const kind of accountKinds)assert.ok(validProfile({rules:{kind},spec:{},confirmed:true}));
});
test('Sourced template requires a source URL, date and version, then confirmation',()=>{
  const source={url:'https://example.invalid/rules',checked:'2026-01-01',version:'fixture',rules:{distance:10}};
  for(const change of [{url:''},{url:'file:///fake'},{version:''},{checked:'2026-02-30'}])
    assert.deepEqual(template('Synthetic',{...source,...change}).rules,{firm:'Synthetic'});
  const sourced=template('Synthetic',source);
  assert.equal(sourced.rules.distance,10);
  assert.equal(activeProfile(sourced,null),null);
});
test('Account overrides and attempt resets do not infer missing values',()=>{
  const account:Profile={rules:{kind:'evaluation',distance:100},spec:nq,confirmed:true};
  const other:Profile={rules:{kind:'funded',distance:200},spec:stock,confirmed:true};
  assert.equal(activeProfile(account,other)?.rules.distance,200);
  assert.equal(activeProfile(account,null)?.rules.distance,100);
  assert.equal(activeProfile(account,{...other,confirmed:false}),null);
  assert.equal(activeProfile(account,null)?.rules.dailyLoss,undefined);
  assert.equal(activeProfile(account,null)?.rules.startDate,undefined);
  assert.ok(!validProfile({...account,account_id:1}));
  assert.ok(!validProfile({...account,rules:{startDate:'2026-02-29'}}));
  assert.ok(!validProfile({...account,spec:{zone:'bad/zone'}}));
  assert.ok(!validReview({day:'2026-01-02',setup:'Plan',checks:['synthetic'],note:''}));
});
test('Migration keeps explicit legacy settings and verified instrument values without activating them',()=>{
  const old={prop_preset:'lucid-25k',prop_starting_balance:'25000.00',prop_daily_loss_limit:'34.56',
    prop_max_drawdown:'1000.00',prop_dd_type:'eod',start_date:'2026-01-02',max_contracts:3};
  const copy={...old};
  const draft=legacyDraft(old);
  assert.deepEqual(old,copy);
  assert.deepEqual(draft.rules,{firm:'lucid-25k',balance:25000,distance:1000,dailyLoss:34.56,
    drawdown:'eod',startDate:'2026-01-02',maxContracts:3});
  assert.equal(draft.confirmed,false);
  assert.deepEqual([nq.point,nq.tick,mnq.point,mnq.tick],[20,0.25,2,0.25]);
});
test('EOD lock cannot lower an already trailed floor',()=>{
  const profile={confirmed:true,spec:{},rules:{balance:1000,drawdown:'eod',lock:1000,distance:100,lockTrigger:1200}};
  assert.equal(validProfile(profile),false);
  assert.ok(validProfile({...profile,rules:{...profile.rules,lockTrigger:1100}}));
  assert.ok(validProfile({...profile,rules:{...profile.rules,lockTrigger:1100.11,lock:1000.1,distance:100.01}}));
});
test('Conflicting reviewed contract identity cannot silently rescale a position',()=>{
  for(const bad of [{...mnq,symbol:'NQ'},{...nq,tick:1},{...nq,currency:'INR'}]) {
    assert.equal(validProfile({rules:{},spec:bad,confirmed:true}),false);
    assert.equal(sizeEstimate(bad,bad.currency,plan),null);
  }
  assert.equal(legacyDraft({prop_lock_at_start:true,prop_starting_balance:1000}).rules.lock,1000);
  assert.equal(legacyDraft({prop_lock_trigger:1110,prop_lock_floor:1000}).rules.lockTrigger,1110);
});
test('Size Lab hand vectors for NQ and MNQ retain limit target assumptions',()=>{
  const full=sizeEstimate(nq,'USD',plan),micro=sizeEstimate(mnq,'USD',plan);
  assert.deepEqual(full,{ticks:12,tickValue:5,planned:120,modelled:152,reward:228,ratio:1.5});
  assert.deepEqual(micro,{ticks:12,tickValue:0.5,planned:12,modelled:17,reward:21,ratio:21/17});
});
test('INR stock and simple option premium use the owner lot size',()=>{
  assert.equal(sizeEstimate(stock,'INR',{quantity:10,stop:1.25})?.planned,12.5);
  assert.equal(sizeEstimate(options,'INR',{quantity:3,stop:2.5})?.planned,375);
  assert.equal(sizeEstimate({...options,lot:undefined},'INR',plan),null);
});
test('Missing cost, currency mismatch, off-tick and unsupported products are unavailable',()=>{
  assert.equal(sizeEstimate(nq,'INR',plan),null);
  for(const name of ['fee','entrySlip','exitSlip'])assert.equal(sizeEstimate(nq,'USD',{...plan,[name]:undefined})?.modelled,null);
  for(const asset of ['forex','crypto'] as const)assert.equal(sizeEstimate({...stock,asset},'INR',plan),null);
  for(const change of [{stop:0.33},{stop:0},{quantity:0.5},{quantity:Infinity}])assert.equal(sizeEstimate(nq,'USD',{...plan,...change}),null);
});
test('Coach counts only matching symbols using exchange-local CME and NSE clocks',()=>{
  const trades=[{symbol:'NQZ2026',instant:'2026-12-02T23:30:00Z',quantity:4},
    {symbol:'NQ',instant:'2026-12-02T22:30:00Z',quantity:1},
    {symbol:'EXAMPLE',instant:'2026-12-02T04:00:00Z',quantity:1},
    {symbol:'EXAMPLE',instant:null,quantity:1}];
  assert.deepEqual(coachStats(nq,trades,2),{total:2,inside:1,outside:1,unknown:0,over:1});
  assert.deepEqual(coachStats(stock,trades),{total:2,inside:1,outside:0,unknown:1,over:null});
  assert.equal(sessionAt(nq,trades[0].instant!)?.day,'2026-12-03');
  assert.equal(sessionAt(stock,'2026-12-02T10:00:00Z')?.inside,false);
  assert.equal(sessionAt(nq,'2026-12-05T15:00:00Z')?.inside,false);
  assert.equal(sessionAt(nq,'2026-06-02T22:30:00Z')?.inside,true);
});
