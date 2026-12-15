// Invoke through the offline launcher after restoring the database on loopback.
// A committed row carries its own checkpoint in its authenticated envelope.
import { Client } from 'pg';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { encrypt, decrypt } from '../src/utils/crypto';

const columns = ['api_key', 'api_secret', 'access_token'] as const;
const fields = [...columns, 'vapid_private_key'];
const apply = process.argv.includes('--apply');
const convertLegacyTokens = process.argv.includes('--convert-legacy-tokens');
const tally = () => Object.fromEntries(fields.map(f => [f, { legacy: 0, current: 0, plaintext: 0, empty: 0, absent: 0, verified: 0 }]));
type Counts = ReturnType<typeof tally>;

type LegacyField = { id: number; field: string; digest: string };

// The offline owner supplies the commitment made from the approved snapshot.
// Row IDs, credential values and their hashes stay out of source and logs.
export function checkScope(rows: LegacyField[], expected: string | undefined) {

  const unique = new Set(rows.map(row => [row.id, row.field].join(':')));
  const actual = createHash('sha256')
    .update(rows.map(row => [row.id, row.field, row.digest].join(':')).sort().join('\n'))
    .digest('hex');
  if (rows.length !== 6 || unique.size !== 6 || actual !== expected) {
    throw Error('Unapproved legacy credential scope');
  }
}

async function preflight(db: Client) {
  const result = await db.query<LegacyField>(`
    SELECT c.id, f.field, encode(sha256(convert_to(f.value, 'UTF8')), 'hex') AS digest
    FROM public.broker_credentials c
    CROSS JOIN LATERAL (VALUES ('api_key', c.api_key), ('api_secret', c.api_secret),
                               ('access_token', c.access_token)) AS f(field, value)
    WHERE f.value <> '' AND f.value NOT LIKE 'enc:%'
    LIMIT 7`);
  const expected = process.env.APPROVED_LEGACY_SCOPE;
  const locations: unknown = JSON.parse(process.env.APPROVED_LEGACY_LOCATIONS || '[]');
  if (!convertLegacyTokens || !expected || !Array.isArray(locations) || locations.length !== 6) {
    throw Error('Unapproved legacy credential scope');
  }
  const approved = new Set<string>();
  for (const { id, field } of locations) {
    if (!Number.isSafeInteger(id) || !columns.includes(field)) throw Error('Invalid approval location');
    approved.add([id, field].join(':'));
  }
  if (approved.size !== 6) throw Error('Unapproved legacy credential scope');
  if (result.rows.length > 0) {
    checkScope(result.rows, expected);
    for (const { id, field } of result.rows) {
      if (!approved.has([id, field].join(':'))) throw Error('Unapproved legacy credential scope');
    }
    return;
  }

  // A completed broker conversion must still contain all six original values.
  const recovered: LegacyField[] = [];
  for (const { id, field } of locations) {
    if (!Number.isSafeInteger(id) || !columns.includes(field)) throw Error('Invalid approval location');
    const record = await db.query(
      'SELECT api_key, api_secret, access_token FROM public.broker_credentials WHERE id=$1', [id]
    );
    const value = record.rows[0]?.[field];
    if (typeof value !== 'string' || !value.startsWith('enc:v2:')) throw Error('Missing converted field');
    const plain = decrypt(value, undefined, true);
    if (!plain) throw Error('Invalid converted field');
    recovered.push({ id, field, digest: createHash('sha256').update(plain).digest('hex') });
  }
  checkScope(recovered, expected);
}

function processField(field: string, value: unknown, counts: Counts, verify: boolean) {
  const c = counts[field];
  if (field === 'vapid_private_key' && !value) throw Error('Missing VAPID key');
  if (value === null) { c.absent++; return null; }
  if (typeof value !== 'string') throw Error('Invalid field');
  if (value === '' && field !== 'vapid_private_key') {
    c.empty++;
    return value;
  }
  const current = value.startsWith('enc:v2:');
  if (current) c.current++;
  else if (value.startsWith('enc:v1:')) c.legacy++;
  else if (!value.startsWith('enc:')) {
    c.plaintext++;
    if (!convertLegacyTokens) throw Error('Unapproved legacy credential scope');
  }
  const recognizedToken = (candidate: string) =>
    convertLegacyTokens && field !== 'vapid_private_key' && /^[A-Za-z0-9_./+=-]+$/.test(candidate);
  const plain = decrypt(value, recognizedToken, current);
  if (verify && !current) throw Error('Legacy value remains');
  if (current || !apply) { c.verified++; return value; }
  const replacement = encrypt(plain);
  if (!replacement?.startsWith('enc:v2:') || decrypt(replacement, undefined, true) !== plain) throw Error('Verification failed');
  c.verified++;
  return replacement;
}

async function scan(db: Client, verify = false) {
  const counts = tally();
  let last = -2147483649;
  // Verification and dry-run use a single consistent read-only snapshot.
  const writing = apply && !verify;
  if (!writing) await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  // Keep all broker batches under the same lock as the scope check.
  if (writing) {
    await db.query('BEGIN');
    await db.query('LOCK TABLE public.broker_credentials IN SHARE ROW EXCLUSIVE MODE');
  }
  await preflight(db);
  for (;;) {
    const {rows} = await db.query('SELECT id, api_key, api_secret, access_token FROM public.broker_credentials WHERE id::bigint > $1::bigint ORDER BY id LIMIT 100' + (writing ? ' FOR UPDATE' : ''), [last]);
    for (const row of rows) {
      const values = columns.map(col => processField(col, row[col], counts, verify));
      if (writing && columns.some((col, i) => values[i] !== row[col])) {
        await db.query('UPDATE public.broker_credentials SET api_key=$1, api_secret=$2, access_token=$3 WHERE id=$4', [...values, row.id]);
      }
      last = row.id;
    }

    if (!rows.length) break;
  }
  if (writing) {
    await db.query('COMMIT');
    await db.query('BEGIN');
  }
  const vapid = await db.query("SELECT value FROM public.app_kv WHERE key='vapid'" + (writing ? ' FOR UPDATE' : ''));
  for (const row of vapid.rows) {
    const data = JSON.parse(row.value);
    const replacement = processField('vapid_private_key', data.privateKey, counts, verify);
    if (writing && replacement !== data.privateKey) {
      data.privateKey = replacement;
      await db.query("UPDATE public.app_kv SET value=$1 WHERE key='vapid'", [JSON.stringify(data)]);
    }
  }
  if (verify) {
    const n = Number((await db.query('SELECT count(*) FROM public.broker_credentials')).rows[0].count);
    for (const f of fields) {
      const expected = f === 'vapid_private_key' ? vapid.rows.length : n;
      if (counts[f].verified + counts[f].empty + counts[f].absent !== expected) throw Error('Count mismatch');
    }
  }
  await db.query('COMMIT');
  return counts;
}

// Expected IDs belong to the independently verified source and target environments.
// Never derive the expected values from the operator input being checked.
export function verifyRotationKeys(env: NodeJS.ProcessEnv) {
  function matches(raw: string | undefined, expected: string | undefined) {
    if (!raw || !expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
    const key = createHash('sha256').update(raw).digest();
    const id = createHmac('sha256', key).update('trading-journal/key-id/v1').digest();
    return timingSafeEqual(id, Buffer.from(expected, 'hex'));
  }
  if (env.ENCRYPTION_WRITE_V2 !== '1' ||
      env.ENCRYPTION_KEY === env.ENCRYPTION_KEY_PREVIOUS ||
      !matches(env.ENCRYPTION_KEY, env.ROTATION_TARGET_KEY_ID) ||
      !matches(env.ENCRYPTION_KEY_PREVIOUS, env.ROTATION_SOURCE_KEY_ID)) {
    throw Error('Rotation configuration required');
  }
}

async function run() {
  const [database, user, port, clusterId] = process.argv.slice(2);
  if (!clusterId || !/^[0-9]+$/.test(clusterId) || !/^m2_restore_[a-z0-9_]+$/.test(database) || user !== 'neondb_owner' || !/^\d+$/.test(port)) throw Error('Local restore identity required');
  verifyRotationKeys(process.env);
  const db = new Client({ host: '127.0.0.1', port: Number(port), database, user, password: process.env.PGPASSWORD, ssl: false });
  await db.connect();
  try {
    const identity = await db.query('SELECT system_identifier::text AS cluster FROM pg_control_system()');
    if (identity.rows[0]?.cluster !== clusterId) throw Error('Restore cluster mismatch');
    const report = await db.query('SELECT a.broker, count(*)::int AS rows FROM public.broker_credentials c JOIN public.accounts a ON a.id=c.account_id GROUP BY a.broker');
    const brokers = new Set(['lucid', 'ibkr', 'tradingview', 'zerodha', 'fyres', 'manual']);
    const exposure: Record<string, number> = {};
    for (const row of report.rows) {
      const name = String(row.broker).toLowerCase();
      const label = brokers.has(name) ? name : 'unclassified';
      exposure[label] = (exposure[label] ?? 0) + row.rows;
    }
    console.log(JSON.stringify(exposure));
    console.log(JSON.stringify(await scan(db)));
    if (apply) console.log(JSON.stringify(await scan(db, true)));
  } finally { await db.end(); }
}
if (require.main === module) run().catch((error: unknown) => {
  const reason = error instanceof Error ? error.message : '';
  const allowed = [
    'Encrypted value could not be authenticated', 'Invalid encrypted value',
    'Unknown encryption version', 'Unrecognized credential format', 'Invalid field', 'Unapproved legacy credential scope',
    'Missing converted field', 'Restore cluster mismatch', 'Missing VAPID key', 'Verification failed', 'Count mismatch'
  ];
  console.error('Rotation stopped.', allowed.includes(reason) ? reason : 'Local operation failed');
  process.exitCode = 1;
});