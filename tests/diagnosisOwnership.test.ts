import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db';
import router from '../src/api/diagnosis';

const handler = router.stack.find(layer => layer.route?.path === '/diagnosis')!.route!.stack[0].handle as Function;

// No database or HTTP server. An unauthorized request must never reach the trade reader.
function fixture(t: TestContext, noTrades = false) {
  const owned = new Set([4, 7]);
  const events: string[] = [];
  let seenAllowed: number[] = [];
  const query = async (sql: string, args: any[]) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) { events.push(sql); return {}; }
    if (sql.includes('FROM accounts')) {
      events.push('authorize');
      assert.equal(args[1], 1);
      const ids = [...new Set<number>(args[0])].filter(id => owned.has(id));
      seenAllowed = ids;
      return { rows: ids.map(id => ({id})), rowCount: ids.length };
    }
    events.push('trade read');
    assert.ok(sql.includes('FROM trades') && sql.includes('a.user_id'));
    assert.equal(args[1], 1);
    const ids: number[] = args[0];
    assert.ok(ids.every(id => seenAllowed.includes(id)));
    return { rows: noTrades ? [] : ids.map(id => ({
      account_id: id, pnl: id, symbol: 'NQ', setup_tag: 'practice', grade: 'A', hold_min: 10, d: '2020-01-02'
    })) };
  };
  const connect = t.mock.method(pool, 'connect', async () => ({ query, release() { events.push('release'); } }));
  t.mock.method(pool, 'query', query);
  return { events, connect };
}

async function diagnosis(a: unknown, b: unknown) {
  const res = { code: 200, body: undefined as any,
    status(status: number) { this.code = status; return this; },
    json(body: unknown) { this.body = body; return this; }
  };
  await handler({ query: { a, b }, userId: 1 }, res);
  return res;
}

test('diagnosis rejects malformed selections before opening a transaction', async t => {
  const f = fixture(t);
  for (const invalid of [undefined, '', null, [], ['4', '7'], {}, -1, '0', '4x', '4.2', '2147483648']) {
    assert.equal((await diagnosis(invalid, '7')).code, 400);
    assert.equal((await diagnosis('4', invalid)).code, 400);
  }
  assert.deepEqual(f.events, []);
  assert.equal(f.connect.mock.callCount(), 0);
});

test('diagnosis denies all comparison shapes with an unowned or missing member', async t => {
  const f = fixture(t);
  for (const [a,b] of [[8,8], [9,9], [4,8], [8,4], [4,9], [8,9]]) {
    f.events.length = 0;
    const res = await diagnosis(String(a), String(b));
    assert.equal(res.code, 403);
    assert.deepEqual(res.body, { error: 'Account not found' });
    assert.deepEqual(f.events, ['BEGIN', 'authorize', 'ROLLBACK', 'release']);
  }
});

test('diagnosis retains side ordering and supports comparing one owned account to itself', async t => {
  const f = fixture(t);
  for (const [a,b] of [[4,7], [7,4], [4,4]]) {
    f.events.length = 0;
    const res = await diagnosis(String(a), String(b));
    assert.equal(res.code, 200);
    assert.equal(res.body.data.ready, true);
    assert.equal(res.body.data.a.netPnl, a);
    assert.equal(res.body.data.b.netPnl, b);
    assert.deepEqual(f.events, ['BEGIN', 'authorize', 'trade read', 'COMMIT', 'release']);
  }
});

test('diagnosis keeps the not-ready result for owned accounts without closed trades', async t => {
  fixture(t, true);
  const res = await diagnosis('4', '7');
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { data: { ready: false } });
});
