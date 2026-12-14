import { test } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db';
import * as reports from '../src/services/executionReports';
import router from '../src/api/strategies';

const route = (path: string) => router.stack.find(layer => layer.route?.path === path)!.route!.stack[0].handle as Function;
const run = route('/:id/backtest');

function response() {
  return { code: 200, body: undefined as any,
    status(n: number) { this.code = n; return this; },
    json(value: unknown) { this.body = value; return this; } };
}

test('invalid evaluation account identifiers stop before database access', async t => {
  const stop = () => { throw Error('unexpected database access'); };
  const connect = t.mock.method(pool, 'connect', stop);
  const query = t.mock.method(pool, 'query', stop);
  for (const account_id of [undefined, null, true, [], {}, 0, -1, 1.5, '1x', '2147483648']) {
    const res = response();
    await run({ userId: 1, params: { id: '3' }, body: { account_id } }, res);
    assert.equal(res.code, 400);
  }
  assert.equal(connect.mock.callCount() + query.mock.callCount(), 0);
});

for (const grant of [false, true]) {
  test(grant ? 'authorized run persists its selected account before returning' :
    'denied run never issues a trade read or result write', async t => {
    const events: string[] = [];
    let saved: any;
    const client = { release() { events.push('release'); },
      async query(sql: string, args: any[]) {
        if (['BEGIN ISOLATION LEVEL REPEATABLE READ','ROLLBACK','COMMIT'].includes(sql)) { events.push(sql); return {}; }
        if (sql.includes('FOR SHARE')) {
          assert.deepEqual(args, [3,1,8]);
          events.push('authorize');
          return { rowCount: Number(grant), rows: grant ? [{ rules: [] }] : [] };
        }
        if (sql.includes('FROM trades')) {
          events.push('read');
          assert.ok(grant);
          assert.deepEqual(args, [8,1,[12]]);
          return { rows: [{ id: 12, account_id: 8, pnl: 7 }] };
        }
        assert.match(sql, /INSERT INTO strategy_backtests/);
        assert.ok(grant);
        events.push('save'); saved = JSON.parse(args[3]); return {};
      } };
    t.mock.method(reports, 'executionReport', async (owner: number, account: number | number[] | null, attempt: number | null, db: Pick<typeof pool, "query">) => {
      assert.deepEqual([owner,account,attempt],[1,8,null]);assert.equal(db,client);assert.ok(grant);
      events.push('report');
      return {owned:true,unallocated:[],dated:[{id:12,account_id:8,currency:'USD',trade_date:'2020-01-01',net:200n,gross:700n}]} as any;
    });
    t.mock.method(pool, 'connect', async () => client);
    t.mock.method(pool, 'query', () => { throw Error('outside authorization transaction'); });
    const res = response();
    await run({ userId: 1, params: { id: '3' }, body: {
      account_id: '8', from_date: '2020-01-01', to_date: '2020-01-02' } }, res);
    assert.equal(res.code, grant ? 200 : 403);
    assert.deepEqual(events, grant ? ['BEGIN ISOLATION LEVEL REPEATABLE READ','authorize','report','read','save','COMMIT','release'] :
      ['BEGIN ISOLATION LEVEL REPEATABLE READ','authorize','ROLLBACK','release']);
    if (grant) { assert.equal(saved.account_id, 8); assert.equal(saved.total_pnl, 2); assert.deepEqual(res.body.data, saved); }
  });
}
