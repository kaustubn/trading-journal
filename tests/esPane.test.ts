/// <reference types="node" />
// ES pane math (client/src/chart/esPane.ts): correlation and SMT divergence marks. Synthetic bars, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';

// client/ is an ES-module package: bundle the file to CommonJS in memory; axios / klinecharts are stubbed
const esbuild = require(require.resolve('esbuild', { paths: [path.join(__dirname, '../client')] }));
const src = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../client/src/chart/esPane.ts')], bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  alias: { axios: path.join(__dirname, 'stubs/clientStub.cjs'), klinecharts: path.join(__dirname, 'stubs/clientStub.cjs') },
}).outputFiles[0].text;
const mod = new (Module as any)('es-pane.cjs');
mod._compile(src, path.join(__dirname, 'es-pane.cjs'));
const { correlation, esPoints } = mod.exports as typeof import('../client/src/chart/esPane');

type K = { timestamp: number; open: number; high: number; low: number; close: number; volume: number };
const bar = (i: number, c: number, h = c + 1, l = c - 1): K => ({ timestamp: i * 60000, open: c, high: h, low: l, close: c, volume: 1 });
const row = (i: number, c: number, h = c + 1, l = c - 1) => [i * 60000, c, h, l, c, 1] as [number, number, number, number, number, number];

test('correlation: identical moves = 1, opposite = -1, flat = null', () => {
  assert.equal(correlation([1, 2, 3, 4], [2, 4, 6, 8])?.toFixed(6), '1.000000');
  assert.equal(correlation([1, 2, 3, 4], [8, 6, 4, 2])?.toFixed(6), '-1.000000');
  assert.equal(correlation([1, 1, 1], [1, 2, 3]), null);
  assert.equal(correlation([1, 2], [1, 2]), null);
});

test('ES moving in step with NQ: correlation near +1, no SMT marks', () => {
  const nq: K[] = [], es: ReturnType<typeof row>[] = [];
  for (let i = 0; i < 60; i++) { const w = Math.sin(i / 3) * 10 + i; nq.push(bar(i, 20000 + w * 4)); es.push(row(i, 6000 + w)); }
  const p = esPoints(nq, es, 30);
  assert.ok(p[59].corr! > 0.99, `corr ${p[59].corr}`);
  assert.equal(p.filter(x => x.bear != null || x.bull != null).length, 0);
});

test('SMT: NQ makes a new 20-bar high, ES does not -> bearish mark on that bar only', () => {
  const nq: K[] = [], es: ReturnType<typeof row>[] = [];
  for (let i = 0; i < 25; i++) { nq.push(bar(i, 20000)); es.push(row(i, 6000)); }
  nq.push(bar(25, 20010, 20020, 20005));        // NQ breaks out
  es.push(row(25, 6000, 6000.5, 5999.5));        // ES stays inside its range
  const p = esPoints(nq, es, 10);
  assert.equal(p[25].bear, 6000.5);              // dot at the ES high
  assert.equal(p[25].bull, undefined);
  assert.equal(p.slice(0, 25).filter(x => x.bear != null).length, 0);
});

test('SMT: ES makes a new low, NQ does not -> bullish mark', () => {
  const nq: K[] = [], es: ReturnType<typeof row>[] = [];
  for (let i = 0; i < 25; i++) { nq.push(bar(i, 20000)); es.push(row(i, 6000)); }
  nq.push(bar(25, 20000, 20001, 19999.5));
  es.push(row(25, 5990, 5995, 5985));
  const p = esPoints(nq, es, 10);
  assert.equal(p[25].bull, 5985);
});

test('missing ES bars (e.g. hidden in replay) give no value, no mark and no correlation', () => {
  const nq: K[] = [], es: (ReturnType<typeof row> | undefined)[] = [];
  for (let i = 0; i < 40; i++) { nq.push(bar(i, 20000 + i)); es.push(i < 39 ? row(i, 6000 + i / 4) : undefined); }
  const p = esPoints(nq, es, 30);
  assert.deepEqual(p[39], {});
  assert.ok(p[38].es != null);
});
