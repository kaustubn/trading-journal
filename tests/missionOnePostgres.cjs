'use strict';
const assert = require('node:assert/strict');
module.exports=async function({pool,api,a,b,check,sent}){
  const row=async (sql,args=[]) => (await pool.query(sql,args)).rows[0];
  const fixture=async name=>(await row("INSERT INTO accounts(user_id,account_name,account_number,broker,currency,timezone) VALUES($1,$2,$2,'manual','USD','UTC') RETURNING id",[a,name])).id;
  const csv='Symbol,Entry Time,Exit Time,Side,Entry Price,Exit Price,Quantity,Commission,Exchange Fee,Currency\nMNQH2027,2026-12-14T15:00:00Z,2026-12-14T15:02:00Z,LONG,21000,21001,1,0.75,0.25,USD';
  const send=(account_id,preview,previewToken,text=csv,user=a)=>api('POST','/api/import/csv',user,{account_id,csv:text,preview,previewToken});
  const counts=async id=>Number((await row("SELECT count(*) FROM trades WHERE account_id=$1",[id])).count);
  await check('M1 empty Trade Log with no rows does not report a unitless zero',async()=>{
    const id=await fixture('empty');
    const log=await api('GET','/api/trades?account_id='+id+'&page=0&basis=net',a);
    assert.equal(log.status,200);
    assert.equal(log.body.data.length,0);
    assert.equal(log.body.totals.net_pnl,null);
  });
  await check('M1 requires an account-bound read-only preview',async()=>{
    const id=await fixture('no-preview');
    assert.equal((await send(id,false)).status,409);
    assert.equal(await counts(id),0);
  });
  await check('M1 verified preview, concurrent duplicate and preserved history',async()=>{
    const id=await fixture('roundtrip');
    const before=await row("SELECT count(*)::int AS n FROM trades");
    const p=await send(id,true);
    assert.equal(p.status,200);assert.ok(p.body.previewToken);
    assert.equal(await counts(id),0);
    assert.equal((await send(id,false,p.body.previewToken,csv,b)).status,403);
    assert.equal((await send(id,false,p.body.previewToken,csv.replace('21001','21002'))).status,409);
    assert.equal(await counts(id),0);
    const pair=await Promise.all([send(id,false,p.body.previewToken),send(id,false,p.body.previewToken)]);
    assert.deepEqual(pair.map(x=>x.status),[200,200]);
    assert.deepEqual(pair.map(x=>x.body.inserted).sort(),[0,1]);
    const first=await row('SELECT * FROM trades WHERE account_id=$1',[id]);
    const repeat=await send(id,true);
    assert.equal(repeat.body.newTrades,0);
    assert.equal((await send(id,false,repeat.body.previewToken)).body.inserted,0);
    assert.deepEqual(await row('SELECT * FROM trades WHERE account_id=$1',[id]),first);
    assert.equal((await row('SELECT count(*)::int AS n FROM trades')).n,before.n+1);
    assert.equal(first.financial_evidence.grossCents,200);assert.equal(first.financial_evidence.netCents,100);
    const log=await api('GET','/api/trades?account_id='+id+'&page=0&basis=net',a);
    assert.equal(log.body.data[0].net_pnl,1);
    assert.equal(log.body.totals.net_pnl,1);
    assert.equal((await api('GET','/api/trades?account_id='+id+'&page=0&basis=net',b)).status,404);
  });
  await check('M1 MNQ rollover contract reconciles log, dashboard, report and risk in cents',async()=>{
    const id=await fixture('roll-contract');
    const get=async url=>{const r=await api('GET',url,a);assert.equal(r.status,200);return r.body;};
    const p=await send(id,true);
    assert.equal(p.body.newValuation.net_pnl,1);
    assert.equal((await send(id,false,p.body.previewToken)).body.inserted,1);
    await pool.query('UPDATE trades SET stop_loss=20999 WHERE account_id=$1',[id]);
    const log=await get('/api/trades?account_id='+id+'&page=0&basis=net');
    const dash=await get('/api/daily-summary?account_id='+id+'&year=2026&month=12');
    const report=await get('/api/overview/'+id);
    assert.equal(dash.data.length,1);
    assert.equal(dash.data[0].trade_date,'2026-12-14');
    assert.equal(dash.data[0].daily_pnl,1);
    assert.equal(log.totals.net_pnl,1);
    assert.equal(log.data[0].net_r,0.5);
    const table=await get('/api/trades?account_id='+id+'&page=0&basis=net&view=table');
    assert.deepEqual(table.totals,log.totals);
    const {broker_trade_id,recorded_pnl,gross_pnl,attempt_id,...shown}=log.data[0];
    const {unpackTradePage}=require('../dist/shared/tradeLog');
    assert.deepEqual(table.data.net_pnl,[1]);
    assert.deepEqual(unpackTradePage(table.data),[shown]);
    assert.deepEqual(unpackTradePage(log.data),log.data);
    assert.equal((await api('GET','/api/trades?account_id='+id+'&page=0&basis=net&view=table',b)).status,404);
    const filtered=await get('/api/trades?account_id='+id+'&page=0&basis=net&view=table&q=MNQ');
    assert.deepEqual(filtered.data,table.data);
    assert.deepEqual(unpackTradePage((await get('/api/trades?account_id='+id+'&page=0&basis=net&view=table&q=no-match')).data),[]);
    assert.deepEqual((await get('/api/trades?account_id='+id+'&page=0&basis=net')).data,log.data);
    assert.equal(report.data.netPnl,1);
    assert.equal(report.data.avgR,0.5);
    assert.equal(report.data.charges,1);
    assert.equal(report.data.currency,'USD');
  });
  await check('M1 broker execution export: partial exits, no guessed fees, exact retries',async()=>{
    const id=await fixture('broker-file');
    const fills=['Symbol,Side,Status,Fill Price,Fill Time,Quantity',
      'MNQZ2026,Buy,Filled,21000,2026-12-14T15:00:00Z,2',
      'MNQZ2026,Sell,Filled,21001,2026-12-14T15:02:00Z,1',
      'MNQZ2026,Sell,Filled,21002,2026-12-14T15:04:00Z,1'].join('\n');
    for (const expected of [1,0]){
      const p=await send(id,true,null,fills);
      assert.equal(p.status,200);
      assert.equal(p.body.newTrades,expected);
      assert.equal(p.body.fileValuation.gross_pnl,6);
      assert.equal(p.body.fileValuation.net_pnl,null);
      const r=await send(id,false,p.body.previewToken,fills);
      assert.equal(r.body.inserted,expected);
      assert.equal(await counts(id),1);
    }
  });
  await check('M1 broker fill fees in settlement currency count once',async()=>{
    const id=await fixture('broker-charges');
    const fills=['Symbol,Side,Status,Fill Price,Fill Time,Quantity,Commission,Exchange Fee,Currency',
      'MNQZ2026,Buy,Filled,21000,2026-12-14T15:00:00Z,2,0.50,0.10,USD',
      'MNQZ2026,Sell,Filled,21001,2026-12-14T15:02:00Z,1,0.25,0.05,USD',
      'MNQZ2026,Sell,Filled,21002,2026-12-14T15:04:00Z,1,0.25,0.05,USD'].join('\n');
    const p=await send(id,true,null,fills);
    assert.equal(p.body.fileValuation.gross_pnl,6);
    assert.equal(p.body.fileValuation.net_pnl,4.8);
    assert.equal((await send(id,false,p.body.previewToken,fills)).body.inserted,1);
    assert.equal((await send(id,false,p.body.previewToken,fills)).body.inserted,0);
    assert.equal((await api('GET','/api/overview/'+id,a)).body.data.netPnl,4.8);
    assert.equal((await send(id,true,null,fills.replace(',USD',',CAD'))).body.fileValuation.net_pnl,null);
  });
  await check('M1 stale preview does not silently add previously skipped rows',async()=>{
    const id=await fixture('stale-preview');
    const p=await send(id,true);
    assert.equal((await send(id,false,p.body.previewToken)).body.inserted,1);
    const none=await send(id,true);
    assert.equal(none.body.newTrades,0);
    // Simulate a concurrent edit to the synthetic record's import identity.
    await pool.query("UPDATE trades SET broker_trade_id='modified_fixture' WHERE account_id=$1",[id]);
    assert.equal((await send(id,false,none.body.previewToken)).status,409);
    assert.equal(await counts(id),1);
  });
  await check('M1 Lucid limits use scoped net closes and reach one pinned Telegram chat only',async()=>{
    const id=await fixture('scoped');
    await pool.query(`UPDATE accounts SET prop_preset='lucid-25k',prop_starting_balance=25000,prop_profit_target=1250,
      prop_max_drawdown=1000,prop_lock_trigger=26100,prop_lock_floor=25100,prop_dd_type='eod',prop_lock_at_start=false,
      prop_consistency_pct=50,prop_daily_loss_limit=400 WHERE id=$1`,[id]);
    const loss=csv.replace('21001','20850');
    const p=await send(id,true,null,loss);
    assert.equal(p.body.newValuation.net_pnl,-301);
    assert.equal((await send(id,false,p.body.previewToken,loss)).body.inserted,1);
    const now=Date.parse('2026-12-14T16:00:00Z');
    const {getPropStatus}=require('../dist/services/propStatus');
    const state=await getPropStatus(id,a,undefined,new Date(now));
    assert.equal(state.lucid.dailyRoom,99);
    assert.equal(state.lucid.buffer,699);
    assert.equal(state.lucid.warnings[0].kind,'daily');
    assert.equal(await getPropStatus(id,b,undefined,new Date(now)),null);
    await pool.query('UPDATE alert_settings SET account_id=$1,prop=true,push_enabled=true WHERE user_id=$2',[id,a]);
    const {loadUsers,sendPropAlerts}=require('../dist/services/alertsEngine');
    const user=(await loadUsers(a))[0];
    const old=sent.length;
    await pool.query("INSERT INTO push_subs(user_id,endpoint,p256dh,auth,label) VALUES($1,$2,$3,$4,'other device')",[a,'https://fcm.googleapis.com/wp/not-pinned','a'.repeat(87),'b'.repeat(22)]);
    await Promise.all([sendPropAlerts(user,now),sendPropAlerts(user,now)]);
    await sendPropAlerts(user,now);
    assert.equal(sent.length-old,1);
    assert.equal(sent[old],'101');
  });
  await check('M1 unavailable Lucid monitor never substitutes generic headroom warnings',async()=>{
    const id=(await row("SELECT id FROM accounts WHERE user_id=$1 AND account_name='scoped'",[a])).id;
    const now=Date.parse('2026-12-14T16:00:00Z');
    const {getPropStatus}=require('../dist/services/propStatus');
    const {loadUsers,sendPropAlerts}=require('../dist/services/alertsEngine');
    const user=(await loadUsers(a))[0];
    await pool.query('UPDATE accounts SET prop_consistency_pct=45 WHERE id=$1',[id]);
    try {
      const state=await getPropStatus(id,a,undefined,new Date(now));
      assert.equal(state.lucid.day,null);
      assert.equal(state.configuredRisk.dailyHeadroom,99);
      let called=0;
      const keys=await sendPropAlerts(user,now,async()=>{called++});
      assert.equal(called,0,'must not substitute configured-risk alerts');
      assert.deepEqual(keys,[]);
    } finally { await pool.query('UPDATE accounts SET prop_consistency_pct=50 WHERE id=$1',[id]); }
  });
  await check('M1 unbound legacy Telegram preference permits opt-out and does not authorize a new destination',async()=>{
    const route='/api/alerts/settings';
    await pool.query("UPDATE alert_settings SET enabled=true,telegram_chat='201' WHERE user_id=$1",[b]);
    try {
      const read=await api('GET',route,b);
      assert.equal(read.status,200);
      const changed=await api('PUT',route,b,{...read.body.settings,push_enabled:false,lead_min:20});
      assert.equal(changed.status,200,'legacy account can still opt out');
      assert.equal(read.body.settings.enabled,false);
      assert.equal(changed.body.settings.enabled,false);
      assert.equal(changed.body.settings.push_enabled,false);
      assert.equal(changed.body.settings.lead_min,20);
      assert.equal((await api('PUT',route,b,{enabled:true})).status,403);
      const stored=await row('SELECT enabled,telegram_chat FROM alert_settings WHERE user_id=$1',[b]);
      assert.equal(stored.enabled,false);assert.equal(stored.telegram_chat,'201');
    } finally { await pool.query("UPDATE alert_settings SET enabled=false,push_enabled=true WHERE user_id=$1",[b]); }
  });
  await check('M1 private Telegram settings reject overrides and foreign users before writes',async()=>{
    const route='/api/alerts/settings';
    const before=await row('SELECT * FROM alert_settings WHERE user_id=$1',[b]);
    const device=process.env.ALERT_PUSH_DEVICE_ID;
    const prevChat=process.env.ALERT_TELEGRAM_CHAT_ID, prevBot=process.env.ALERT_TELEGRAM_BOT_TOKEN;
    process.env.ALERT_TELEGRAM_CHAT_ID='101'; process.env.ALERT_TELEGRAM_BOT_TOKEN='mock';
    delete process.env.ALERT_PUSH_DEVICE_ID;
    try {
      assert.equal((await api('PUT',route,b,{enabled:true})).status,403);
      assert.deepEqual(await row('SELECT * FROM alert_settings WHERE user_id=$1',[b]),before);
      assert.equal((await api('PUT',route,a,{enabled:true,chat:'202'})).status,403);
      assert.equal((await api('PUT',route,a,{enabled:true,token:'alternate'})).status,403);
      const opted=await api('PUT',route,a,{enabled:true,news:true});
      assert.equal(opted.status,200);
      assert.equal(opted.body.settings.telegramReady,true);
      assert.equal('chat' in opted.body.settings,false);
      assert.equal('token' in opted.body.settings,false);
      const {loadUsers,deliverScheduled}=require('../dist/services/alertsEngine');
      const owner=(await loadUsers(a))[0];
      assert.equal(owner.tg,true);
      let n=0;
      await deliverScheduled({...owner,push:false},'test',Date.now(),'mock','',undefined,async u=>{assert.equal(u.chat,'101');n++});
      await assert.rejects(deliverScheduled({...owner,push:false,chat:'202'},'test',Date.now(),'mock','',undefined,async()=>{n++}));
      assert.equal(n,1);
    } finally {
      process.env.ALERT_PUSH_DEVICE_ID=device;
      process.env.ALERT_TELEGRAM_CHAT_ID=prevChat;process.env.ALERT_TELEGRAM_BOT_TOKEN=prevBot;
    }
  });
  await check('M1 fail closed on missing recipient binding',async()=>{
    const {loadUsers,tickAll}=require('../dist/services/alertsEngine');
    const count=sent.length;
    const engine=require('../dist/services/alertsEngine');
    const other=(await loadUsers()).find(x=>x.user_id===b);
    assert.equal(other,undefined);
    const user=(await loadUsers()).find(x=>x.user_id===a);
    assert.ok(user);
    await assert.rejects(engine.deliver({...user,user_id:b},'synthetic',''));
    await assert.rejects(engine.deliver({...user,tg:true,chat:'-500',token:'mock'},'synthetic',''));
    delete process.env.ALERT_OWNER_ID;
    assert.deepEqual(await loadUsers(),[]);
    await assert.rejects(engine.deliver(user,'synthetic',''));
    assert.equal((await tickAll()).users,0);
    assert.equal(sent.length,count);
  });
};
