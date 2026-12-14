import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertScope } from '../src/services/alertScope';
import { calculateTrade } from '../src/shared/financialEngine';

test('new deliveries require owner, pinned destination and a valid UTC boundary',()=>{
  const env={ALERT_OWNER_ID:'1',ALERT_PUSH_DEVICE_ID:'3',ALERT_NOT_BEFORE:'2026-12-14T00:00:00Z'};
  assert.equal(alertScope(env)?.device,3);
  for(const invalid of [{ALERT_OWNER_ID:''},{ALERT_NOT_BEFORE:'2026-02-30T00:00:00Z'},
      {ALERT_PUSH_DEVICE_ID:'',ALERT_TELEGRAM_CHAT_ID:'-10'}]) assert.equal(alertScope({...env,...invalid}),null);
});

test('one MNQ point is USD 2, fees once, zero distinct from missing',()=>{
  const input={symbol:'MNQH2027',entry:21000,quantity:1,side:'long' as const,exits:[{price:21001,quantity:1}]};
  for (const [commissionCents,exchangeFeeCents,expected] of [[0,0,200],[75,25,100],[175,25,0],[75,undefined,null]] as const) {
    const result=calculateTrade({...input,commissionCents,exchangeFeeCents});
    assert.ok(result.ok); assert.equal(result.currency,'USD');assert.equal(result.grossCents,200);assert.equal(result.netCents,expected);
  }
});

test('same net R in details and reporting, reject missing, mismatched or unpriced risk',()=>{
  const {journalR}=require('../src/shared/financialEngine');
  const row={symbol:'MNQH2027',delivery_contract:'MNQH2027',currency:'USD',entry_price:21000,stop_loss:20999,quantity:1,side:'long'};
  assert.equal(journalR(row,1),0.5);
  assert.equal(journalR(row,0),0);
  assert.equal(journalR(row,null),null);
  for(const missing of [{currency:'CAD'},{stop_loss:21001},{stop_loss:20999.1},{delivery_contract:null},{side:null}])
    assert.equal(journalR({...row,...missing},1),null);
});

const terms={prop_preset:'lucid-25k',currency:'USD',prop_starting_balance:25000,prop_max_drawdown:1000,
  prop_profit_target:1250,prop_dd_type:'eod',prop_lock_trigger:26100,prop_lock_floor:25100,prop_consistency_pct:50,
  prop_daily_loss_limit:400,attempt_id:3,timezone:'America/New_York',day_boundary_hour:18};
function monitor(daily:(number|null)[],overrides={},active=true) {
  const {lucidMonitor}=require('../src/services/configuredRisk');
  const points=daily.map((net,i)=>({currency:'USD',price_basis:'execution',settlement_currency:'USD',delivery_contract:'MNQH2027',
    instant:'2026-12-0'+(i+1)+'T15:00:00Z',assigned:true,net_cents:net}));
  return lucidMonitor({...terms,...overrides},points,new Date(points[points.length-1].instant),active);
}
test('Lucid EOD peak locks only on closed days, exact DLL and floor warning edges',()=>{
  assert.equal(monitor([110000]).floor,24000);
  assert.equal(monitor([110000,0]).floor,25100);
  assert.equal(monitor([125000,-75000]).floor,25100);
  assert.equal(monitor([-30000]).warnings.length,0);
  assert.ok(monitor([-30001]).warnings.some((w:any)=>w.kind==='daily'));
  assert.equal(monitor([-40000]).dailyRoom,0);
  assert.ok(monitor([-75001]).warnings.some((w:any)=>w.kind==='floor'));
  assert.equal(monitor([-100000]).buffer,0);
});
test('Lucid target and consistency use largest net session, no eligibility claim',()=>{
  assert.equal(monitor([62500,62500]).requiredTotal,1250);
  assert.equal(monitor([62501,62499]).requiredTotal,1250.02);
  assert.equal(monitor([62500,62500],{prop_consistency_pct:40}).requiredTotal,1562.5);
  assert.equal(monitor([62500,62500]).remaining,0);
  assert.equal(monitor([62501,62499]).remaining,0.02);
});
test('Lucid withholds absent daily amount, unallocated costs, wrong currency or unbound attempt',()=>{
  assert.equal(monitor([-35000],{prop_daily_loss_limit:null}).dailyRoom,null);
  assert.equal(monitor([null]).buffer,null);
  assert.equal(monitor([100],{},false).requiredTotal,null);
  assert.equal(monitor([100],{currency:'CAD'}).buffer,null);
  assert.equal(monitor([100],{prop_preset:'other'}),null);
});
