/// <reference types="node" />
// Replay engine: working (limit / stop) entry orders while stepping, dragging an order, and the closing message.
// Synthetic 1-minute NQ bars, no network, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';
import type { ReplayEngine as Engine, ClosedTrade } from '../client/src/chart/replay';

// client/ is an ES-module package: bundle the engine to CommonJS in memory with the client's esbuild
const esbuild = require(require.resolve('esbuild', { paths: [path.join(__dirname, '../client')] }));
const out = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../client/src/chart/replay.ts')], bundle: true, format: 'cjs', platform: 'node',
  write: false, external: ['klinecharts'], logLevel: 'silent',
}).outputFiles[0].text;
const mod = new (Module as any)('replay-bundle.cjs');
mod._compile(out, path.join(__dirname, 'replay-bundle.cjs'));
const ReplayEngine: typeof Engine = mod.exports.ReplayEngine;
// the engine pauses with window.clearTimeout: the browser timer functions are all it needs
(globalThis as any).window ??= { setTimeout, clearTimeout };

const MIN = 60_000;
const BASE = Date.parse('2026-03-04T00:00:00Z');
const START = BASE + 1000 * MIN;

/** 2,000 one-minute bars: flat at 20,000, then a dip at minute 1006 and a slide to 19,955 by minute 1010. */
function bars() {
  const out: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
  for (let i = 0; i < 2000; i++) {
    let o = 20000, c = 20000, h = 20002, l = 19998;
    if (i === 1006) { o = 20000; h = 20001; l = 19985; c = 19988; }        // touches a 19,990 buy limit
    else if (i > 1006 && i <= 1010) { o = 19988 - (i - 1007) * 8; c = o - 8; h = o + 1; l = c - 1; } // slides through 19,970
    else if (i > 1010) { o = c = 19955; h = 19956; l = 19954; }
    out.push({ timestamp: BASE + i * MIN, open: o, high: h, low: l, close: c, volume: 100 });
  }
  return out;
}

function engine(data = bars()) {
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
const order = { side: 'long' as const, qty: 1, contract: 'NQ' as const, stopPts: 20, target: 2, targetUnit: 'R' as const, setup: '', notes: '' };

test('a buy limit below the market fills while stepping (not only in live mode), then stops out at -1R', async () => {
  const { eng, closed } = engine();
  await eng.start(START);
  assert.equal(eng.price, 20000);
  assert.equal(eng.placeOrder({ ...order, type: 'limit', price: 19990 }), null);
  assert.equal(eng.pending.length, 1);
  for (let i = 0; i < 6 && !eng.position; i++) await eng.stepForward();
  assert.ok(eng.position, 'the limit filled');
  assert.equal(eng.position!.entry, 19990);                // a limit fills at its price, not the bar low
  assert.equal(eng.position!.stop, 19970);
  assert.equal(eng.pending.length, 0);
  assert.match(eng.message, /^Bought 1 NQ @ 19990 \(working order filled\)/);
  for (let i = 0; i < 6 && eng.position; i++) await eng.stepForward();
  assert.equal(eng.position, null);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'stop');
  assert.equal(closed[0].pnl, -400);                       // 20 pts x $20
  assert.equal(closed[0].r, -1);
  // the stale "Bought ... (working order filled)" note is replaced by how the trade ended
  assert.equal(eng.message, 'Stopped out @ 19970: −$400.00 (-1R)');
});

test('orders on the wrong side of the market are refused', async () => {
  const { eng } = engine();
  await eng.start(START);
  assert.match(eng.placeOrder({ ...order, type: 'limit', price: 20010 }) ?? '', /buy limit must be below/);
  assert.match(eng.placeOrder({ ...order, type: 'stop', price: 19990 }) ?? '', /buy stop must be above/);
  assert.match(eng.placeOrder({ ...order, side: 'short', type: 'limit', price: 19990 }) ?? '', /sell limit must be above/);
  assert.equal(eng.pending.length, 0);
});

test('dragging a working order across the market switches limit <-> stop; onto the price is refused', async () => {
  const { eng } = engine();
  await eng.start(START);
  eng.placeOrder({ ...order, type: 'limit', price: 19990 });
  const id = eng.pending[0].id;
  assert.equal(eng.movePending(id, 20010.1), null);        // above the market: a buy stop, tick-rounded
  assert.deepEqual([eng.pending[0].type, eng.pending[0].price], ['stop', 20010]);
  assert.equal(eng.movePending(id, 19980), null);          // back below: a buy limit
  assert.deepEqual([eng.pending[0].type, eng.pending[0].price], ['limit', 19980]);
  assert.match(eng.movePending(id, 20000) ?? '', /current price/);
  assert.equal(eng.pending[0].price, 19980);               // unchanged after the refusal
  assert.match(eng.movePending('nope', 19950) ?? '', /not found/);
});

test('a sell stop below the market fills on the slide', async () => {
  const { eng } = engine();
  await eng.start(START);
  assert.equal(eng.placeOrder({ ...order, side: 'short', type: 'stop', price: 19980 }), null);
  for (let i = 0; i < 10 && !eng.position; i++) await eng.stepForward();
  assert.ok(eng.position);
  assert.equal(eng.position!.side, 'short');
  assert.ok(eng.position!.entry <= 19980, `filled at ${eng.position!.entry}`);
});

test('a gap through a buy limit fills at the (better) open; crossing mid-minute fills at the limit', async () => {
  const data = bars();
  data[1003] = { ...data[1003], open: 19980, high: 19982, low: 19978, close: 19980 };   // the minute opens 10 pts below the limit
  const { eng } = engine(data);
  await eng.start(START);
  eng.placeOrder({ ...order, type: 'limit', price: 19990 });
  for (let i = 0; i < 5 && !eng.position; i++) await eng.stepForward();
  assert.equal(eng.position!.entry, 19980);
  assert.equal(eng.position!.stop, 19960);
});

test('an entry that fills and runs through its stop in the same minute is stopped out in that minute (step mode)', async () => {
  const data = bars();
  // down minute: opens 20000, falls to 19965 (through the 19990 limit AND its 19970 stop), closes back at 19988
  data[1006] = { ...data[1006], open: 20000, high: 20001, low: 19965, close: 19988 };
  data[1007] = { ...data[1007], open: 19988, high: 19995, low: 19985, close: 19990 };   // never trades at the stop again
  for (let i = 1008; i < data.length; i++) data[i] = { ...data[i], open: 19990, high: 19991, low: 19989, close: 19990 };
  const { eng, closed } = engine(data);
  await eng.start(START);
  eng.placeOrder({ ...order, type: 'limit', price: 19990 });
  for (let i = 0; i < 8; i++) await eng.stepForward();
  assert.equal(eng.position, null, 'stopped out, not left open after the stop traded');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'stop');
  assert.equal(closed[0].exit, 19970);
  assert.equal(closed[0].pnl, -400);
});

/** Rising market after the start: +4.25 pts a minute (opens and closes on the tick grid). */
function rising() {
  const data = bars();
  for (let i = 1001; i < data.length; i++) {
    const c = 20000 + (i - 1000) * 4.25;
    data[i] = { ...data[i], open: c - 4.25, high: c + 0.25, low: c - 4.5, close: c };
  }
  return data;
}

test('scale in, scale out, close: the saved trade has the exact P&L, average entry and average exit', async () => {
  const { eng, closed } = engine(rising());
  await eng.start(START);
  assert.equal(eng.open({ ...order, target: 10 }), null);           // long 1 @ 20000, stop 19980, target far away
  await eng.stepForward();                                          // 20004.25
  assert.equal(eng.scaleIn(1), null);
  assert.equal(eng.position!.qty, 2);
  assert.equal(eng.position!.entry, 20002.13);                      // average shown rounded to cents
  await eng.stepForward();                                          // 20008.5
  assert.equal(eng.scaleOut(1), null);
  assert.equal(eng.position!.qty, 1);
  await eng.stepForward();                                          // 20012.75
  eng.closeAtMarket();
  assert.equal(closed.length, 1);
  const t = closed[0];
  assert.equal(t.qty, 2);
  assert.equal(t.entry, 20002.13);
  assert.equal(t.exit, 20010.63);
  // (20008.5 + 20012.75) - (20000 + 20004.25) = 17 pts x $20 = $340
  assert.equal(t.pnl, 340);
  assert.equal(t.reason, 'manual');
});

test('break-even after a scale-in never sits on the losing side of the average entry', async () => {
  const { eng } = engine(rising());
  await eng.start(START);
  eng.open({ ...order, target: 10 });                               // 1 @ 20000
  await eng.stepForward();
  eng.scaleIn(2);                                                   // + 2 @ 20004.25 -> average 20002.833
  await eng.stepForward();
  assert.equal(eng.breakEven(), null);
  assert.ok(eng.position!.stop >= 20002.8333, `stop ${eng.position!.stop} is below the average entry`);
  assert.equal(eng.position!.stop, 20003);                          // the next tick up, not the nearest (20002.75)
});
