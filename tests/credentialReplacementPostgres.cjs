// Explicit integration test. Only a new, disposable loopback cluster may run it.
'use strict';
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Pool } = require('pg');
const { initializeDB } = require('../src/db/initialize');
const { verifyRuntimeSchema } = require('../src/db/runtimeSchema');
const { generateToken, verifyToken } = require('../src/middleware/auth');
const express = require('express');

async function check(db, port, instance) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(db, /^m2_restore_[a-f0-9]{12}$/);
  assert.match(port, /^[1-9]\d{3,4}$/);
  assert.match(instance, /^\d{15,22}$/);
  assert.ok(!process.env.DATABASE_URL && !process.env.MIGRATION_DATABASE_URL);
  const config = { host: '127.0.0.1', port: Number(port), database: db, ssl: false };
  const admin = new Pool({ ...config, user: 'neondb_owner', options: '-c search_path=public' });
  const pool = new Pool({ ...config, user: 'kay_runtime', options: '-c search_path=pg_catalog,public' });
  let server;
  try {
    const sql = async text => (await admin.query(text)).rows;
    const [identity] = await sql(`SELECT system_identifier::text AS id,current_database() AS db,
      NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public') AS empty FROM pg_control_system()`);
    assert.ok(identity.id === instance && identity.db === db && identity.empty);
    await initializeDB(admin);
    await sql(`CREATE ROLE kay_runtime LOGIN;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT SELECT ON public.schema_migrations, public.users TO kay_runtime;
      GRANT SELECT,UPDATE ON public.accounts TO kay_runtime;
      GRANT SELECT,INSERT ON public.broker_credentials TO kay_runtime;
      INSERT INTO users (email,password) VALUES ('a@example.invalid','disabled'),('b@example.invalid','disabled');
      INSERT INTO accounts(user_id,broker,account_number) VALUES (1,'test','one'),(2,'test','two'),(1,'test','empty'),(1,'test','many');
      INSERT INTO broker_credentials(account_id) VALUES (1),(2),(4),(4);
      INSERT INTO trades(account_id,broker_trade_id,symbol,entry_time,entry_price,quantity) VALUES (1,'fixture','ABC',now(),1,1)`);
    const migrate = suffix => sql(readFileSync(__dirname + '/../src/db/migrations/021_credential_replacement' + suffix + '.sql','utf8'));
    const denied = async statement => assert.rejects(pool.query(statement), e => e.code === '42501');
    await denied('UPDATE public.broker_credentials SET api_key=null');
    await verifyRuntimeSchema(pool);
    for (const privilege of ['SELECT','INSERT']) {
      await sql('REVOKE ' + privilege + ' ON public.broker_credentials FROM kay_runtime');
      const transaction = await admin.connect();
      try {
        const source = readFileSync(__dirname + '/../src/db/migrations/021_credential_replacement.sql','utf8');
        await assert.rejects(transaction.query(source), e => e.code === 'P0001');
        await transaction.query('ROLLBACK');
      } finally { transaction.release(true); }
      const [state] = await sql("SELECT to_regnamespace('credential_audit') IS NULL AS clean, has_any_column_privilege('kay_runtime','public.broker_credentials','UPDATE') AS writable");
      assert.ok(state.clean && !state.writable);
      await sql('GRANT ' + privilege + ' ON public.broker_credentials TO kay_runtime');
    }
    console.log('PASS Migration refuses either missing baseline privilege with no grants left');
    await migrate('');
    await verifyRuntimeSchema(pool);

    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    process.env.ENCRYPTION_WRITE_V2 = '1';
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    delete process.env.ENCRYPTION_KEY;
    const dbPath = require.resolve('../src/db');
    require.cache[dbPath] = { exports: pool, loaded: true };
    const app = express();
    app.use(express.json());
    function loadRouter() {
      for (const path of ['../src/api/accounts','../src/services/replaceCredentials','../src/utils/crypto'])
        delete require.cache[require.resolve(path)];
      return require('../src/api/accounts').default;
    }
    let router = loadRouter();
    app.use('/api/habits', require('../src/api/habits').default);
    app.use('/api', verifyToken, (req,res,next) => router(req,res,next));
    server = await new Promise(resolve => {
      const handle = app.listen(0,'127.0.0.1',() => resolve(handle));
    });
    const score = async (account,actor) => {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/habits/score/' + account,
        {headers:{authorization:'Bearer ' + generateToken(actor)}});
      return [r.status, await r.json()];
    };
    await sql('GRANT SELECT ON account_rules, trades, trade_debriefs, daily_notes TO kay_runtime');
    assert.deepEqual(await score(3,1),[200,{score:null,unavailable:'account_clock'}]);
    assert.ok([403,404].includes((await score(3,2))[0]));
    await sql("UPDATE accounts SET timezone='UTC' WHERE id=3");
    const [ready, summary] = await score(3,1);
    assert.ok(ready === 200 && summary.score === null && !summary.unavailable);
    console.log('PASS Empty account reports missing clock or null discipline score without a server error');
    await sql(`GRANT SELECT ON market_cache,eval_closes TO kay_runtime;
      GRANT SELECT, UPDATE ON account_attempts TO kay_runtime;
      GRANT INSERT,UPDATE ON account_rules TO kay_runtime;
      INSERT INTO account_attempts(account_id,seq,label) VALUES (1,1,'a'),(2,1,'b');
      UPDATE trades SET attempt_id=1,symbol='DEMO',entry_time='2026-01-06 12:00:00' WHERE account_id=1;
      UPDATE accounts SET currency='INR',timezone='UTC',prop_daily_loss_limit=250 WHERE id=1;
      INSERT INTO account_rules(account_id,max_contracts) VALUES (1,7);
      INSERT INTO market_cache(key,data) VALUES ('lucid-settings:1:1','{"startDate":"2026-01-01"}')`);
    const api=async (path,body,user=1,expected=200)=>{
      const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{
        method:body?'PUT':'GET',headers:{authorization:'Bearer '+generateToken(user),'content-type':'application/json'},
        body:body ? JSON.stringify(body) : undefined});
      assert.equal(res.status,expected);
      return expected===200 ? res.json() : null;
    };
    const profilePath='accounts/1/profile', override=profilePath+'?attempt=1';
    await sql("UPDATE accounts SET prop_starting_balance=1000,prop_dd_type='eod',prop_max_drawdown=100,prop_lock_floor=1000,prop_lock_trigger=1100 WHERE id=1; UPDATE accounts SET prop_starting_balance=1000,prop_dd_type='eod',prop_max_drawdown=100,prop_lock_at_start=true WHERE id=3");
    const old=await api(override);
    assert.equal(old.base.rules.lock,1000);
    assert.equal(old.base.rules.lockTrigger,1100);
    assert.equal((await api('accounts/3/profile')).base.rules.lock,1000);
    await api(profilePath,{...old.base,confirmed:true,rules:{...old.base.rules,lockTrigger:1200}},1,400);
    await api(profilePath,{...old.base,confirmed:true});
    assert.equal((await api(profilePath)).active.rules.lockTrigger,1100);
    console.log('PASS Legacy lock-at-start and EOD trigger survive API retrieval and confirmation');
    assert.ok(!old.active && old.base.rules.dailyLoss===250 && old.base.rules.startDate==='2026-01-01');
    const terms={rules:{kind:'personal',zone:'UTC',boundary:0,maxContracts:2},spec:{symbol:'DEMO',currency:'INR',
      exchange:'Example',asset:'stock',tick:0.05,point:1,open:'09:00',close:'15:00',zone:'UTC'},confirmed:true};
    await api(profilePath,{...terms,confirmed:false},1,400);
    await api(override,terms,2,404);
    await api(profilePath+'?attempt=2',terms,1,404);
    await api(profilePath,terms);
    assert.deepEqual((await api(override)).active,terms);
    await api(override,{...terms,rules:{...terms.rules,kind:'paper'}});
    assert.equal((await api(override)).active.rules.kind,'paper');
    const effective=await api(profilePath);
    assert.equal(effective.attempt,1);
    assert.deepEqual(effective.base,terms);
    assert.equal(effective.override.rules.kind,'paper');
    assert.deepEqual(effective.active,(await api('accounts/1/prop-status')).data.profile);
    await api(profilePath,null,2,404);
    console.log('PASS Active override is visible by default and agrees with the selected risk monitor');
    const standing=(await api('accounts/1/prop-status?attempt=1')).data;
    assert.equal(standing.profile.rules.kind,'paper');
    assert.equal(standing.coach.inside,1);
    assert.equal(standing.configuredRisk.net,null);
    await api('accounts/1/currency',{currency:'USD'},1,409);
    await sql('UPDATE accounts SET currency=NULL WHERE id=3');
    await api('accounts/3/profile',terms);
    await api('accounts/3/currency',{currency:'INR'},2,403);
    await api('accounts/3/currency',{currency:'INR'});
    await api('accounts/3/currency',{currency:'USD'},1,409);
    assert.equal((await api('accounts/3/profile')).currency,'INR');
    console.log('PASS Owner can assign missing currency after confirmation without changing a recorded currency');
    for (const paired of [false,true]) {
      const rules={...terms.rules,balance:1000,distance:100,drawdown:'eod',lock:1000,...(paired?{lockTrigger:1100}:{})};
      await api(override,{...terms,rules});
      const guard=(await api('accounts/1/prop-status?attempt=1')).data.evalGuard;
      assert.equal(guard.config.lockTrigger,paired?1100:null);
      assert.equal(guard.config.lockFloor,paired?1000:null);
    }
    console.log('PASS Evaluation lock config separates a trailing cap from an explicit trigger and floor');
    for(const rules of [{firm:'Custom'},{kind:'evaluation'},{kind:'funded',startDate:'2099-01-01'}]){
      await api(override,{...terms,rules:{...rules,zone:'UTC',boundary:0}});
      const missing=(await api('accounts/1/prop-status?attempt=1')).data;
      assert.ok(missing.coach===null && missing.configuredRisk.drawdownHeadroom===null);
    }
    await api(override,{...terms,rules:{kind:'evaluation',zone:'UTC',boundary:0,startDate:'2026-01-07'}});
    assert.equal((await api('accounts/1/prop-status?attempt=1')).data.coach.total,0);
    await api(override,{inherit:true});
    assert.deepEqual((await api(override)).active,terms);
    assert.equal((await sql('SELECT max_contracts FROM account_rules WHERE account_id=1'))[0].max_contracts,7);
    assert.equal(Number((await sql('SELECT prop_daily_loss_limit FROM accounts WHERE id=1'))[0].prop_daily_loss_limit),250);
    console.log('PASS Profile migration preserves rules and scopes overrides and coach by attempt');
    const playbook='accounts/1/playbook?attempt=1';
    const review={day:'2026-01-06',setup:'Demo',checks:['size'],note:'Review'};
    await api(playbook,review,2,404);
    await api('accounts/1/playbook?attempt=2',review,1,404);
    await api(playbook,{...review,checks:['unknown']},1,400);
    await Promise.all([api(playbook,review),api(playbook,{...review,day:'2026-01-07'})]);
    await api(playbook,review);
    await api(playbook,null,2,404);
    const reviews=(await api(playbook)).reviews;
    assert.deepEqual(reviews[review.day],review);
    assert.equal(Object.keys(reviews).length,2);
    console.log('PASS Playbook ignores duplicate retries and refuses unauthorized account and attempt');
    const otherRows = async () => JSON.stringify(await sql('SELECT * FROM broker_credentials WHERE account_id<>1 ORDER BY id'));
    const untouched = await otherRows();
    const request = async (body, user = 1, account = 1, key = randomUUID()) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/accounts/' + account + '/credentials',
        {method:'PATCH', headers:{'content-type':'application/json', 'idempotency-key': key,
          authorization: user ? 'Bearer ' + generateToken(user) : ''},body:JSON.stringify(body)});
      const reply = await response.text();
      assert.ok(!reply.includes('fixture') && !reply.includes('enc:') && !reply.includes('api_key'));
      if (response.status === 200) assert.equal(reply,'{"success":true}');
      return response.status;
    };
    const count = async () => (await sql('SELECT count(*)::int AS n FROM credential_audit.replacements'))[0].n;
    const snapshots = async () => JSON.stringify(await sql('SELECT * FROM broker_credentials ORDER BY id'));
    const first = async () => (await sql('SELECT * FROM broker_credentials WHERE account_id=1'))[0];
    const initial = await snapshots();
    const body = {api_key:'fixture-key',api_secret:'fixture-secret',access_token:'fixture-token'};
    assert.equal(await request(body),500);
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
    router = loadRouter();
    const { decrypt } = require('../src/utils/crypto');
    for (const malformed of [{},[],{account_id:2,...body},{id:1,...body},{api_secret:null},{api_key:' '},
      {api_key:'x'.repeat(342)},{api_key:'\u00e9'.repeat(171)},{access_token:'x'.repeat(717)}, {refresh_token:'bad'}])
      assert.equal(await request(malformed),400);
    assert.equal(await request(body,1,1,'bad'),400);
    process.env.ENCRYPTION_WRITE_V2 = '0';
    assert.equal(await request(body),500);
    process.env.ENCRYPTION_WRITE_V2 = '1';
    assert.ok((await snapshots()) === initial && await count() === 0);
    console.log('PASS Missing encryption key and malformed input leave no writes');

    assert.equal(await request(body,0),401);
    for (const [actor,id] of [[2,1],[1,2],[1,999],[1,3],[1,4]]) assert.equal(await request(body,actor,id),404);
    await sql('UPDATE users SET suspended=true WHERE id=1');
    assert.equal(await request(body),404);
    await sql('UPDATE users SET suspended=false WHERE id=1');
    assert.ok((await snapshots()) === initial && await count() === 0);
    console.log('PASS Cross-owner and missing-account requests change nothing');

    const identities = async () => JSON.stringify(await sql('SELECT id,user_id FROM accounts ORDER BY id')) +
      JSON.stringify(await sql('SELECT * FROM trades ORDER BY id'));
    const baseline = await identities();
    const key = randomUUID();
    assert.deepEqual((await Promise.all([request(body,1,1,key),request(body,1,1,key)])).sort(),[200,409]);
    const changed = await first();
    for (const field of Object.keys(body))
      assert.ok(changed[field].startsWith('enc:v2:') && decrypt(changed[field],undefined,true) === body[field]);
    assert.ok(await identities() === baseline && changed.id === 1 && changed.account_id === 1);
    console.log('PASS Existing owner replaces credentials with active-key ciphertext and preserves account and trade identities');

    assert.equal(await request({api_key:'fixture-different'},1,1,key),409);
    const receipts = await sql('SELECT * FROM credential_audit.replacements');
    assert.ok(receipts.length === 1 && receipts[0].request_id === key && receipts[0].actor_id === 1 &&
      receipts[0].account_id === 1 && Object.keys(receipts[0]).length === 4 && (await first()).api_key === changed.api_key);
    console.log('PASS Retry produces one redacted audit record and no duplicate account');

    assert.deepEqual(await Promise.all([request({api_secret:'a'.repeat(341)}), request({access_token:'b'.repeat(716)})]),[200,200]);
    const partial = await first();
    assert.ok(partial.api_key === changed.api_key && decrypt(partial.api_secret) === 'a'.repeat(341) &&
      decrypt(partial.access_token) === 'b'.repeat(716) && await count() === 3);
    console.log('PASS Partial update preserves omitted fields and never leaks credentials');

    assert.ok(await otherRows() === untouched);
    assert.equal(await request({access_token:'fixture-only'},2,2),200);
    for (const user of [1,2]) {
      const list = await fetch('http://127.0.0.1:' + server.address().port + '/api/accounts',
        {headers:{authorization:'Bearer ' + generateToken(user)}});
      const reply = await list.text();
      assert.ok(list.status === 200 && !reply.includes('enc:') && !reply.includes('fixture-only'));
      const rows = JSON.parse(reply).data;
      assert.deepEqual(rows.map(a=>[a.id,a.has_credentials]).sort(),user===1 ? [[1,true],[3,false],[4,true]] : [[2,true]]);
    }
    console.log('PASS Other owners stay untouched and token-only and duplicate rows list once');
    const saved = await snapshots();
    await sql('REVOKE INSERT (actor_id,account_id,request_id) ON credential_audit.replacements FROM kay_runtime');
    assert.equal(await request(body),500);
    await sql('GRANT INSERT (actor_id,account_id,request_id) ON credential_audit.replacements TO kay_runtime');
    await sql('REVOKE UPDATE (api_key) ON broker_credentials FROM kay_runtime');
    assert.equal(await request(body),500);
    await sql('GRANT UPDATE (api_key) ON broker_credentials TO kay_runtime');
    assert.ok((await snapshots()) === saved && await count() === 4);
    console.log('PASS Audit failure rolls back the update and update failure rolls back the audit');

    for (const col of ['id','account_id','refresh_token','token_expires_at','created_at','updated_at'])
      await denied('UPDATE public.broker_credentials SET ' + col + '=null WHERE false');
    await denied('DELETE FROM public.broker_credentials WHERE false');
    await denied('SELECT * FROM credential_audit.replacements');
    await denied('UPDATE credential_audit.replacements SET changed_at=now()');
    await denied('DELETE FROM credential_audit.replacements');
    await migrate('.down');
    await denied('INSERT INTO credential_audit.replacements(actor_id,account_id,request_id) VALUES (1,1,gen_random_uuid())');
    for (const col of Object.keys(body)) await denied('UPDATE public.broker_credentials SET '+col+'=null WHERE false');
    await verifyRuntimeSchema(pool);
    assert.ok(await count() === 4 && (await snapshots()) === saved);
    console.log('PASS Runtime may update only approved columns and loses those rights on migration reversal');
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await Promise.all([admin.end(),pool.end()]);
  }
}
check(...process.argv.slice(2)).catch(error => {
  const frame = String(error.stack).match(/credentialReplacementPostgres\.cjs:(\d+)/);
  console.error('FAIL',String(error.code || error.name).replace(/[^A-Z0-9_]/gi,'').slice(0,25),frame?.[1]);
  process.exitCode=1;
});
