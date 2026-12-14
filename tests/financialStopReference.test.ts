import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateTrade, convertCents, instrumentSpec } from '../src/shared/financialEngine';

test('F11 planned and modeled all-in stop risks stay distinct', () => {
  const trade = {symbol:'NQZ2026', side:'long' as const, quantity:1, entry:20000,
    exits:[{price:19990,quantity:1}], commissionCents:350, exchangeFeeCents:0,
    priceBasis:'reference' as const, slippageTicks:4};
  const result = calculateTrade(trade);
  assert.equal(result.ok,true);
  assert.equal(result.grossCents,-20000);
  assert.equal(result.slippageCents,2000);
  assert.equal(result.netCents,-22350);
  for (const missingCost of [{slippageTicks: undefined}, {commissionCents: undefined}]) {
    const incomplete = calculateTrade({...trade, ...missingCost});
    assert.equal(incomplete.ok, true);
    assert.equal(incomplete.netCents, null);
  }
  const modeled = calculateTrade({...trade, symbol: 'NQ1!'});
  assert.equal(modeled.ok, true);
  assert.equal(modeled.priceBasis, 'reference');
  assert.equal(modeled.contract, null);
  const execution = {...trade, priceBasis: 'execution' as const, slippageTicks: undefined};
  const unresolved = calculateTrade({...execution, symbol: 'NQ1!'});
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.reason, /delivery contract/);
  const resolved = calculateTrade(execution);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.contract, 'NQZ2026');
  assert.equal(resolved.priceBasis, 'execution');
  assert.equal(resolved.netCents, -20350);
  assert.equal(convertCents(123,'USD','CAD').ok,false);
  assert.equal(instrumentSpec('MNQ')?.tickValueCents,50);
});
