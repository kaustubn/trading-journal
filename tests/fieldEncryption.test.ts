import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

test('staged encryption and authenticated legacy reads', () => {
  // Load a fresh module after setting each synthetic key configuration.
  const synthetic = () => crypto.randomBytes(32).toString('hex');
  const first = synthetic();
  const second = synthetic();
  const names = ['ENCRYPTION_KEY', 'ENCRYPTION_KEY_PREVIOUS', 'ENCRYPTION_WRITE_V2'];
  const original = names.map(name => process.env[name]);
  function configure(active?: string, previous?: string, flag?: string) {
    [active, previous, flag].forEach((value, i) => {
      if (value === undefined) delete process.env[names[i]];
      else process.env[names[i]] = value;
    });
    delete require.cache[require.resolve('../src/utils/crypto')];
    return require('../src/utils/crypto') as typeof import('../src/utils/crypto');
  }
  try {
    const a = configure(first);
    const v1 = a.encrypt('fixture')!;
    assert.ok(v1.startsWith('enc:v1:'));
    const wrongVersionKey = configure(first, undefined, '1').encrypt('fixture')!;
    const b = configure(second, first, '1');
    assert.throws(() => b.decrypt(wrongVersionKey));
    assert.equal(b.decrypt(v1), 'fixture');
    const v2 = b.encrypt('fixture')!;
    assert.ok(v2.startsWith('enc:v2:'));
    assert.equal(b.decrypt(v2), 'fixture');
    assert.equal(b.decrypt(null), null);
    for (const invalid of ['fixture', 'enc:v3:data', v2 + '.', 'enc:v2:']) {
      assert.throws(() => b.decrypt(invalid));
    }
    assert.equal(b.decrypt('fixture', value => value === 'fixture'), 'fixture');
    assert.throws(() => b.decrypt('enc:v3:data', () => true));
    const corrupted = Buffer.from(v2.slice(7), 'base64');
    corrupted[12] ^= 1;
    assert.throws(() => b.decrypt('enc:v2:' + corrupted.toString('base64')));
    const c = configure(second);
    assert.throws(() => c.decrypt(v1));
    assert.equal(c.decrypt(v2), 'fixture');
    const missing = configure();
    assert.throws(() => missing.decrypt('fixture', () => true));
    assert.throws(() => missing.encrypt('fixture'));
  } finally {
    configure(original[0], original[1], original[2]);
  }
});
