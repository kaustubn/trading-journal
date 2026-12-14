import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileTrades, ReconciliationRow } from '../src/shared/financialReconciliation';

const evidence = { source: 'synthetic statement', reference: 'fixture:statement:row:1' };

const manual: ReconciliationRow = {
  reference: 'synthetic-manual', trade: {
    priceBasis: 'execution', costProvenance: 'observed', priceEvidence: evidence, costEvidence: evidence, symbol: 'NQZ2026', side: 'long', entry: 20000, quantity: 2,
    exits: [{ price: 20001, quantity: 2 }], commissionCents: 300, exchangeFeeCents: 100,
  },
  stored: { evidence, provenance: 'observed', cents: 200, currency: 'USD', basis: 'gross' },
  broker: { evidence, provenance: 'observed', cents: 3600, currency: 'USD', basis: 'net' },
};

test('shadow report preserves the input and compares gross and net independently in exact cents', () => {
  const original = JSON.stringify(manual);
  const [row] = reconcileTrades([manual]);
  assert.equal(row.calculated?.grossCents, 4000);
  assert.equal(row.calculated?.netCents, 3600);
  assert.equal(row.stored.differenceCents, 3800);
  assert.equal(row.broker.status, 'match');
  assert.deepEqual(reconcileTrades([manual]), [row]);
  assert.equal(JSON.stringify(manual), original);
});

test('unknown legacy attributes, foreign currencies and incomplete costs remain indeterminate', () => {
  const [ambiguous, missing, unknown] = reconcileTrades([
    { ...manual, stored: { cents: 4000, currency: 'USD', basis: 'unknown' },
      broker: { cents: 3600, currency: 'CAD', basis: 'net' } },
    { ...manual, trade: null },
    { ...manual, trade: { ...manual.trade!, commissionCents: undefined, exchangeFeeCents: undefined } },
  ]);
  assert.equal(ambiguous.stored.status, 'indeterminate');
  assert.equal(ambiguous.broker.differenceCents, null);
  assert.equal(missing.calculated, null);
  assert.equal(unknown.broker.status, 'indeterminate');
  assert.equal(unknown.stored.status, 'difference');
});

test('equal cents distinguish a reference model from an observed broker match', () => {
  const simulated = {...manual, trade:{...manual.trade!, priceBasis:'reference' as const, slippageTicks:0}};
  const [model, observed] = reconcileTrades([simulated, manual]);
  assert.deepEqual([model.calculated?.priceBasis, model.broker.status, model.broker.differenceCents],
    ['reference','modeled',0]);
  assert.deepEqual([observed.calculated?.priceBasis, observed.broker.status, observed.broker.differenceCents],
    ['execution','match',0]);
  assert.equal(model.calculated?.contract, 'NQZ2026');
  assert.deepEqual(model.broker.reported, manual.broker);
});

test('estimated costs or a modeled comparator cannot confirm a broker match', () => {
  const [fees, projected] = reconcileTrades([
    {...manual, trade:{...manual.trade!,costProvenance:'modeled'}},
    {...manual, broker:{...manual.broker!,provenance:'modeled',cents:3599}},
  ]);
  assert.equal(fees.broker.status, 'modeled');
  assert.equal(fees.calculated?.costProvenance, 'modeled');
  assert.equal(fees.stored.status, 'difference'); // Gross is independent of fees.
  assert.deepEqual([projected.broker.status,projected.broker.differenceCents], ['modeled',1]);
});

test('conflicting observed broker cents remain a signed discrepancy', () => {
  const [r] = reconcileTrades([{...manual,broker:{...manual.broker!,cents:3700}}]);
  assert.deepEqual([r.broker.status,r.broker.differenceCents], ['difference',-100]);
});

test('missing price, cost or valuation provenance never defaults to observed', () => {
  const [prices,costs,amount,missing] = reconcileTrades([
    {...manual,trade:{...manual.trade!,priceBasis:undefined}},
    {...manual,trade:{...manual.trade!,costProvenance:undefined}},
    {...manual,broker:{...manual.broker!,provenance:undefined}},
    {...manual,broker:null},
  ]);
  for (const r of [prices,costs,amount,missing]) {
    assert.equal(r.broker.status,'indeterminate');
    assert.equal(r.broker.differenceCents,null);
  }
  assert.equal(prices.calculated,null);
  assert.deepEqual(prices.broker.reported,manual.broker);
  assert.equal(costs.stored.status,'difference');
});
