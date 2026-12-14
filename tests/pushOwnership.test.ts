import assert from 'node:assert/strict';
import { test } from 'node:test';
import pool from '../src/db';
import { subscribe, unsubscribe } from '../src/services/webPush';

const endpoint = 'https://fcm.googleapis.com/wp/fake-device';
const subscription = { endpoint, keys: { p256dh: 'a'.repeat(64), auth: 'b'.repeat(24) } };

test('unapproved origins and noncanonical paths are rejected before storage', async t => {
  const query = t.mock.method(pool, 'query', async () => ({ rowCount: 1, rows: [] }));
  const connect = t.mock.method(pool, 'connect', () => { throw Error('unexpected database access'); });
  for (const url of ['https://push.example.test/device', endpoint + '#fragment', endpoint + '?extra=1',
    endpoint.replace('/wp/', ':8443/wp/'), endpoint.replace('/wp/', '/wp/../wp/'), endpoint.replace('https:', 'http:')]) {
    await assert.rejects(subscribe(42, { ...subscription, endpoint: url }, 'device'), { status: 400 });
  }
  assert.equal(query.mock.callCount() + connect.mock.callCount(), 0);
});

test('a conflicting push enrollment is rejected without a second side effect', async t => {
  const writes: string[] = [];
  t.mock.method(pool, 'connect', async () => ({ release() {}, query: async (sql: string) => {
    if (sql.startsWith('INSERT')) writes.push(sql);
    return { rowCount: 0, rows: [] };
  } }));
  await assert.rejects(subscribe(42, subscription, 'device'), { status: 409, message: 'Subscription unavailable' });
  assert.equal(writes.length, 1);
});

test('push refresh is conditional on the established owner and never writes a new owner', async t => {
  const calls: { sql: string; args: unknown[] }[] = [];
  t.mock.method(pool, 'connect', async () => ({ release() {}, query: async (sql: string, args: unknown[]) => {
    if (sql.startsWith('INSERT')) calls.push({ sql, args });
    return { rowCount: 1, rows: [] };
  } }));
  await subscribe(41, subscription, 'phone');
  const rotated = { ...subscription, keys: { ...subscription.keys, auth: 'c'.repeat(24) } };
  await subscribe(41, rotated, 'tablet');
  assert.equal(calls.length, 2);
  for (const { sql } of calls) {
    assert.match(sql, /WHERE push_subs\.user_id = EXCLUDED\.user_id/i);
    assert.doesNotMatch(sql.split(/DO UPDATE SET/i)[1].split(/WHERE/i)[0], /user_id\s*=/);
  }
  assert.deepEqual(calls[1].args, [41, endpoint, rotated.keys.p256dh, rotated.keys.auth, 'tablet']);
});

test('explicit device removal stays owner scoped and idempotent', async t => {
  const calls: unknown[][] = [];
  t.mock.method(pool, 'query', async (sql: string, args: unknown[]) => {
    assert.match(sql, /WHERE user_id = \$1 AND endpoint = ANY\(\$2::text\[\]\)/);
    calls.push(args); return { rowCount: 0, rows: [] };
  });
  await unsubscribe(42, endpoint);
  await unsubscribe(41, endpoint);
  await unsubscribe(41, endpoint);
  assert.deepEqual(calls, [[42, [endpoint]], [41, [endpoint]], [41, [endpoint]]]);
});
