/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFredVix, vixAt, vixRegime, nyDateMin } from '../src/shared/vixDaily';

const CSV = 'observation_date,VIXCLS\n2026-11-03,20.83\n2026-11-02,21.15\n2026-11-04,.\n2026-11-05,28.18\n2026-11-06,\nbad,1\n';

test('parse: sorted, skips "." and empty days and bad dates', () => {
  assert.deepEqual(parseFredVix(CSV), [['2026-11-02', 21.15], ['2026-11-03', 20.83], ['2026-11-05', 28.18]]);
});

test('New York date and minutes (EST, UTC-5 in November)', () => {
  assert.deepEqual(nyDateMin(Date.parse('2026-11-05T21:15:00Z')), { date: '2026-11-05', min: 16 * 60 + 15 });
});

test("a close counts only from 16:15 New York that day (no peeking in replay)", () => {
  const rows = parseFredVix(CSV);
  // Nov 5, 10:00 ET: Nov 5 close not out yet -> Nov 3 (Nov 4 missing)
  assert.deepEqual(vixAt(rows, Date.parse('2026-11-05T15:00:00Z')), { date: '2026-11-03', close: 20.83 });
  // Nov 5, 16:14 ET -> still Nov 3
  assert.equal(vixAt(rows, Date.parse('2026-11-05T21:14:00Z'))?.date, '2026-11-03');
  // Nov 5, 16:15 ET -> Nov 5
  assert.deepEqual(vixAt(rows, Date.parse('2026-11-05T21:15:00Z')), { date: '2026-11-05', close: 28.18 });
  // overnight session (Nov 5, 20:00 ET) -> Nov 5
  assert.equal(vixAt(rows, Date.parse('2026-11-06T01:00:00Z'))?.date, '2026-11-05');
  // before the first row -> null
  assert.equal(vixAt(rows, Date.parse('2026-11-01T12:00:00Z')), null);
  assert.equal(vixAt([], Date.now()), null);
});

test('regime labels', () => {
  assert.equal(vixRegime(12.3), 'calm');
  assert.equal(vixRegime(15), 'normal');
  assert.equal(vixRegime(19.99), 'normal');
  assert.equal(vixRegime(22), 'elevated');
  assert.equal(vixRegime(28.18), 'stressed');
});
