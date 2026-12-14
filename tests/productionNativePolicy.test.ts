import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { BoundScramClient } from '../src/db/boundScramClient';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabasePool } from '../src/db/pool';

const synthetic = 'postgres://u:p@fixture.invalid/d';
const ca = '/etc/ssl/certs/ca-certificates.crt';
function production<T>(run: () => T, file: string | undefined = ca) {
  const mode = process.env.NODE_ENV, prev = process.env.DATABASE_CA_FILE;
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_CA_FILE = file;
  try { return run(); } finally {
    if (mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = mode;
    if (prev === undefined) delete process.env.DATABASE_CA_FILE; else process.env.DATABASE_CA_FILE = prev;
  }
}
for (const query of ['', '?channel_binding=prefer', '?channel_binding=disable', '?channel_binding=require&channel_binding=prefer']) {
  test('production requires explicit channel binding: ' + (query || 'absent'), () =>
    production(() => assert.throws(() => createDatabasePool(synthetic + query), /requires.*channel.binding/i)));
}
test('production refuses a pooled endpoint', () => production(() =>
  assert.throws(() => createDatabasePool(synthetic.replace('fixture.', 'fixture-pooler.') + '?channel_binding=require'), /direct endpoint/)));
test('production refuses an explicit plaintext connection', () => production(() =>
  assert.throws(() => createDatabasePool(synthetic.replace('fixture.invalid', 'localhost') + '?channel_binding=require&sslmode=disable'))));
for (const file of ['', 'system', 'relative.pem']) {
  test('production refuses an unconfigured or relative CA: ' + (file || 'empty'), () => production(() =>
    assert.throws(() => createDatabasePool(synthetic + '?channel_binding=require'), /CA path must be absolute/), file));
}
test('pool requires the pinned JavaScript client, a specific CA and hostname verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tj-public-ca-'));
  const file = join(dir, 'public.pem');
  writeFileSync(file, rootCertificates[0]);
  try {
    await production(async () => {
      const pool = createDatabasePool(synthetic + '?sslmode=require&channel_binding=require');
      try {
        assert.equal(pool.options.max, 10);
        assert.equal(pool.options.Client, BoundScramClient);
        assert.equal((pool.options as {enableChannelBinding?: boolean}).enableChannelBinding, true);
        const ssl = pool.options.ssl;
        assert.ok(ssl && typeof ssl === 'object');
        assert.equal(ssl.rejectUnauthorized, true);
        assert.equal(ssl.ca?.toString(), rootCertificates[0]);
        assert.equal(typeof ssl.checkServerIdentity, 'function');
      } finally { await pool.end(); }
    }, file);
  } finally { rmSync(dir, {recursive: true}); }
});

for (const event of ['no-plus', 'cleartext', 'md5', 'ready-without-proof'] as const) {
  test('rejects authentication before pool admission: ' + event, async () => {
    const client = new BoundScramClient();
    const stream = client.connection.stream;
    const error = once(stream, 'error');
    if (event === 'no-plus') client._handleAuthSASL({mechanisms:['SCRAM-SHA-256']});
    if (event === 'cleartext') client._handleAuthCleartextPassword();
    if (event === 'md5') client._handleAuthMD5Password();
    if (event === 'ready-without-proof') client._handleReadyForQuery({});
    assert.match(String((await error)[0]), /Required SCRAM-SHA-256-PLUS/);
    assert.ok(stream.destroyed);
  });
}

test('unset CA uses bundled Node roots and checks the requested hostname', async () => {
  const previous = process.env.DATABASE_CA_FILE;
  delete process.env.DATABASE_CA_FILE;
  try {
    const pool = createDatabasePool(synthetic + '?sslmode=verify-full&channel_binding=require');
    try {
      const ssl = pool.options.ssl;
      assert.ok(ssl && typeof ssl === 'object');
      assert.ok(rootCertificates.length > 0);
      assert.deepEqual(ssl.ca, rootCertificates);
      assert.equal(ssl.rejectUnauthorized, true);
      const cert = {subjectaltname: 'DNS:other.invalid'} as import('node:tls').PeerCertificate;
      assert.equal(ssl.checkServerIdentity?.('other.invalid', cert)?.message.includes('fixture.invalid'), true);
    } finally { await pool.end(); }
  } finally { if (previous !== undefined) process.env.DATABASE_CA_FILE = previous; }
});
