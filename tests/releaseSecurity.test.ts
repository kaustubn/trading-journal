import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectionConfig } from '../src/db/connection';
import { encrypt, decrypt } from '../src/utils/crypto';

test('an explicit database is required and remote certificates are always verified', () => {
  for (const raw of [undefined,'','postgres://db','postgres://u:p@db/', 'postgres://u:p@db/j?sslmode=disable',
    'postgres://u:p@db/j?host=localhost','postgres://u:p@db/j?sslmode=require&sslmode=disable']) {
    assert.throws(() => connectionConfig(raw), {message:'Database connection configuration is missing or unsupported.'});
  }
  const remote=connectionConfig('postgresql://example:synthetic@db.invalid/journal?sslmode=require');
  assert.deepEqual(remote.ssl,{rejectUnauthorized:true});
  assert.equal(remote.database,'journal');
  assert.equal(connectionConfig('postgresql://u:p@127.0.0.1:2345/demo').port,2345);
});
test('encrypted fields require explicit legacy detection and reject corrupt envelopes', () => {
  const stored=encrypt('synthetic fixture');
  assert.match(String(stored),/^enc:v1:/);
  assert.equal(decrypt(stored),'synthetic fixture');
  assert.throws(() => decrypt('legacy fixture'), /Unrecognized credential format/);
  assert.equal(decrypt('legacy fixture', value => value === 'legacy fixture'), 'legacy fixture');
  assert.throws(() => decrypt('other fixture', value => value === 'legacy fixture'));
  assert.throws(()=>decrypt('enc:v1:invalid'));
});
