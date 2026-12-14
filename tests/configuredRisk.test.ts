import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configuredRisk } from '../src/services/configuredRisk';
const settings = {timezone:'UTC',day_boundary_hour:0, prop_starting_balance:1000,prop_max_drawdown:100,
  prop_daily_loss_limit:1, prop_dd_type:'static' as const,prop_lock_at_start:false,prop_lock_trigger:null,prop_lock_floor:null};
const today = new Date('2026-12-03T22:00:00Z');
function close(cents:number|null, instant='2026-12-03T15:00:00.000Z') {
  return {instant, assigned:true, account_id:1,currency:'USD',trade_date:instant.slice(0,10),
    settlement_currency:'USD',delivery_contract:'NQZ2026',price_basis:'execution',gross_cents:null,net_cents:cents,broker:null};
}
test('configured cash warnings preserve equality, zero, unknown and session boundaries', () => {
  assert.equal(configuredRisk(settings,[close(-100)],today).dailyHeadroom,0);
  assert.equal(configuredRisk(settings,[close(0)],today).dailyHeadroom,1);
  assert.equal(configuredRisk(settings,[close(null)],today).drawdownHeadroom,null);
  assert.equal(configuredRisk(settings,[{...close(0),assigned:false}],today).dailyHeadroom,null);
  assert.equal(configuredRisk({...settings,timezone:null},[close(0)],today).day,null);
});
test('configured EOD headroom uses completed session closes and honors the configured lock', () => {
  const rules={...settings,prop_dd_type:'eod' as const,prop_lock_trigger:1200,prop_lock_floor:1100};
  const prior=close(30000,'2026-12-02T20:00:00.000Z');
  assert.equal(configuredRisk(rules,[prior,close(-22000)],today).drawdownHeadroom,-20);
  assert.equal(configuredRisk(rules,[close(30000),close(-22000,'2026-12-03T19:00:00.000Z')],today).drawdownHeadroom,180);
});
