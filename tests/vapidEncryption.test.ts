import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

test('webPush encrypts a new VAPID private key and refuses missing-key plaintext fallback', async () => {
  const modules = ['../src/db', 'web-push', '../src/utils/crypto', '../src/services/webPush']
    .map(name => require.resolve(name));
  const saved = modules.map(id => require.cache[id]);
  const names = ['ENCRYPTION_KEY', 'ENCRYPTION_KEY_PREVIOUS', 'ENCRYPTION_WRITE_V2'];
  const original = names.map(name => process.env[name]);
  const fixture = randomBytes(32).toString('hex');
  let stored: string | undefined;
  const db = {
    async query(sql: string, params?: string[]) {
      if (sql.includes('INSERT INTO app_kv')) stored = params![0];
      return { rows: stored ? [{ value: stored }] : [] };
    }
  };
  const push = {
    generateVAPIDKeys: () => ({ publicKey: 'fixture-public', privateKey: fixture }),
    setVapidDetails: (_subject: string, _public: string, secret: string) => assert.ok(secret === fixture)
  };
  function load() {
    delete require.cache[modules[2]];
    delete require.cache[modules[3]];
    return require('../src/services/webPush') as typeof import('../src/services/webPush');
  }
  try {
    require.cache[modules[0]] = { exports: db, loaded: true } as NodeModule;
    require.cache[modules[1]] = { exports: push, loaded: true } as NodeModule;
    for (const name of names) delete process.env[name];
    await assert.rejects(load().publicKey(), /Encryption key unavailable/);
    assert.ok(stored === undefined);
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
    for (const version of [1, 2]) {
      process.env.ENCRYPTION_WRITE_V2 = version === 2 ? '1' : '0';
      stored = undefined;
      assert.equal(await load().publicKey(), 'fixture-public');
      assert.ok(stored && !String(stored).includes(fixture));
      assert.ok(JSON.parse(String(stored)).privateKey.startsWith('enc:v' + version + ':'));
    }
    for (const privateKey of [null, '', undefined]) {
      stored = JSON.stringify({ publicKey: 'fixture-public', privateKey });
      await assert.rejects(load().publicKey(), /Missing VAPID key/);
    }
  } finally {
    modules.forEach((id, i) => {
      if (saved[i]) require.cache[id] = saved[i];
      else delete require.cache[id];
    });
    names.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  }
});
