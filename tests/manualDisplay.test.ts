import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInsights } from '../client/src/utils/coaching';
import { money, setCurrency } from '../client/src/utils/format';

const title = (overview: unknown) => buildInsights({overview}).insights[0].title;
test('unallocated execution is not an empty ledger', () => {
  assert.match(title({incomplete:true, unallocated:1, totalTrades:0, hasData:false}), /unallocated|closing session/i);
});
test('no response does not imply no trades', () => {
  assert.match(title(undefined), /unavailable/i);
});
test('unknown net cannot be described as no trading', () => {
  assert.match(title({incomplete:true, unallocated:0, totalTrades:1, hasData:false}), /incomplete|unavailable/i);
});
test('a filtered range does not describe the whole journal', () => {
  assert.match(title({totalTrades:0,hasData:false}), /view|period/i);
});
test('one dated execution is counted once', () => {
  assert.match(title({totalTrades:1,hasData:true}), /1 trade\b/);
});
test('USD and INR accounts format their own amounts', () => {
  setCurrency('USD'); assert.equal(money(2,2),'$2.00');
  setCurrency('INR'); assert.equal(money(2,2),'₹2.00');
});

import * as format from '../client/src/utils/format';
test('the overview ratio is unavailable without a loss and is never an invented zero', () => {
  assert.equal(typeof format.profitFactorDisplay, 'function');
  const display = format.profitFactorDisplay;
  assert.deepEqual(display({profitFactor:null,profitFactorInfinite:true}), {value:null,text:'n/a',reason:'No losing trades'});
  for (const v of [undefined, null, '', -2, NaN, Infinity]) {
    assert.equal(display({profitFactor:v}).text,'n/a');
  }
  assert.equal(display({profitFactor:0}).text,'0.00');
  assert.equal(display({profitFactor:1.25}).text,'1.25');
  assert.equal(display({profitFactor:1000}).text,'1000.00');
});
