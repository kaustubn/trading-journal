import test from 'node:test';
import assert from 'node:assert/strict';
import { passPlan } from '../src/shared/passPlan';

const input = {quantity: 2, stop: 3, target: 6, costs: {commission: 1, slipEntry: 0.25, slipExit: 0.5}};
test('NQ two contracts: 12 stop ticks, $120 planned, $32 stop costs', () => {
  assert.deepEqual(passPlan({...input, contract:'NQ'}), {
    stopTicks:12, targetTicks:24, planned:120, risk:152, reward:228, ratio:228/152, commission:2, slippage:30});
});
test('MNQ two contracts: $12 planned, $5 stop costs', () => {
  assert.deepEqual(passPlan({...input, contract:'MNQ'}), {
    stopTicks:12, targetTicks:24, planned:12, risk:17, reward:21, ratio:21/17, commission:2, slippage:3});
});
test('rejects fractional contracts, off-tick distances, unknown and negative costs', () => {
  for (const bad of [{quantity:1.5}, {stop:0.1}, {target:NaN}, {costs:{commission:-1}}, {costs:{commission:NaN}}]) {
    assert.equal(passPlan({...input, contract:'NQ', ...bad}),null);
  }
});
