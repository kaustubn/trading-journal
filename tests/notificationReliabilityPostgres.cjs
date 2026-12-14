const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const appPool = require('../src/db').default;
const { deliverOnce, DeliveryRejected, DeliverySuppressed } = require('../src/services/alertDelivery');
Object.assign(process.env,{ALERT_OWNER_ID:'1',ALERT_NOT_BEFORE:'2026-01-01T00:00:00Z',ALERT_TELEGRAM_CHAT_ID:'101',ALERT_TELEGRAM_BOT_TOKEN:'mock'});
const { deliverScheduled } = require('../src/services/alertsEngine');
const { runMigrations } = require('../src/db/migrations');
const migration = {id:'020_alert_delivery',sql:fs.readFileSync(path.join(__dirname,'../src/db/migrations/020_alert_delivery.sql'),'utf8')};

function fixture() {
  const role = process.env.TJ_FIXTURE_ROLE;
  assert.match(role,/^fixture_[a-f0-9]{16}$/);
  return new Pool({host:'127.0.0.1',port:Number(process.env.TJ_FIXTURE_PORT),user:role,database:'postgres',ssl:false});
}

if (process.argv[2] === 'interrupted-worker') {
  const db = fixture();
  appPool.query = db.query.bind(db);
  // Pause after transport submission but before any acknowledgement or DB finalization.
  deliverOnce(1,'interrupted',async () => {
    process.send('mock-submitted');
    await new Promise(() => {});
  }).catch(() => process.exit(2));
} else if (process.argv[2] === 'restarted-worker') {
  const db = fixture();
  appPool.query = db.query.bind(db);
  (async () => {
    const sent = await deliverOnce(1,'interrupted',async () => assert.fail('duplicate after restart'));
    assert.equal(sent,false);
    await db.end();
    process.disconnect();
  })().catch(() => process.exit(2));
} else test('durable notification outcomes, ownership and forward-compatible rollback', async t => {
  const db = fixture();
  const client = await db.connect();
  t.after(async () => { client.release(); await db.end(); });
  const me = (await client.query("SELECT current_user AS who,current_setting('data_directory') AS dir")).rows[0];
  assert.equal(me.who,process.env.TJ_FIXTURE_ROLE);
  assert.equal(path.resolve(me.dir),path.resolve(process.env.TJ_FIXTURE_DIR));
  t.mock.method(appPool,'query',db.query.bind(db));
  t.mock.method(appPool,'connect',db.connect.bind(db));
  await client.query(`CREATE TABLE alert_log(user_id int,key varchar(200),sent_at timestamptz DEFAULT now(),PRIMARY KEY(user_id,key));
    INSERT INTO alert_log VALUES (1,'legacy','2001-01-01T00:00:00Z');
    CREATE TABLE accounts(id int primary key,user_id int);
    CREATE TABLE alert_settings(user_id int primary key,account_id int,enabled boolean,telegram_token text,telegram_chat text,
      rules boolean,news boolean,push_enabled boolean,quiet_on boolean,quiet_from text,quiet_to text,quiet_tz text);
    INSERT INTO accounts VALUES(10,1),(20,2);
    INSERT INTO alert_settings VALUES(1,10,true,'mock','101',true,true,false,true,'22:00','05:00','America/New_York');`);
  const row = async key => (await db.query('SELECT * FROM alert_log WHERE user_id=1 AND key=$1',[key])).rows[0];
  const never = async () => assert.fail('unexpected mock transport submission');

  await t.test('transactional migration failure preserves historical rows; repeat applies once', async () => {
    await assert.rejects(runMigrations(client,[{...migration,sql:migration.sql+' SELECT 1/0;'}]));
    assert.equal((await row('legacy')).delivery_outcome,undefined);
    assert.deepEqual(await runMigrations(client,[migration]),[migration.id]);
    assert.deepEqual(await runMigrations(client,[migration]),[]);
    const old=await row('legacy');
    assert.equal(old.sent_at.toISOString(),'2001-01-01T00:00:00.000Z');
    assert.equal(old.delivery_outcome,'held'); assert.equal(old.attempt_count,0);
    assert.equal(await deliverOnce(1,'legacy',never),false);
  });

  await t.test('simultaneous workers submit once per owner and event',async () => {
    let submits=0;
    const send=async () => { submits++; };
    const results=await Promise.all(Array.from({length:12},()=>deliverOnce(1,'shared',send)));
    assert.equal(results.filter(Boolean).length,1); assert.equal(submits,1);
    assert.equal(await deliverOnce(2,'shared',send),true); assert.equal(submits,2);
    assert.equal((await row('shared')).delivery_outcome,'accepted');
  });

  await t.test('lost worker after submission holds key across fresh processes and connections',async () => {
    const child=fork(__filename,['interrupted-worker'],{execArgv:['--require',process.env.TJ_FIXTURE_GUARD,'--require','ts-node/register'],stdio:['ignore','ignore','inherit','ipc']});
    const exited=once(child,'exit');
    try {
      const result=await Promise.race([once(child,'message'),exited]);
      assert.equal(result[0],'mock-submitted');
    } finally { child.kill(); await exited; }
    const restarted=fork(__filename,['restarted-worker'],{execArgv:['--require',process.env.TJ_FIXTURE_GUARD,'--require','ts-node/register'],stdio:['ignore','ignore','inherit','ipc']});
    assert.equal((await once(restarted,'exit'))[0],0);
    assert.equal(await deliverOnce(1,'interrupted',never),false);
    const held=await row('interrupted'); assert.equal(held.delivery_outcome,'held'); assert.equal(held.attempt_count,1);
  });

  await t.test('only confirmed refusals retry, after backoff, up to three submissions',async () => {
    let submits=0;
    const refuse=async()=>{ submits++; throw new DeliveryRejected('synthetic refusal',120); };
    for (let i=1;i<=3;i++) {
      const results=await Promise.allSettled(Array.from({length:5},()=>deliverOnce(1,'rate',refuse)));
      assert.equal(results.filter(r=>r.status==='rejected').length,1); assert.equal(submits,i);
      const state=await row('rate');
      assert.equal(state.attempt_count,i);assert.equal(state.delivery_outcome,i===3?'rejected':'retryable');
      assert.equal(await deliverOnce(1,'rate',never),false);
      if(i<3) {
        assert.ok((await db.query("SELECT retry_after > clock_timestamp()+interval '110 seconds' AS waiting FROM alert_log WHERE key='rate'")).rows[0].waiting);
        await db.query("UPDATE alert_log SET retry_after=clock_timestamp()-interval '1 second' WHERE key='rate'");
      }
    }
    await assert.rejects(deliverOnce(1,'lost',async()=>{throw Error('lost acknowledgement');}));
    assert.equal(await deliverOnce(1,'lost',never),false);
    await assert.rejects(deliverOnce(1,'denied',async()=>{throw new DeliveryRejected();}));
    assert.equal((await row('denied')).delivery_outcome,'rejected');
  });

  await t.test('temporary contention before transport is retryable; loss after submission is held',async () => {
    const user={user_id:1,account_id:10,tg:true,token:'mock',chat:'101'};
    let calls=0;
    const send=()=>deliverScheduled(user,'rules',Date.now(),'mock','',undefined,async()=>{calls++;});
    await client.query('BEGIN');
    try {
      await client.query('SELECT 1 FROM alert_settings WHERE user_id=1 FOR UPDATE');
      await assert.rejects(deliverOnce(1,'lock-delay',send),DeliveryRejected);
    } finally {await client.query('ROLLBACK');}
    assert.equal(calls,0);assert.equal((await row('lock-delay')).delivery_outcome,'retryable');
    await client.query("UPDATE alert_log SET retry_after=clock_timestamp() WHERE key='lock-delay'");
    assert.equal(await deliverOnce(1,'lock-delay',send),true);assert.equal(calls,1);
    await assert.rejects(deliverOnce(1,'post-submit',()=>deliverScheduled(user,'rules',Date.now(),'mock','',undefined,async()=>{
      throw Error('mock disconnected after submission');
    })));
    assert.equal((await row('post-submit')).delivery_outcome,'held');
  });

  await t.test('news and rule assessment failures cannot starve a confirmed prop alert',async sub => {
    const {tickUser}=require('../src/services/alertsEngine');
    sub.mock.method(require('../src/news/live'),'upcoming',async()=>{throw Error('mock feed unavailable');});
    const rules=sub.mock.method(require('../src/services/habitsData'),'violations',async()=>{throw Error('mock assessment unavailable');});
    let firmToday='2026-12-01';
    sub.mock.method(require('../src/services/propStatus'),'getPropStatus',async()=>({configured:true,currentRuleApplicable:true,ruleVersion:'v1',attemptId:9,firmToday,
      drawdownState:'confirmed_breach',historicalBreachDay:'2026-12-01'}));
    const sent=[];
    const user={user_id:1,account_id:10,news:true,rules:true,prop:true,lead_min:15};
    await assert.rejects(tickUser(user,Date.now(),async(_user,_title,_body,key)=>{sent.push(key);}));
    assert.equal(rules.mock.callCount(),1);
    let failures=0;
    assert.deepEqual(await tickUser(user,Date.now(),async()=>assert.fail('duplicate submission'),()=>{failures++;}),[]);
    assert.equal(failures,2);
    assert.deepEqual(sent,['standing:10:9:v1:floor:2026-12-01']);
    firmToday='2026-12-02';
    const {sendPropAlerts}=require('../src/services/alertsEngine');
    assert.deepEqual(await sendPropAlerts({...user,account_id:11},Date.now(),async()=>{sent.push('stale');}),[]);
    assert.equal(sent.length,1);
  });
  await t.test('permissions, quiet window, recipient changes and ownership are checked at send time',async () => {
    const u={user_id:1,account_id:10,tg:true,push:false,token:'mock',chat:'101'};
    const at=Date.parse('2026-11-01T05:30:00Z'); // repeated 01:30, New York
    const send=(cat,callback,clock=at)=>deliverScheduled(u,cat,clock,'mock','',undefined,callback);
    for(const clock of [at,at+3600000]) await assert.rejects(send('news',never,clock),DeliverySuppressed);
    await send('rules',async recipient=>{
      assert.equal(recipient.user_id,1);assert.equal(recipient.chat,'101');
      // A separate backend cannot transfer or revoke until delivery completes.
      for(const statement of ['UPDATE accounts SET user_id=2 WHERE id=10','UPDATE alert_settings SET enabled=false WHERE user_id=1']) {
        await client.query('BEGIN');await client.query("SET LOCAL lock_timeout='90ms'");
        try { await assert.rejects(client.query(statement),{code:'55P03'}); } finally { await client.query('ROLLBACK'); }
      }
    });
    await db.query('UPDATE accounts SET user_id=2 WHERE id=10');await assert.rejects(send('rules',never),DeliverySuppressed);
    await db.query("UPDATE accounts SET user_id=1 WHERE id=10; UPDATE alert_settings SET telegram_chat='202'");
    await assert.rejects(send('rules',never),DeliverySuppressed);
    await db.query("UPDATE alert_settings SET telegram_chat='101', enabled=false");
    assert.equal(await deliverOnce(1,'revoked',()=>send('rules',never)),false);
    assert.equal((await row('revoked')).delivery_outcome,'suppressed');
  });

  await t.test('rollback drains scheduler and keeps all reservations and outcomes',async () => {
    const live=await db.connect();
    try {
      await live.query('BEGIN'); await live.query('SELECT pg_advisory_xact_lock(723401,1)');
      await client.query('BEGIN');
      assert.equal((await client.query('SELECT pg_try_advisory_xact_lock(723401,1) AS drained')).rows[0].drained,false);
      await client.query('ROLLBACK'); await live.query('COMMIT');
      await client.query('BEGIN');
      assert.equal((await client.query('SELECT pg_try_advisory_xact_lock(723401,1) AS drained')).rows[0].drained,true);
      // Schema-preserving app rollback with scheduling disabled. Verify the old INSERT contract.
      for(const key of ['legacy','interrupted','lost','shared','rate']) {
        assert.equal((await client.query('INSERT INTO alert_log(user_id,key) VALUES(1,$1) ON CONFLICT DO NOTHING RETURNING key',[key])).rowCount,0);
      }
      await client.query('COMMIT');
      assert.equal((await row('interrupted')).delivery_outcome,'held');
      assert.equal((await row('shared')).delivery_outcome,'accepted');
    } finally { await live.query('ROLLBACK'); live.release(); }
  });
});
