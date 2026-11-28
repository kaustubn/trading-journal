/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuiet, wallTime, validTz } from '../src/shared/quietHours';

// BC = fixed UTC-7 all year since March 2026 (not America/Vancouver, which the tz database still moves to UTC-8 in winter)
const BC = { from: '22:00', to: '05:00', tz: 'BC' };
const at = (iso: string) => Date.parse(iso);

test('BC wall time is UTC-7 in winter: 2026-11-28 05:30 UTC = 22:30 BC the evening before', () => {
  assert.equal(wallTime(at('2026-11-28T05:30:00Z'), 'BC'), '22:30');
  assert.equal(wallTime(at('2027-01-15T12:00:00Z'), 'BC'), '05:00');
});

test('window crossing midnight: 22:00-05:00 BC', () => {
  assert.equal(isQuiet(at('2026-11-28T04:59:00Z'), BC), false);  // 21:59 BC
  assert.equal(isQuiet(at('2026-11-28T05:00:00Z'), BC), true);   // 22:00 BC: start is inside
  assert.equal(isQuiet(at('2026-11-28T10:00:00Z'), BC), true);   // 03:00 BC
  assert.equal(isQuiet(at('2026-11-28T11:59:00Z'), BC), true);   // 04:59 BC
  assert.equal(isQuiet(at('2026-11-28T12:00:00Z'), BC), false);  // 05:00 BC: end is outside
  assert.equal(isQuiet(at('2026-12-10T13:15:00Z'), BC), false);  // 06:15 BC = 8:15 New York: the CPI warning goes out
});

test('same-day window: 12:00-13:00 New York (real IANA zone)', () => {
  const q = { from: '12:00', to: '13:00', tz: 'America/New_York' };
  assert.equal(isQuiet(at('2026-11-30T17:30:00Z'), q), true);    // 12:30 NY
  assert.equal(isQuiet(at('2026-11-30T18:00:00Z'), q), false);   // 13:00 NY
  assert.equal(isQuiet(at('2026-11-30T16:59:00Z'), q), false);   // 11:59 NY
});

test('off, empty or broken windows never mute', () => {
  const t = at('2026-11-28T10:00:00Z');
  assert.equal(isQuiet(t, null), false);
  assert.equal(isQuiet(t, undefined), false);
  assert.equal(isQuiet(t, { from: '05:00', to: '05:00', tz: 'BC' }), false);
  assert.equal(isQuiet(t, { from: '25:00', to: '05:00', tz: 'BC' }), false);
  assert.equal(isQuiet(t, { from: '22:00', to: '05:00', tz: 'Mars/Olympus' }), false);
});

test('time zone check', () => {
  assert.equal(validTz('BC'), true);
  assert.equal(validTz('Asia/Kolkata'), true);
  assert.equal(validTz('Not/AZone'), false);
  assert.equal(validTz(''), false);
  assert.equal(validTz(42), false);
});
