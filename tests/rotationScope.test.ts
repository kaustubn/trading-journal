import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { checkScope, verifyRotationKeys } from '../scripts/rotateFields';

const rows = ['api_key', 'api_secret', 'access_token', 'api_key', 'api_secret', 'api_key']
  .map((field, i) => ({ id: [1, 1, 1, 2, 2, 3][i], field, digest: String(i) }));
const expected = createHash('sha256').update([
  '1:access_token:2', '1:api_key:0', '1:api_secret:1',
  '2:api_key:3', '2:api_secret:4', '3:api_key:5'
].join('\n')).digest('hex');

test('rotation accepts the six approved row-column pairs and refuses disappeared fields', () => {
  checkScope(rows, expected);
  assert.throws(() => checkScope([], expected), /Unapproved/);
});

test('rotation refuses any extra, missing, substituted or changed unmarked credential', () => {
  const extra = { ...rows[0], id: 99 };
  for (const invalid of [
    [...rows, extra], rows.slice(1), [extra, ...rows.slice(1)],
    [...rows.slice(0, 5), { ...rows[5], field: 'api_secret' }],
    [{ ...rows[0], digest: 'changed' }, ...rows.slice(1)]
  ]) assert.throws(() => checkScope(invalid, expected), /Unapproved/);
  assert.throws(() => checkScope(rows, undefined), /Unapproved/);
});

test('rotation refuses swapped, unexpected or unapproved keys before database access', () => {
  const previous = randomBytes(32).toString('hex');
  const active = randomBytes(32).toString('hex');
  function reference(raw: string) {
    const key = createHash('sha256').update(raw).digest();
    return createHmac('sha256', key).update('trading-journal/key-id/v1').digest('hex');
  }
  const approved = {
    ENCRYPTION_WRITE_V2: '1', ENCRYPTION_KEY: active, ENCRYPTION_KEY_PREVIOUS: previous,
    ROTATION_SOURCE_KEY_ID: reference(previous), ROTATION_TARGET_KEY_ID: reference(active)
  };
  verifyRotationKeys(approved);
  for (const change of [
    { ENCRYPTION_KEY: previous, ENCRYPTION_KEY_PREVIOUS: active },
    { ENCRYPTION_KEY: active + 'x' }, { ENCRYPTION_KEY_PREVIOUS: previous + 'x' },
    { ROTATION_SOURCE_KEY_ID: undefined }, { ROTATION_TARGET_KEY_ID: undefined },
    { ROTATION_TARGET_KEY_ID: reference(previous) }, { ENCRYPTION_WRITE_V2: '0' }
  ]) assert.throws(() => verifyRotationKeys({ ...approved, ...change }), /Rotation configuration/);
});