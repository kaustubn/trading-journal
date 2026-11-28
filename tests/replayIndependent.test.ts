/// <reference types="node" />
// MISSION 007: independent check of the replay fill rules. Expected values were written by the Brain
// (claude.ai auditor), not by the author of the engine fixes. Synthetic 1-minute bars, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';
import type { ReplayEngine as Engine, ClosedTrade } from '../client/src/chart/replay';

const esbuild = require(require.resolve('esbuild', { paths: [path.join(__dirname, '../client')] }));
const src = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../client/src/chart/replay.ts')], bundle: true, format: 'cjs', platform: 'node',
  write: false, external: ['klinecharts'], logLevel: 'silent',
}).outputFiles[0].text;
const mod = new (Module as any)('replay-independent.cjs');
mod._compile(src, path.join(__dirname, 'replay-independent.cjs'));
const ReplayEngine: typeof Engine = mod.exports.ReplayEngine;
(globalThis as any).window ??= { setTimeout, clearTimeout };

type Bar = { timestamp: number; open: number; high: number; low: number; close: number; volume: number };
const MIN = 60_000;
const T0 = Date.parse('2026-03-04T00:00:00Z');
const START_I = 1000;                                   // replay starts with bar 1000 as the last shown bar
const START = T0 + START_I * MIN;

/** 2,000 flat bars at `base`, then the given bars from minute 1001 on; after them flat at the last close. */
function series(base: number, after: Array<Partial<Bar> & { o: number; h: number; l: number; c: number }>): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < 2000; i++) out.push({ timestamp: T0 + i * MIN, open: base, high: base, low: base, close: base, volume: 100 });
  let last = base;
  after.forEach((b, k) => { const i = START_I + 1 + k; out[i] = { ...out[i], open: b.o, high: b.h, low: b.l, close: b.c }; last = b.c; });
  for (let i = START_I + 1 + after.length; i < 2000; i++) out[i] = { ...out[i], open: last, high: last, low: last, close: last };
  return out;
}
function engine(data: Bar[]) {
  const closed: ClosedTrade[] = [];
  const eng = new ReplayEngine({
    fetch1m: async (after, limit) => data.filter(k => k.timestamp > after).slice(0, limit),
    rth: () => false, stepTf: () => 1,
    onReset: () => {}, onMinute: () => {}, onOverlays: () => {}, onChange: () => {},
    onClosed: t => { closed.push(t); },
  });
  eng.stepMode = '1m';
  return { eng, closed };
}
const base = { side: 'long' as 'long' | 'short', qty: 1, contract: 'NQ' as 'NQ' | 'MNQ', stopPts: 20, target: 2, targetUnit: 'R' as const, setup: '', notes: '' };
async function steps(eng: Engine, n: number) { for (let i = 0; i < n; i++) await eng.stepForward(); }

test('1) limit BUY 19990; bar opens 19995, low 19989.50 -> fills at 19990.00', async () => {
  const { eng } = engine(series(20000, [{ o: 19995, h: 19996, l: 19989.5, c: 19992 }]));
  await eng.start(START);
  assert.equal(eng.placeOrder({ ...base, side: 'long', type: 'limit', price: 19990 }), null);
  await steps(eng, 1);
  assert.ok(eng.position, 'filled');
  assert.equal(eng.position!.entry, 19990);
});

test('2) limit BUY 19990; bar opens 19985 (gap below) -> fills at 19985.00', async () => {
  const { eng } = engine(series(20000, [{ o: 19985, h: 19987, l: 19984, c: 19986 }]));
  await eng.start(START);
  eng.placeOrder({ ...base, side: 'long', type: 'limit', price: 19990 });
  await steps(eng, 1);
  assert.equal(eng.position!.entry, 19985);
});

test('3) limit SELL 20010; high 20009.75 -> no fill; high 20010.25 -> fills at 20010.00', async () => {
  const { eng } = engine(series(20000, [{ o: 20000, h: 20009.75, l: 19999, c: 20005 }, { o: 20005, h: 20010.25, l: 20004, c: 20008 }]));
  await eng.start(START);
  assert.equal(eng.placeOrder({ ...base, side: 'short', type: 'limit', price: 20010 }), null);
  await steps(eng, 1);
  assert.equal(eng.position, null, 'no fill at 20009.75');
  await steps(eng, 1);
  assert.equal(eng.position!.entry, 20010);
});

test('4) long 2 filled 19990, exit 20000 -> +$400 NQ, +$40 MNQ (gross, no fees)', async () => {
  for (const [contract, want] of [['NQ', 400], ['MNQ', 40]] as const) {
    const { eng, closed } = engine(series(19990, [{ o: 19990, h: 20000, l: 19990, c: 20000 }]));
    await eng.start(START);
    assert.equal(eng.open({ ...base, contract, qty: 2, target: 10 }), null);
    assert.equal(eng.position!.entry, 19990);
    await steps(eng, 1);
    eng.closeAtMarket();
    assert.equal(closed[0].exit, 20000);
    assert.equal(closed[0].pnl, want, contract);
  }
});

test('5) long 2 NQ, stop 10 pts, stop hit -> -$400', async () => {
  const { eng, closed } = engine(series(19990, [{ o: 19990, h: 19991, l: 19975, c: 19976 }]));
  await eng.start(START);
  eng.open({ ...base, qty: 2, stopPts: 10 });
  await steps(eng, 2);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'stop');
  assert.equal(closed[0].pnl, -400);
});

test('6) long 1 @ 19990 + 1 @ 19990.25 -> avg 19990.125, BE 19990.25 (up for longs)', async () => {
  const { eng } = engine(series(19990, [{ o: 19990, h: 19990.25, l: 19990, c: 19990.25 }, { o: 19990.25, h: 19995, l: 19990.25, c: 19995 }]));
  await eng.start(START);
  eng.open({ ...base });
  await steps(eng, 1);
  assert.equal(eng.scaleIn(1), null);
  await steps(eng, 1);                                  // price 19995: past the entry, break-even allowed
  assert.equal(eng.breakEven(), null);
  assert.equal(eng.position!.stop, 19990.25);
});

test('7) short 1 @ 19990 + 1 @ 19990.25 -> avg 19990.125, BE 19990.00 (down for shorts)', async () => {
  const { eng } = engine(series(19990, [{ o: 19990, h: 19990.25, l: 19990, c: 19990.25 }, { o: 19990.25, h: 19990.25, l: 19985, c: 19985 }]));
  await eng.start(START);
  eng.open({ ...base, side: 'short' });
  await steps(eng, 1);
  assert.equal(eng.scaleIn(1), null);
  await steps(eng, 1);                                  // price 19985: past the entry
  assert.equal(eng.breakEven(), null);
  assert.equal(eng.position!.stop, 19990);
});

test('8) long 1 @ 19990 + 1 @ 19991 -> BE 19990.50', async () => {
  const { eng } = engine(series(19990, [{ o: 19990, h: 19991, l: 19990, c: 19991 }, { o: 19991, h: 19995, l: 19991, c: 19995 }]));
  await eng.start(START);
  eng.open({ ...base });
  await steps(eng, 1);
  eng.scaleIn(1);
  await steps(eng, 1);
  assert.equal(eng.breakEven(), null);
  assert.equal(eng.position!.stop, 19990.5);
});

// 9) Brain asked: when one bar holds both the stop and the target, which counts first? Expected: STOP (conservative).
// Two situations exist in the engine, so both are reported.
test('9a) bar AFTER the entry minute holds both stop and target -> stop', async () => {
  const { eng, closed } = engine(series(19990, [{ o: 19990, h: 20035, l: 19965, c: 20000 }]));
  await eng.start(START);
  eng.open({ ...base });                                // entry 19990, stop 19970, target 20030
  await steps(eng, 1);
  assert.equal(closed[0]?.reason, 'stop');
});
test('9b) entry minute itself (working order fills, then the bar reaches both) -> stop', async () => {
  // down bar: the engine's path goes open -> high -> low -> close; the limit fills at the open (19990)
  const { eng, closed } = engine(series(20000, [{ o: 19990, h: 20035, l: 19965, c: 19980 }]));
  await eng.start(START);
  eng.placeOrder({ ...base, side: 'long', type: 'limit', price: 19990 });
  await steps(eng, 1);
  assert.equal(closed[0]?.reason, 'stop', `engine said ${closed[0]?.reason} at ${closed[0]?.exit}`);
});

test('10) same scenario in step mode and live mode -> identical outcome', async () => {
  const bars = [{ o: 19995, h: 19996, l: 19989.5, c: 19992 }, { o: 19992, h: 19993, l: 19975, c: 19976 }, { o: 19976, h: 19977, l: 19965, c: 19966 }];
  const run = async (live: boolean) => {
    const { eng, closed } = engine(series(20000, bars));
    await eng.start(START);
    eng.placeOrder({ ...base, side: 'long', type: 'limit', price: 19990 });
    if (live) { eng.live = true; for (let s = 0; s < 4 * 60 && !closed.length; s++) await (eng as any).liveSecond(); }
    else await steps(eng, 4);
    return closed.map(t => ({ entry: t.entry, exit: t.exit, pnl: t.pnl, reason: t.reason }));
  };
  const step = await run(false), live = await run(true);
  assert.equal(step.length, 1);
  assert.deepEqual(live, step);
});

// MISSION 008: entry-minute STOP-first rule (Brain's cases a-d)
const limitBuy = { ...base, side: 'long' as const, type: 'limit' as const, price: 19990 };   // stop 19970, target 20030
async function runEntryMinute(bar: { o: number; h: number; l: number; c: number }, live: boolean) {
  const { eng, closed } = engine(series(20000, [bar]));
  await eng.start(START);
  eng.placeOrder(limitBuy);
  if (live) { eng.live = true; for (let s = 0; s < 2 * 60 && !closed.length; s++) await (eng as any).liveSecond(); }
  else await steps(eng, 1);
  return closed.map(t => ({ entry: t.entry, exit: t.exit, pnl: t.pnl, reason: t.reason }));
}
test('a) entry minute, only the stop in range -> STOP', async () => {
  const r = await runEntryMinute({ o: 19995, h: 19996, l: 19965, c: 19980 }, false);
  assert.deepEqual(r, [{ entry: 19990, exit: 19970, pnl: -400, reason: 'stop' }]);
});
test('b) entry minute, only the target in range -> TARGET', async () => {
  const r = await runEntryMinute({ o: 19995, h: 20035, l: 19989, c: 20020 }, false);
  assert.deepEqual(r, [{ entry: 19990, exit: 20030, pnl: 800, reason: 'target' }]);
});
test('c) entry minute, UP bar spanning both -> STOP', async () => {
  const r = await runEntryMinute({ o: 19995, h: 20035, l: 19965, c: 20020 }, false);
  assert.deepEqual(r, [{ entry: 19990, exit: 19970, pnl: -400, reason: 'stop' }]);
});
test('d) case 9b in step mode and live mode -> same STOP, same P&L', async () => {
  const bar = { o: 19990, h: 20035, l: 19965, c: 19980 };
  const step = await runEntryMinute(bar, false), live = await runEntryMinute(bar, true);
  assert.deepEqual(step, [{ entry: 19990, exit: 19970, pnl: -400, reason: 'stop' }]);
  assert.deepEqual(live, step);
});
