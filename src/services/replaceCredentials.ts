import type { Pool } from 'pg';
import { encrypt } from '../utils/crypto';

const fields = ['api_key', 'api_secret', 'access_token'] as const;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function replaceCredentials(pool: Pool, userId: number | undefined, id: string,
                                         requestId: string | undefined, body: unknown) {
  if (!userId || !Number.isSafeInteger(userId) || userId < 1) return 401;
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647 ||
      !requestId || !requestIdPattern.test(requestId) ||
      !body || typeof body !== 'object' || Array.isArray(body)) return 400;

  const supplied = fields.filter(key => Object.prototype.hasOwnProperty.call(body, key));
  if (!supplied.length || supplied.length !== Object.keys(body).length) return 400;
  const encrypted: string[] = [];
  for (const key of supplied) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() ||
        /[\x00-\x1f\x7f]/.test(value) || Buffer.from(value).toString() !== value ||
        Buffer.byteLength(value) > (key === 'access_token' ? 716 : 341)) return 400;
    const stored = encrypt(value);
    if (!stored?.startsWith('enc:v2:')) throw new Error('Active encryption unavailable');
    encrypted.push(stored);
  }

  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const owner = await client.query(
      `SELECT a.id FROM public.accounts a JOIN public.users u ON u.id=a.user_id
       WHERE a.id=$1 AND a.user_id=$2 AND u.suspended IS NOT TRUE FOR UPDATE OF a`, [id, userId]);
    if (owner.rowCount !== 1) {
      await client.query('ROLLBACK');
      return 404;
    }
    const rows = await client.query(
      'SELECT id FROM public.broker_credentials WHERE account_id=$1 ORDER BY id LIMIT 2 FOR UPDATE', [id]);
    if (rows.rowCount !== 1) {
      await client.query('ROLLBACK');
      return 404;
    }
    const receipt = await client.query(
      `INSERT INTO credential_audit.replacements(actor_id,account_id,request_id)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [userId, id, requestId]);
    if (receipt.rowCount !== 1) {
      await client.query('ROLLBACK');
      return 409;
    }
    // Column names come exclusively from the fixed allow-list. Omitted fields never enter SQL.
    const assignments = supplied.map((key,i) => key + '=$' + (i+3));
    const updated = await client.query(
      'UPDATE public.broker_credentials SET ' + assignments.join(',') + ' WHERE account_id=$1 AND id=$2',
      [id, rows.rows[0].id, ...encrypted]);
    if (updated.rowCount !== 1) throw new Error('Unexpected credential count');
    await client.query('COMMIT');
    return 200;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}
