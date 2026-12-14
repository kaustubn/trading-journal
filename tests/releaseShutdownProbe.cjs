// Called only by the disposable PostgreSQL release fixture with local credentials.
const uri = new URL(process.env.DATABASE_URL);
if (uri.hostname !== '127.0.0.1' || uri.username !== 'runtime_only' || process.env.NODE_ENV !== 'test' ||
    !/^\d+$/.test(process.env.TJ_FIXTURE_USER || '')) throw Error('Disposable release fixture required');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const compiled = name => require(path.join(process.cwd(), 'dist', name));
const pool = compiled('db').default;
const jobs = compiled('services/alertScheduler').schedulerJobs;
const {deliverOnce} = compiled('services/alertDelivery');
let client;
compiled('services/alertsEngine').tickAll = async () => {
  await deliverOnce(Number(process.env.TJ_FIXTURE_USER), 'graceful-r2c', async () => {
    client.destroy();
    assert.equal(process.listenerCount('SIGTERM'), 1);
    process.emit('SIGTERM'); // Windows exercise of the application's installed handler.
    await delay(100);
    assert.equal(jobs.stopping,true);
    const r=await pool.query("SELECT delivery_outcome FROM alert_log WHERE key='graceful-r2c'");
    assert.equal(r.rows[0].delivery_outcome,'held');
    console.log('owned client disconnected; in-flight acknowledgement awaited');
  });
  return {errors:[]};
};
compiled('index');
(async () => {
  for(let i=0;i<100;i++){
    try {const r=await fetch('http://127.0.0.1:'+process.env.PORT+'/health');if(r.ok){await r.text();break;}} catch {}
    await delay(100);
  }
  client=http.request({host:'127.0.0.1',port:Number(process.env.PORT),path:'/api/alerts/tick',method:'POST',
    headers:{authorization:'Bearer '+process.env.ALERT_SCHEDULER_TOKEN}});
  client.on('error',e=>{if(e.code!=='ECONNRESET')process.exitCode=1;});client.end();
})().catch(()=>{process.exitCode=1;});
