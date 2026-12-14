import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';

// Exercise the exported chart and its real draw callbacks without a DOM or market feed.
const client = path.join(__dirname, '../client');
const esbuild = require(require.resolve('esbuild', { paths: [client] }));
const compiled = esbuild.buildSync({
  stdin: { contents: `
    import { registerNqSys } from './nqsys';
    export { syncIndicators, DEFAULTS } from './config';
    registerNqSys();
  `, resolveDir: path.join(client, 'src/chart') },
  bundle: true, write: false, format: 'cjs', platform: 'node',
  external: ['klinecharts'], alias: { axios: path.join(__dirname, 'stubs/clientStub.cjs') }
}).outputFiles[0].text;
const mod = new (Module as any)('synthetic-chart.cjs');
let nq: any;
mod.require = (name: string) => {
  assert.equal(name, 'klinecharts');
  return { registerIndicator: (i: any) => { nq = i; } };
};
mod._compile(compiled, path.join(__dirname, 'synthetic-chart.cjs'));
const { syncIndicators, DEFAULTS } = mod.exports;

function bars(start: number, count: number, price: number) {
  return Array.from({length: count}, (_, i) => ({
    timestamp: start + i * 300000, close: price, open: price, high: price, low: price, volume: 100
  }));
}
const data = [
  ...bars(Date.parse('2026-12-14T20:00Z'), 24, 100),
  ...bars(Date.parse('2026-12-14T23:00Z'), 4, 140)
];
function segments(indicator: any, candles = data) {
  const edges: number[][] = [];
  let last: number | null = null;
  const ctx = new Proxy({
    beginPath() { last = null; }, moveTo(x: number) { last = x; },
    lineTo(x: number) { if (last !== null) edges.push([last, x]); last = x; },
  }, {get(t: any, k) { return t[k] ?? (() => {}); }});
  const chart = { getDataList: () => candles, getVisibleRange: () => ({from:0,to:candles.length}), getBarSpace: () => ({halfBar:1}) };
  const axis = {convertToPixel: (x: number) => x};
  assert.equal(indicator.draw({ctx,chart,indicator,bounding:{width:400,height:300},xAxis:axis,yAxis:axis}), true);
  return edges;
}
test('NQ session lines lift the pen at the halt; VWAP resets and EMA retains history', () => {
  const indicator = { ...nq, extendData: { tfMin:5,style:{signals:false,card:false,plan:false,note:false} } };
  indicator.result = nq.calc(data,indicator);
  assert.equal(indicator.result[24].vwap,140);
  assert.ok(Math.abs(indicator.result[24].ema - (100 + 40 / 11)) < 1e-8);
  const edges = segments(indicator);
  assert.ok(edges.some(([a,b]) => a === 24 && b === 25));
  assert.ok(!edges.some(([a,b]) => a === 23 && b === 24));
});
for (const key of ['EMA','SMA','VWAP']) test(key + ' keeps adjacent bars, breaks on missing candles and session changes', () => {
  const indicators = {...DEFAULTS.indicators, [key]: {...DEFAULTS.indicators[key], on:true}};
  let spec: any;
  syncIndicators({getIndicators: () => [], createIndicator: (s:any) => {
    if (s.name === (key === 'EMA' ? key : 'JC_' + key)) spec = s;
  }}, {...DEFAULTS,indicators},5);
  const candles = [...bars(Date.parse('2026-12-14T22:50Z'),4,12), ...bars(Date.parse('2026-12-14T23:35Z'),2,15)];
  const result = candles.map(k => ({avg:k.close}));
  const indicator = {...spec, figures:[{key:'avg'}],result};
  assert.equal(typeof indicator.draw, 'function');
  assert.deepEqual(segments(indicator,candles),[[0,1],[2,3],[4,5]]);
  assert.deepEqual(result,candles.map(k => ({avg:k.close})));
  assert.equal(indicator.draw({indicator:{...indicator,extendData:{tfMin:1440}}}), false);
});

test('Footprint missing delivery does not contradict available candles or request a purchase', async () => {
  const db = require.resolve('../src/db');
  const pool = {query:async (sql:string) => {
    if (/extract\(epoch/.test(sql)) return {rows:[{s:1,e:2}]};
    if (/FROM bars_1m/.test(sql)) return {rows:[{contract:null,n:82}]};
    if (/AS s/.test(sql)) return {rows:[{s:0}]};
    return {rows:[]};
  }};
  const prior = require.cache[db];
  const before = process.env.FOOTPRINT_FAKE;
  try {
    process.env.FOOTPRINT_FAKE = '1';
    require.cache[db] = {id:db,filename:db,loaded:true,exports:{__esModule:true,default:pool}} as unknown as NodeModule;
    const fp = require('../src/bars/footprint') as typeof import('../src/bars/footprint');
    const st = await fp.status('2026-12-14',true);
    assert.equal(st.contract,null);
    assert.equal(st.cost,undefined);
    assert.match(st.message ?? '',/footprint unavailable/i);
    assert.doesNotMatch(st.message ?? '',/no (chart )?bars/i);
    await assert.rejects(fp.load('2026-12-14',0,true),/footprint unavailable/i);
  } finally {
    if (prior) require.cache[db] = prior; else delete require.cache[db];
    if (before === undefined) delete process.env.FOOTPRINT_FAKE; else process.env.FOOTPRINT_FAKE = before;
  }
});

import { defaultAttempt } from '../client/src/utils/attemptView';
import { breakSessionLine } from '../client/src/chart/time';

test('attempt filter defaults to a unique populated active run, otherwise all', () => {
  const active = {id:2,status:'active',trades:8};
  const closed = {id:1,status:'blown',trades:3};
  assert.equal(defaultAttempt([active,closed]),2);
  assert.equal(defaultAttempt([closed,active]),2);
  assert.equal(defaultAttempt([closed]),null);
  assert.equal(defaultAttempt([{...active,trades:0},closed]),null);
  assert.equal(defaultAttempt([active,{...active,id:4}]),null);
  assert.equal(defaultAttempt([]),null);
});

test('chart session breaks follow ET, even across DST; daily values stay connected', () => {
  for(const t of ['2026-12-14T23:00Z','2026-06-15T22:00Z']) {
    const next = Date.parse(t);
    assert.ok(breakSessionLine(next-300000,next,5));
    assert.ok(!breakSessionLine(next,next+300000,5));
    assert.ok(!breakSessionLine(next,next+86400000,1440));
  }
});



test('mounted Goals and attempts reject other owners, preserve currency and unknowns, and never write on opening', async () => {
  const express = require('express') as typeof import('express');
  const {randomBytes} = require('node:crypto') as typeof import('node:crypto');
  const {verifyToken,generateToken} = require('../src/middleware/auth') as typeof import('../src/middleware/auth');
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  const db = require.resolve('../src/db'), market = require.resolve('../src/services/marketData');
  const prior = [require.cache[db],require.cache[market]];
  let reads = 0, unexpected = 0;
  const pool = { query: async (sql: string,args: unknown[]) => {
    if (!sql.trim().startsWith('SELECT')) { unexpected++; throw new Error('Write attempted'); }
    if (sql.includes('FROM accounts')) {
      assert.ok(sql.includes('id = $1 AND user_id = $2'));
      const id = Number(args[0]);
      return {rows:args[1] === 42 && id <= 2 ? [{id,currency:id === 1 ? 'USD' : null}] : []};
    }
    reads++;
    if (sql.includes('FROM trades') || sql.includes('FROM account_attempts')) return {rows:[]};
    unexpected++;
    throw new Error('Unknown query');
  }};
  require.cache[db] = {id:db,filename:db,loaded:true,exports:{__esModule:true,default:pool}} as unknown as NodeModule;
  require.cache[market] = {id:market,filename:market,loaded:true,exports:{cadRates:async()=>({rates:{},live:false,at:0})}} as unknown as NodeModule;
  const app = express();
  app.use('/goals',require('../src/api/goals').default);
  app.use('/accounts-api',verifyToken,require('../src/api/attempts').default);
  const server = app.listen(0,'127.0.0.1');
  try {
    await new Promise<void>((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = 'http://127.0.0.1:' + addr.port;
    const get = (path:string, user:number) => fetch(base + path, {headers:{Authorization:'Bearer '+generateToken(user)}});
    assert.equal((await fetch(base + '/goals/baseline/1')).status,401);
    assert.equal((await get('/goals/baseline/1',43)).status,404);
    assert.equal((await get('/accounts-api/accounts/1/attempts',43)).status,403);
    assert.equal(reads,0);
    for (const [id,currency] of [[1,'USD'],[2,null]]) {
      const r = await get('/goals/baseline/'+id,42);
      assert.equal(r.status,200);
      assert.equal(((await r.json()) as {account:{currency:unknown}}).account.currency,currency);
    }
    assert.equal((await get('/accounts-api/accounts/1/attempts',42)).status,200);
    assert.equal(unexpected,0);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    for (const [i,k] of [db,market].entries()) {
      const cached=prior[i]; if(cached)require.cache[k]=cached;else delete require.cache[k];
    }
    if(previous===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=previous;
  }
});

