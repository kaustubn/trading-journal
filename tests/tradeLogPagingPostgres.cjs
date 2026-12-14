// Run with the existing disposable PostgreSQL launcher and connection guard.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {Client,types} = require('pg');
const express = require('express');
const {generateToken, verifyToken} = require('../src/middleware/auth');

test('Trade Log paging, totals, export and ownership use one version', async t => {
  const port = Number(process.env.TJ_FIXTURE_PORT), user = process.env.TJ_FIXTURE_ROLE;
  assert.match(user, /^fixture_[a-f0-9]{16}$/);
  assert.ok(port > 1024 && port < 65536);
  const client = new Client({host:'127.0.0.1',port,user,database:'postgres',ssl:false});
  await client.connect();
  t.after(() => client.end());
  const identity = (await client.query("SELECT current_user AS u,current_setting('data_directory') AS dir")).rows[0];
  assert.equal(identity.u,user);
  assert.equal(path.resolve(identity.dir),path.resolve(process.env.TJ_FIXTURE_DIR));
  types.setTypeParser(1700,Number);
  types.setTypeParser(1114,v=>v.replace(' ','T'));
 await client.query(`CREATE TEMP TABLE accounts(id int primary key,user_id int,currency text,data_ver bigint default 1);
 CREATE TEMP TABLE trades(id int primary key,account_id int,entry_time timestamp,broker_trade_id text,tags text[],symbol text,exit_time timestamp,
 entry_price numeric,exit_price numeric,quantity int,pnl numeric,setup_tag text,notes text,stop_loss numeric,target numeric,rating int,grade text,attempt_id int,session text,test_type text,timeframe text,tf_align int,planned_rr text,screenshot text,screenshots text[],updated_at timestamp);
 INSERT INTO accounts(id,user_id,currency) VALUES(1,7,'USD'),(2,8,'USD');
 INSERT INTO trades(id,account_id,entry_time,broker_trade_id,tags,symbol,entry_price,exit_price,quantity,pnl,setup_tag,notes,grade,attempt_id,session,timeframe)
 SELECT i,1,CASE WHEN i%101<>0 THEN timestamp '2021-01-01'+(i/5)*interval '5 minutes' END,'fixture-'||i,ARRAY[CASE WHEN i%2=0 THEN 'Long' ELSE 'Short' END],CASE WHEN i%2=0 THEN 'MNQ' ELSE 'NQ' END,15000,15000.25,1,CASE WHEN i%47<>0 THEN ((i%31)-15)*0.25 END,'S'||(i%4), 'Fixture row '||i||' sample'||CASE WHEN i%97=0 THEN ' focus' ELSE '' END, 'A', CASE WHEN i<=50 THEN 2 ELSE 1 END,'London','5m' FROM generate_series(1,541) i;
 CREATE INDEX idx_trades_account_date ON trades(account_id,DATE(entry_time)); ANALYZE;`);
 const db=require('../src/db').default;assert.throws(()=>db.connect(),/No fixture/);
  t.mock.method(db,'query',client.query.bind(client));
  const app = express();
  app.use(express.json());
  app.use('/api',verifyToken,require('../src/api/trades').default);
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  globalThis.__fixturePort=server.address().port;
  t.after(async()=>{ server.closeAllConnections(); await new Promise(r=>server.close(r)); delete globalThis.__fixturePort; });
  const root='http://127.0.0.1:'+server.address().port+'/api/trades?account_id=1';
  const get=(params,owner=7)=>fetch(root+'&'+new URLSearchParams(params),{headers:{authorization:'Bearer '+generateToken(owner)}});
  const page=async(params)=>{const r=await get(params);assert.equal(r.status,200);return r.json();};
  const first=await page({page:0}), ver=first.revision;
  assert.equal(first.data.length,200);
  assert.equal(first.totals.n,541);
  const ref=(await client.query('SELECT id,pnl FROM trades WHERE account_id=1 ORDER BY entry_time DESC NULLS LAST,id DESC')).rows;
  const second=await page({page:1,revision:ver}), last=await page({page:2,revision:ver});
  assert.deepEqual([...first.data,...second.data,...last.data].map(t=>t.id),ref.map(t=>t.id));
  assert.equal(first.totals.pnl,ref.reduce((s,t)=>s+Number(t.pnl),0));
  assert.equal(first.totals.missing,ref.filter(t=>t.pnl===null).length);
  assert.equal(first.totals.recordedTotal,null);assert.equal(first.totals.winRate,null);
  assert.equal(first.totals.wins,ref.filter(t=>t.pnl>0).length);
  assert.deepEqual((await page({page:0,revision:ver})).data,first.data);
  assert.deepEqual((await page({page:999})).data,last.data);
  assert.equal((await page({page:0,attempt:2})).totals.n,50);
  const sel=await page({page:0,q:'FOCUS',session:'London',sort:'pnl',dir:-1});
  assert.deepEqual(sel.data.map(t=>t.id),[97,194,291,388,485].sort((a,b)=>b%31-a%31));
  const csv=await (await get({page:0,format:'csv',revision:ver})).text();
  const ids=csv.split('\n').slice(1).map(l=>Number(l.match(/Fixture row (\d+) sample/)[1]));
  assert.deepEqual(ids,ref.map(t=>t.id));
  const filtered=await (await get({page:0,q:'focus',format:'csv',sort:'pnl',dir:-1})).text();
  assert.equal(filtered.split('\n').length,6);
  assert.equal((await get({page:0},8)).status,404);
  assert.equal((await get({page:-1})).status,400);
  assert.equal((await get({page:0,sort:'notes'})).status,400);
  await client.query('UPDATE accounts SET data_ver=data_ver+1 WHERE id=1');
  assert.equal((await get({page:1,revision:ver})).status,409);
  assert.equal((await get({page:0,revision:ver,format:'csv'})).status,409);
  // Interleave a committed owner transfer after the version lookup and before the response.
  const lookup = db.query;
  let transferred = false;
  db.query = async (sql,args) => {
    const result = await lookup(sql,args);
    if (!transferred && sql.includes('SELECT data_ver') && sql.includes('user_id')) {
      transferred = true;
      await client.query('UPDATE accounts SET user_id=8,data_ver=data_ver+1 WHERE id=1');
    }
    return result;
  };
  assert.equal((await get({page:0})).status,404);
  assert.equal((await get({page:0,format:'csv'})).status,404);
  assert.equal((await (await get({page:0},8)).json()).totals.n,541);
});
