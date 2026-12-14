import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { BoundScramClient } from '../src/db/boundScramClient';
import assert from 'node:assert/strict';
import { connectionConfig } from '../src/db/connection';

test('direct and pooled endpoints preserve TLS, binding preferences and startup limits', () => {
  const direct = connectionConfig('postgres://u:p@fixture.invalid/d?channel_binding=prefer');
  assert.equal(direct.enableChannelBinding, true);
  assert.deepEqual(direct.ssl, {rejectUnauthorized:true});
  assert.equal(direct.statement_timeout, 30000);
  const pooled = connectionConfig('postgres://u:p@fixture-pooler.invalid/d?sslmode=require&channel_binding=disable');
  assert.equal(pooled.enableChannelBinding, false);
  assert.deepEqual(pooled.ssl, {rejectUnauthorized:true});
  assert.equal(pooled.options, undefined);
  const originalCA = process.env.DATABASE_CA_FILE;
  delete process.env.DATABASE_CA_FILE;
  try {
    const required = connectionConfig('postgres://u:p@fixture.invalid/d?channel_binding=require');
    assert.equal(required.enableChannelBinding, true);
    assert.ok('Client' in required && required.Client === BoundScramClient);
    assert.ok(required.ssl && typeof required.ssl === 'object');
    assert.equal(required.ssl.rejectUnauthorized, true);
    assert.equal(typeof required.ssl.checkServerIdentity, 'function');
    assert.deepEqual(required.ssl.ca, rootCertificates);
  } finally {
    if (originalCA !== undefined) process.env.DATABASE_CA_FILE = originalCA;
  }

  for (const query of ['channel_binding=foo','channel_binding=','channel_binding=disable&channel_binding=prefer']) {
    assert.throws(() => connectionConfig('postgres://u:p@fixture.invalid/d?' + query));
  }
});
