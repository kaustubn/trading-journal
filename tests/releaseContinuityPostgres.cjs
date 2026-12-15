// Use only the private qualification runner's new loopback PostgreSQL cluster.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = new URL(process.env.DATABASE_URL);
assert.equal(config.hostname, '127.0.0.1');
assert.equal(config.username, 'runtime_only');
const expected = path.resolve(process.env.TJ_FIXTURE_DIR);
assert.match(path.basename(path.dirname(expected)), /^pg-r1d-/);
const pool = require('../dist/db').default;
const push = require('../dist/services/pushDestination');
const news = require('../dist/news/live');
const {verifyToken} = require('../dist/middleware/auth');
const outcomes = {};
async function check(name, fn) {
  try { await fn(); outcomes[name] = 'PASS'; }
  catch (e) { outcomes[name] = 'FAIL'; console.log(name, e.code || e.name, String(e.message).slice(0,160)); }
}
async function main() {
  const identity = await pool.query("SELECT current_user AS role, current_database() AS db, current_setting('port') AS port");
  assert.equal(identity.rows[0].role,'runtime_only');
  assert.equal(identity.rows[0].db,'postgres');
  assert.equal(identity.rows[0].port,config.port);
  assert.equal((await pool.query("SELECT value FROM app_kv WHERE key='r2a_fixture_marker'")).rows[0].value,process.env.TJ_FIXTURE_NONCE);
  const owners = (await pool.query("INSERT INTO users(email,password) VALUES ('one@example.test','locked'),('two@example.test','locked') RETURNING id")).rows.map(r=>r.id);
  const [a,b]=owners;
  const acct=(await pool.query("INSERT INTO accounts(user_id,account_name,account_number,broker,timezone,prop_starting_balance,prop_max_drawdown,prop_dd_type,prop_daily_loss_limit,cost_per_trade) VALUES($1,'Fixture','sim','manual','UTC',1000,100,'static',100,6) RETURNING id",[a])).rows[0].id;
  const app=express(); app.use(express.json());
  app.use('/api/alerts', require('../dist/api/alerts').default);
  for (const route of ['accounts','trades','overview','breakdown','coach','import']) app.use('/api',verifyToken,require('../dist/api/'+route).default);
  app.use('/api/strategies',verifyToken,require('../dist/api/strategies').default);
  app.use('/api/analytics',verifyToken,require('../dist/api/analytics').default);
  const server=app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  process.env.PORT=String(server.address().port);
  const api=async (method,url,user,body)=>{
    const token=typeof user==='number'?jwt.sign({userId:user},process.env.JWT_SECRET,{expiresIn:'5m'}):user;
    const r=await fetch(base+url,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});
    const text=await r.text();return {status:r.status,body:r.headers.get('content-type')?.includes('json')?JSON.parse(text):null};
  };
  const device={endpoint:'https://fcm.googleapis.com/wp/r2a-only',keys:{p256dh:'a'.repeat(87),auth:'b'.repeat(22)}};
  const sent=[], telegram=require('../dist/services/telegramService');
  const originalTelegram=telegram.sendTelegram;
  let pushed=0;
  telegram.sendTelegram=async (token,chat)=>{assert.equal(token,'mock');assert.equal(chat,'101');sent.push(chat);};
  const originalSend=push.sendToDevice, originalNews=news.upcoming;
  push.sendToDevice=async()=>{pushed++;throw Error('unexpected push');};
  news.upcoming=async()=>({events:[{utc:new Date(Date.now()+300000).toISOString().slice(0,16)+':00Z',impact:'high',kind:'macro',ny_time:'12:00',title:'Synthetic fixture release'}]});
  try {
    await check('unauthenticated registration refused',async()=>assert.equal((await api('POST','/api/alerts/push/subscribe',null,{subscription:device})).status,401));
    await check('owner cannot register device',async()=>assert.equal((await api('POST','/api/alerts/push/subscribe',a,{subscription:device})).status,503));
    assert.equal((await pool.query('SELECT 1 FROM push_subs')).rowCount,0);
    // Represent a pre-existing device even when registration in an earlier build was disabled.
    await pool.query('INSERT INTO push_subs(user_id,endpoint,p256dh,auth,label) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[a,device.endpoint,device.keys.p256dh,device.keys.auth,'fixture']);
    await pool.query('INSERT INTO alert_settings(user_id,account_id,push_enabled,news,earnings,rules,prop,brief,headlines,bigmove,quiet_on) VALUES($1,$2,true,true,false,false,false,false,false,false,false) ON CONFLICT(user_id) DO UPDATE SET account_id=$2,push_enabled=true,news=true,earnings=false,rules=false,prop=false,brief=false,headlines=false,bigmove=false,quiet_on=false',[a,acct]);
    await check('other owner cannot claim an existing device',async()=>{
      assert.equal((await api('POST','/api/alerts/push/subscribe',b,{subscription:device})).status,503);
      assert.deepEqual((await pool.query('SELECT user_id FROM push_subs WHERE endpoint=$1',[device.endpoint])).rows,[{user_id:a}]);
      assert.equal((await pool.query('SELECT 1 FROM alert_settings WHERE user_id=$1',[b])).rowCount,0);
    });
    process.env.ALERT_TELEGRAM_CHAT_ID='101';
    process.env.ALERT_TELEGRAM_BOT_TOKEN='mock';
    process.env.ALERT_OWNER_ID=String(a);
    process.env.ALERT_PUSH_DEVICE_ID=String((await pool.query('SELECT id FROM push_subs WHERE user_id=$1',[a])).rows[0].id);
    process.env.ALERT_NOT_BEFORE='2026-01-01T00:00:00Z';
    await check('legacy push alone cannot authorize scheduled delivery',async()=>{
      assert.deepEqual(await require('../dist/services/alertsEngine').loadUsers(),[]);
      assert.equal((await require('../dist/services/alertsEngine').tickAll()).users,0);
      assert.equal(pushed+sent.length,0);
    });
    await check('owner consent through settings clears the cached empty audience',async()=>{
      const opted=await api('PUT','/api/alerts/settings',a,{enabled:true,account_id:acct,news:true,
        earnings:false,rules:false,prop:false,brief:false,headlines:false,bigmove:false,quiet_on:false});
      assert.equal(opted.status,200);
      assert.equal(opted.body.settings.enabled,true);
      assert.equal(opted.body.settings.push_enabled,false);
    });
    await check('scheduler rejects user token',async()=>assert.equal((await api('POST','/api/alerts/tick',a)).status,401));
    await check('only configured Telegram chat receives scheduled synthetic alert',async()=>{assert.equal((await api('POST','/api/alerts/tick',process.env.ALERT_SCHEDULER_TOKEN)).status,204);assert.equal(sent.length,1);});
    await check('second tick does not send twice',async()=>{assert.equal((await api('POST','/api/alerts/tick',process.env.ALERT_SCHEDULER_TOKEN)).status,204);assert.equal(sent.length,1);});
    await check('recipient lists remain isolated',async()=>{const reply=await api('GET','/api/alerts/push/devices',b);assert.equal(reply.status,200);assert.equal(reply.body.devices.length,0);});
    const engine=require('../dist/services/alertsEngine');
    const saved=(await engine.loadUsers()).find(u=>u.user_id===a);assert.ok(saved);
    await check('revoked preferences suppress stale delivery',async()=>{await pool.query('UPDATE alert_settings SET news=false WHERE user_id=$1',[a]);await assert.rejects(engine.deliverScheduled(saved,'news',Date.now(),'fixture','',undefined,async()=>assert.fail('transport should stay idle')),e=>e.name==='Error' && /eligibility/.test(e.message));});
    await check('transferred account suppresses stale delivery',async()=>{await pool.query('UPDATE alert_settings SET news=true WHERE user_id=$1',[a]);await pool.query('UPDATE accounts SET user_id=$1 WHERE id=$2',[b,acct]);try{await assert.rejects(engine.deliverScheduled(saved,'news',Date.now(),'fixture','',undefined,async()=>assert.fail('unexpected delivery')),/eligibility/);}finally{await pool.query('UPDATE accounts SET user_id=$1 WHERE id=$2',[a,acct]);}});
    // As entered, scalar 5 has no recorded cost basis. A configured fee is a model, not an observed fee.
    await pool.query("INSERT INTO trades(account_id,broker_trade_id,symbol,entry_time,exit_time,entry_price,exit_price,quantity,pnl) VALUES($1,'fixture-only','NQZ2026',CURRENT_DATE+interval '10 hours',CURRENT_DATE+interval '11 hours',20000,20000.25,1,5)",[acct]);
    const get=async url=>{const r=await api('GET',url,a);assert.equal(r.status,200);return r.body.data;};
    const journal=await get('/api/trades?account_id='+acct), overview=await get('/api/overview/'+acct), stats=await get('/api/analytics/stats/'+acct), prop=await get('/api/accounts/'+acct+'/prop-status');
    const report={journalStored:journal[0]?.pnl,overviewNet:overview.netPnl,overviewAfterModeledCharges:overview.netAfterCharges,analyticsTotal:stats.total_pnl,propNet:prop.netPnl,propToday:prop.todayPnl};
    console.log('SYNTHETIC_RECONCILIATION',JSON.stringify(report));
    await check('stored amount survives',async()=>assert.equal(Number(report.journalStored),5));
    await check('unverified costs never become confirmed net across consumers',async()=>{assert.equal(overview.netPnl,null);assert.equal(stats.total_pnl,null);assert.equal(prop.netPnl,null);});
    // A separate synthetic attempt has an attributable, verified $5 gross / -$1 net close.
    await pool.query("UPDATE users SET plan='pro' WHERE id IN ($1,$2)",[a,b]);
    const id=(await pool.query("INSERT INTO accounts(user_id,account_name,account_number,broker,timezone,currency,prop_starting_balance,prop_max_drawdown,prop_dd_type,prop_daily_loss_limit,day_boundary_hour) VALUES($1,'Reconciled','sim2','manual','UTC','USD',1000,100,'static',1,0) RETURNING id",[a])).rows[0].id;
    const open='2026-12-01T13:00:00.000Z',entry='2026-12-01T14:00:00.000Z',close='2026-12-01T15:00:00.000Z';
    const attempt=(await pool.query("INSERT INTO account_attempts(account_id,seq,status,started_at) VALUES($1,1,'active',$2::timestamp) RETURNING id",[id,open])).rows[0].id;
    process.env.REPORT_ATTEMPT_WINDOWS=JSON.stringify([{ownerId:a,accountId:id,attemptId:attempt,start:open,end:null,source:'fixture',reference:'opening'}]);
    const evidence={source:'manual',contract:'NQZ2026',currency:'USD',priceBasis:'execution',side:'long',grossCents:500,netCents:-100,
      commissionCents:600,exchangeFeeCents:0,closeInstantUtc:close,
      entries:[{price:20000,quantity:1,instantUtc:entry}],exits:[{price:20000.25,quantity:1,instantUtc:close}]};
    await pool.query("INSERT INTO trades(account_id,attempt_id,broker_trade_id,symbol,entry_time,exit_time,entry_price,exit_price,quantity,pnl,financial_evidence) VALUES($1,$2,'manual_v2_fixture','NQZ2026',$3::timestamp,$4::timestamp,20000,20000.25,1,5,$5)",[id,attempt,entry,close,evidence]);
    const selector='?attempt='+attempt;
    await check('exact gross and net on overview, report export, analytics, journal stored amount and account stats',async()=>{
      const overview=await get('/api/overview/'+id+selector),analytics=await get('/api/analytics/stats/'+id+selector),stats=await get('/api/accounts/'+id+'/stats');
      const rows=await get('/api/trades?account_id='+id+'&attempt='+attempt);
      assert.equal(Number(rows[0].pnl),5);assert.equal(overview.grossPnl,5);assert.equal(overview.netPnl,-1);
      assert.equal(overview.charges,6);assert.equal(analytics.total_pnl,'-1.00');assert.equal(stats.total_pnl,'-1.00');
      const r=await fetch(base+'/api/overview/'+id+selector+'&format=csv',{headers:{Authorization:'Bearer '+jwt.sign({userId:a},process.env.JWT_SECRET,{expiresIn:'5m'})}});
      assert.equal(r.status,200);assert.match(await r.text(),/USD,5\.00,-1\.00,dated/);
    });
    await check('Coach weekly cash is reconciled and scoped',async()=>{
      const path='/api/coach/week?account_id='+id+'&attempt='+attempt+'&end=2026-12-01';
      const r=await api('GET',path,a);assert.equal(r.status,200);
      assert.equal(r.body.cash.net.total,-1);assert.equal(r.body.cash.gross.total,5);
      assert.equal(r.body.closed.losses,1);
      assert.ok([403,404].includes((await api('GET',path,b)).status));
    });
    await check('Strategy Lab filtered trade sample uses confirmed outcome',async()=>{
      const row=await pool.query("INSERT INTO strategies(user_id,account_id,name,rules) VALUES($1,$2,'fixture','[]') RETURNING id",[a,id]);
      const path='/api/strategies/'+row.rows[0].id+'/backtest',body={account_id:id,from_date:'2026-12-01',to_date:'2026-12-01'};
      const r=await api('POST',path,a,body);assert.equal(r.status,200);
      assert.equal(r.body.data.total_pnl,-1);assert.equal(r.body.data.losses,1);
      assert.equal((await api('POST',path,b,body)).status,403);
    });
    const testTime=Date.parse('2026-12-01T18:00:00Z');
    const statusAt=()=>require('../dist/services/propStatus').getPropStatus(id,a,attempt,new Date(testTime));
    for (const preset of ['lucid-25k',null]) {
      await check('configured '+(preset||'custom')+' warning without firm attestation',async()=>{
        await pool.query('UPDATE accounts SET prop_preset=$2,prop_dd_type=$3 WHERE id=$1',[id,preset,preset?'eod':'static']);
        const p=await statusAt();assert.equal(p.ruleVersion,null);
        assert.equal(p.lucid,null,'A custom USD 1,000 account must not show the LucidFlex 25K monitor');
        assert.equal(p.configuredRisk.dailyHeadroom,0);assert.equal(p.configuredRisk.label,'Based on your configured rules — unverified.');
        const calls=[];const selected={...(await engine.loadUsers()).find(v=>v.user_id===a),account_id:id,prop:true};
        // The durable event key intentionally deduplicates a renamed preset, so isolate each fixture assertion.
        await pool.query("DELETE FROM alert_log WHERE user_id=$1 AND key LIKE 'configured:%'",[a]);
        await engine.sendPropAlerts(selected,testTime,async(_u,title)=>{calls.push(title);});
        assert.ok(calls.some(v=>v.includes(p.configuredRisk.label)));
      });
    }
    await check('mixed workload with missing configuration reports unavailable without failing the tick',async()=>{
      const other=(await pool.query("INSERT INTO accounts(user_id,account_name,account_number,broker) VALUES($1,'Incomplete','mixed','manual') RETURNING id",[b])).rows[0].id;
      await pool.query("INSERT INTO alert_settings(user_id,account_id,push_enabled,prop,news,earnings,rules,brief,headlines,bigmove) VALUES($1,$2,true,true,false,false,false,false,false,false) ON CONFLICT(user_id) DO UPDATE SET account_id=excluded.account_id,push_enabled=true,prop=true,news=false,earnings=false,rules=false,brief=false,headlines=false,bigmove=false",[b,other]);
      const secondDevice={...device,endpoint:device.endpoint.replace(/[^/]+$/,'SecondFixtureDevice')};
      assert.equal((await api('POST','/api/alerts/push/subscribe',b,{subscription:secondDevice})).status,503);
      await pool.query('UPDATE alert_settings SET account_id=$2,prop=true,news=false WHERE user_id=$1',[a,id]);
      assert.deepEqual((await engine.loadUsers()).filter(u=>u.prop).map(u=>u.user_id),[a]);
      const pp=await require('../dist/services/propStatus').getPropStatus(other,b,undefined,new Date(testTime));
      assert.equal(pp.configuredRisk.dailyHeadroom,null);assert.ok(pp.configuredRisk.reason);
      const selected=(await engine.loadUsers()).find(v=>v.user_id===a);
      assert.deepEqual(await engine.sendPropAlerts({...selected,user_id:b,account_id:other,prop:true},testTime),[]);
      assert.deepEqual((await engine.tickAll(testTime)).errors,[]);
      await pool.query("INSERT INTO alert_log(user_id,key,attempt_count) VALUES($1,'fixture-uncertain',1)",[a]);
      assert.equal((await api('GET','/api/alerts/settings',a)).body.settings.unconfirmedDeliveries,1);
      assert.equal((await api('GET','/api/alerts/settings',b)).body.settings.unconfirmedDeliveries,0);
    });
    const rules=require('../dist/services/propRuleBinding');
    const originalBinding=rules.resolvePropRule;
    // This rule exists only inside the test. No runtime resolver or real firm terms are modified.
    const fixed=Date.parse('2026-12-01T18:00:00.000Z');
    rules.resolvePropRule=(owner,account,run)=>owner===a && account===id && run===attempt ? {
      version:'test-only',source:'synthetic',currency:'USD',timezone:'UTC',boundaryHour:0,startingBalance:1000,maxDrawdown:100,
      dailyLossLimit:1,ddType:'static',basis:'realized-close',equality:'touch',from:'2026-12-01',through:'2026-12-01',completeThrough:new Date(fixed).toISOString()
    }:null;
    try {
      await pool.query('UPDATE alert_settings SET account_id=$2,prop=true,news=false WHERE user_id=$1',[a,id]);
      const u=(await engine.loadUsers()).find(v=>v.user_id===a);
      await check('qualifying daily loss at equality reaches only the bound chat once',async()=>{
        const {getPropStatus}=require('../dist/services/propStatus');
        const p=await getPropStatus(id,a,attempt,new Date(fixed));
        assert.deepEqual([p.todayPnl,p.dailyHeadroom,p.dailyState],[-1,0,'confirmed_breach']);
        const start=sent.length;await engine.tickUser(u,fixed);await engine.tickUser(u,fixed);
        assert.equal(sent.length,start+1); assert.equal(sent.at(-1),'101');
      });
      await check('both low-headroom warnings reach the owned mock exactly once',async()=>{
        const bound=rules.resolvePropRule;
        await pool.query('UPDATE accounts SET prop_max_drawdown=1.25,prop_daily_loss_limit=1.25 WHERE id=$1',[id]);
        rules.resolvePropRule=(...args)=>{const r=bound(...args);return r?{...r,version:'test-warning',maxDrawdown:1.25,dailyLossLimit:1.25}:null;};
        try {
          const p=await require('../dist/services/propStatus').getPropStatus(id,a,attempt,new Date(fixed));
          assert.deepEqual([p.drawdownHeadroom,p.dailyHeadroom,p.drawdownState,p.dailyState],[0.25,0.25,'confirmed_no_breach','confirmed_no_breach']);
          const n=sent.length;await engine.tickUser(u,fixed);await engine.tickUser(u,fixed);
          assert.equal(sent.length,n+2);assert.ok(sent.slice(n).every(chat=>chat==='101'));
          const rows=await pool.query("SELECT key,delivery_outcome FROM alert_log WHERE user_id=$1 AND key LIKE '%test-warning%'",[a]);
          assert.equal(rows.rowCount,2);assert.ok(rows.rows.every(row=>row.delivery_outcome==='accepted'));
          assert.ok(rows.rows.some(row=>row.key.includes('floor-warning')));assert.ok(rows.rows.some(row=>row.key.includes('daily-warning')));
        } finally {rules.resolvePropRule=bound;await pool.query('UPDATE accounts SET prop_max_drawdown=100,prop_daily_loss_limit=1 WHERE id=$1',[id]);}
      });
      await check('historical floor breach remains detectable after recovery',async()=>{
        const add=async (suffix,at,gross)=>{const exitPrice=20000+gross/2000;const e={...evidence,exits:[{price:exitPrice,quantity:1,instantUtc:at}],grossCents:gross,netCents:gross,commissionCents:0,closeInstantUtc:at};
          await pool.query("INSERT INTO trades(account_id,attempt_id,broker_trade_id,symbol,entry_time,exit_time,entry_price,exit_price,quantity,pnl,financial_evidence) VALUES($1,$2,$3,'NQZ2026',$8::timestamp,$4::timestamp,20000,$7,1,$5,$6)",[id,attempt,'manual_v2_'+suffix,at,gross/100,e,exitPrice,entry]);};
        await add('loss','2026-12-01T16:00:00.000Z',-11000);await add('recovery','2026-12-01T17:00:00.000Z',12000);
        const p=await require('../dist/services/propStatus').getPropStatus(id,a,attempt,new Date(fixed));
        assert.equal(p.historicalBreachDay,'2026-12-01');assert.equal(p.drawdownState,'confirmed_breach');
        const start=sent.length;await engine.tickUser(u,fixed);await engine.tickUser(u,fixed);
        assert.equal(sent.length,start+1);
      });
      await check('missing account timezone leaves discipline day unavailable',async()=>{
        await pool.query('UPDATE accounts SET timezone=NULL WHERE id=$1',[id]);
        const result=await require('../dist/services/habitsData').violations(a,id,1,null,new Date(fixed));
        assert.deepEqual([result.today,result.complete],[null,false]);
      });
    } finally {rules.resolvePropRule=originalBinding;}
    await require('./missionOnePostgres.cjs')({pool,api,a,b,acct,device,sent,check});
    await check('all legacy push transports remained idle',async()=>assert.equal(pushed,0));
  } finally {
    telegram.sendTelegram=originalTelegram;
    push.sendToDevice=originalSend;news.upcoming=originalNews;
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
}
main().then(()=>{console.log('R2A_CHECKS',JSON.stringify(outcomes));if(Object.values(outcomes).includes('FAIL'))process.exitCode=1;}).catch(e=>{console.error('Fixture stopped:',e.code||e.name,String(e.message).slice(0,200));process.exitCode=1;}).finally(()=>pool.end());
