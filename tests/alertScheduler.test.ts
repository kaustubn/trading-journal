import { generateToken } from '../src/middleware/auth';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, Response } from 'express';
import pool from '../src/db';
import router from '../src/api/alerts';
import { schedulerHandler, schedulerLifecycle } from '../src/services/alertScheduler';

const token = 'a'.repeat(64); // synthetic test credential
const req = (header: string) => ({ get: () => header }) as unknown as Request;
function response() {
  return { code: 0, body: undefined as unknown,
    set() { return this; }, status(code: number) { this.code = code; return this; },
    json(body: unknown) { this.body = body; return this; },
    end() { return this; }, sendStatus(code: number) { this.code = code; return this; } };
}
async function invoke(handler: ReturnType<typeof schedulerHandler>, header = 'Bearer ' + token) {
  const res = response(); await handler(req(header), res as unknown as Response); return res.code;
}
test('only POST can dispatch a scheduler tick; missing or incorrect service credentials do no work', async t => {
  const routes = router.stack.filter(l => l.route?.path === '/tick');
  assert.equal(routes.length, 1);
  assert.deepEqual(routes[0].route!.stack.map(l => (l as any).method), ['post']);
  const connect = t.mock.method(pool, 'connect', () => { throw Error('unexpected access'); });
  const run = t.mock.fn(async () => ({ errors: [] }));
  const handler = schedulerHandler(run);
  const old = process.env.ALERT_SCHEDULER_TOKEN;
  t.after(() => { if (old === undefined) delete process.env.ALERT_SCHEDULER_TOKEN; else process.env.ALERT_SCHEDULER_TOKEN = old; });
  delete process.env.ALERT_SCHEDULER_TOKEN;
  assert.equal(await invoke(handler), 503);
  process.env.ALERT_SCHEDULER_TOKEN = token;
  for (const header of ['', 'Bearer other', 'Bearer ' + 'b'.repeat(64)]) assert.equal(await invoke(handler, header), 401);
  assert.equal(connect.mock.callCount() + run.mock.callCount(), 0);
});

test('scheduler suppresses overlapping and recent work, rolls back failure and limits authenticated requests', async t => {
  const old = process.env.ALERT_SCHEDULER_TOKEN;
  process.env.ALERT_SCHEDULER_TOKEN = token;
  t.after(() => { if (old === undefined) delete process.env.ALERT_SCHEDULER_TOKEN; else process.env.ALERT_SCHEDULER_TOKEN = old; });
  let recent = false, acquired = true;
  const sql: string[] = [];
  const client = { release() {}, async query(q: string) {
    sql.push(q);
    if (q.includes('pg_try_advisory')) return { rows: [{ acquired }] };
    if (q.startsWith('SELECT 1 FROM app_kv')) return { rowCount: Number(recent) };
    return {};
  }};
  const connect = t.mock.method(pool, 'connect', async () => client);
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let fail = false;
  const run = t.mock.fn(async () => {
    entered();
    if (fail) return { errors: ['private synthetic user detail'] };
    await new Promise<void>(resolve => { finish = resolve; });
    return { errors: [] };
  });
  const handler = schedulerHandler(run);
  const first = invoke(handler);
  await started;
  assert.equal(await invoke(handler), 409);
  finish();
  assert.equal(await first, 204);
  assert.ok(sql.some(q => q.includes('INSERT INTO app_kv')));
  recent = true; assert.equal(await invoke(handler), 204);
  acquired = false; assert.equal(await invoke(handler), 409);
  recent = false; acquired = true; fail = true;
  const res = response(); await handler(req('Bearer ' + token), res as unknown as Response);
  assert.equal(res.code, 503); assert.equal(res.body, undefined);
  assert.equal(sql[sql.length - 1], 'ROLLBACK');
  assert.equal(run.mock.callCount(), 2);
  recent = true; assert.equal(await invoke(handler), 204);
  const previous = connect.mock.callCount();
  assert.equal(await invoke(handler), 429);
  assert.equal(connect.mock.callCount(), previous);
});

test('signed push registration fails closed before any subscription or settings write', async t => {
  const query = t.mock.method(pool, 'query', () => { throw Error('unexpected settings write'); });
  const connect = t.mock.method(pool, 'connect', () => { throw Error('unexpected subscription write'); });
  const old = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'x'.repeat(64);
  t.after(() => { if (old === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = old; });
  for (const user of [5, 6]) {
    const res = response();
    const req = { method:'POST', url:'/push/subscribe', headers:{ authorization:'Bearer '+generateToken(user) },
      body:{ subscription:{endpoint:'https://fcm.googleapis.com/wp/synthetic-device',
        keys:{p256dh:'a'.repeat(64),auth:'b'.repeat(24)}} } };
    router(req as unknown as Request, res as unknown as Response, () => assert.fail('registration fell through'));
    assert.equal(res.code, 503);
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('shutdown waits for every admitted scheduler job, including post-delivery persistence',async()=>{
  const controller=schedulerLifecycle();
  const finish=controller.begin();
  let drained=false;
  const wait=controller.drain().then(()=>{drained=true;});
  await Promise.resolve();
  assert.equal(controller.stopping,true);assert.equal(drained,false);
  finish();await wait;assert.equal(drained,true);
});
