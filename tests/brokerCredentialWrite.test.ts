import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

test('POST /accounts stores authenticated credentials or rejects the request', async () => {
  const paths = ['../db', '../middleware/plan', '../services/propStatus',
    '../services/executionReports', '../utils/crypto', '../api/accounts'].map(id => require.resolve('../src' + id.slice(2)));
  const saved = paths.map(id => require.cache[id]);
  const names = ['ENCRYPTION_KEY', 'ENCRYPTION_KEY_PREVIOUS', 'ENCRYPTION_WRITE_V2'];
  const original = names.map(name => process.env[name]);
  const statements: string[] = [];
  const writes: unknown[][] = [];
  const client = {
    async query(sql: string, params: unknown[]) {
      statements.push(sql);
      if (sql.includes('INSERT INTO broker_credentials')) writes.push(params);
      return { rows: [{ id: 73 }] };
    },
    release() {}
  };
  const mocks = [{ connect: async () => client }, { getPlan: async () => 'pro' }, {}, {}];
  const credentials = { api_key: 'fixture-a', api_secret: 'fixture-b', access_token: 'fixture-c' };
  async function request(body: Record<string, unknown>) {
    statements.length = 0;
    writes.length = 0;
    delete require.cache[paths[4]];
    delete require.cache[paths[5]];
    const router = require('../src/api/accounts').default;
    const match = router.stack.find((entry: any) => entry.route?.path === '/accounts' && entry.route.methods.post);
    let status = 200;
    const response = {
      status(code: number) { status = code; return this; },
      json(value: unknown) { assert.ok(!JSON.stringify(value).includes('fixture-')); }
    };
    await match.route.stack[0].handle({ userId: 8, body: { broker: 'lucid', account_number: 'test', ...body } }, response);
    return status;
  }
  try {
    mocks.forEach((exports, i) => {
      require.cache[paths[i]] = { exports, loaded: true } as NodeModule;
    });
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
    for (const version of [1, 2]) {
      process.env.ENCRYPTION_WRITE_V2 = version === 2 ? '1' : '0';
      assert.equal(await request(credentials), 200);
      assert.equal(writes.length, 1);
      assert.equal(writes[0][0], 73);
      const { decrypt } = require('../src/utils/crypto');
      Object.values(credentials).forEach((plain, i) => {
        const stored = writes[0][i + 1];
        assert.ok(typeof stored === 'string' && stored.startsWith('enc:v' + version + ':'));
        assert.ok(decrypt(stored) === plain);
      });
      assert.equal(statements[statements.length - 1], 'COMMIT');
    }
    assert.equal(await request({ api_key: ['invalid'] }), 400);
    assert.equal(writes.length, 0);
    delete process.env.ENCRYPTION_KEY;
    assert.equal(await request(credentials), 500);
    assert.equal(writes.length, 0);
    assert.ok(!statements.includes('COMMIT'));
    assert.equal(await request({}), 200);
    assert.equal(writes.length, 0);
  } finally {
    paths.forEach((id, i) => {
      if (saved[i]) require.cache[id] = saved[i];
      else delete require.cache[id];
    });
    names.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  }
});
