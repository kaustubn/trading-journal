import { alertScope } from './alertScope';
// App notifications (Web Push): the phone / desktop shows them even when the journal is closed.
// The server's VAPID key pair is made once on first use and kept in app_kv (private key encrypted with
// ENCRYPTION_KEY), so nobody has to create or paste a key. Each browser that turns notifications on stores one row
// in push_subs; a subscription the push service reports as gone (404 / 410) is deleted.
import webpush from 'web-push';
import pool from '../db';
import { DeliveryPartial, DeliveryRejected } from './alertDelivery';
import type { PoolClient } from 'pg';
import { pushDestination, PushDeliveryUnconfirmed, sendToDevice } from './pushDestination';
import { encrypt, decrypt } from '../utils/crypto';

let vapid: { publicKey: string; privateKey: string } | null = null;
async function keys() {
  if (vapid) return vapid;
  const r = await pool.query(`SELECT value FROM app_kv WHERE key = 'vapid'`);
  if (r.rows[0]) {
    const v = JSON.parse(r.rows[0].value);
    vapid = { publicKey: v.publicKey, privateKey: String(decrypt(v.privateKey)) };
  } else {
    const k = webpush.generateVAPIDKeys();
    await pool.query(`INSERT INTO app_kv (key, value) VALUES ('vapid', $1) ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify({ publicKey: k.publicKey, privateKey: encrypt(k.privateKey) })]);
    vapid = null;
    return keys();                         // read back: another instance may have won the insert
  }
  webpush.setVapidDetails(vapidSubject(), vapid.publicKey, vapid.privateKey);
  return vapid;
}

/** The VAPID "sub" claim. Apple's push service rejects the signed token (403 BadJwtToken) unless this is a real
 *  https URL or a deliverable mailto address, so use the site's own public https address. Render sets
 *  RENDER_EXTERNAL_URL; PUBLIC_URL overrides it. */
export function vapidSubject(env: Record<string, string | undefined> = process.env): string {
  for (const v of [env.PUBLIC_URL, env.RENDER_EXTERNAL_URL]) {
    const u = String(v ?? '').trim().replace(/\/+$/, '');
    if (/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d+)?$/i.test(u) && !/localhost|\.invalid$|\.test$|\.local$/i.test(u)) return u;
  }
  return 'https://trading-journal-1qlf.onrender.com';
}

export async function publicKey(): Promise<string> { return (await keys()).publicKey; }

const deviceLimit = 8;
const activeOwners = new Set<number>();
const testWindow = new Map<number, number>();

/** Manual tests can be requested once per minute per owner. Never evict an unexpired
 * reservation to make room for another caller. The scheduler has its own durable keys. */
export function reservePushTest(userId: number, now = Date.now()): boolean {
  for (const [id, expiry] of testWindow) {
    if (expiry > now) break;
    testWindow.delete(id);
  }
  if (testWindow.has(userId) || testWindow.size >= 2048) return false;
  testWindow.set(userId, now + 60_000);
  return true;
}

interface Binding { id: number; endpoint: string; user_id: number }
interface Device extends Binding { auth: string; p256dh: string }

async function withIdentity<T>(destination: NonNullable<ReturnType<typeof pushDestination>>,
    work: (db: PoolClient, matches: Binding[]) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '2s'");
    await db.query("SET LOCAL statement_timeout = '4s'");
    // Existing raw endpoint uniqueness does not cover provider aliases. Serialize equivalent
    // enrollments across server processes without moving or rewriting historical bindings.
    await db.query('SELECT pg_advisory_xact_lock(723402, hashtext($1))', [destination.identity]);
    const candidates = await db.query<Binding>(
      `SELECT id, endpoint, user_id FROM push_subs WHERE endpoint ~* $1
         AND translate(endpoint, chr(9) || chr(10) || chr(13), '') ~ $2 LIMIT 65`,
      [destination.familyPattern, destination.tokenPattern]);
    if (candidates.rows.length > 64) throw Object.assign(new Error('Subscription unavailable'), {status: 409});
    const matches = candidates.rows.filter(b => {
      // A malformed matching legacy capability cannot safely be assigned to another owner.
      const old = pushDestination(b.endpoint, true);
      return !old || old.identity === destination.identity;
    });
    const result = await work(db, matches);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { db.release(discard); }
}

export async function subscribe(userId: number, sub: any, label: string, enablePush = false): Promise<void> {
  const dest = pushDestination(sub?.endpoint);
  const p256dh = String(sub?.keys?.p256dh ?? ''), auth = String(sub?.keys?.auth ?? '');
  if (!dest || !/^[A-Za-z0-9_-]{40,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,60}$/.test(auth))
    throw Object.assign(new Error('Not a push subscription'), { status: 400 });
  const conflict = () => Object.assign(new Error('Subscription unavailable'), { status: 409 });
  await withIdentity(dest, async (db, matches) => {
    if (matches.some(b => b.user_id !== userId || b.endpoint !== dest.endpoint)) throw conflict();
    if (!matches.length) {
      await db.query('SELECT pg_advisory_xact_lock(723403, $1)', [userId]);
      const owned = await db.query('SELECT id FROM push_subs WHERE user_id = $1 LIMIT $2', [userId, deviceLimit]);
      if (owned.rows.length >= deviceLimit) throw conflict();
    }
    const result = await db.query(
      `INSERT INTO push_subs (user_id, endpoint, p256dh, auth, label) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, label = EXCLUDED.label
       WHERE push_subs.user_id = EXCLUDED.user_id`, [userId, dest.endpoint, p256dh, auth, label.slice(0, 80)]);
    if (result.rowCount === 0) throw conflict();
    if (enablePush) {
      await db.query(`INSERT INTO alert_settings (user_id, push_enabled) VALUES ($1, true)
        ON CONFLICT (user_id) DO UPDATE SET push_enabled = true, updated_at = NOW()`, [userId]);
    }
  });
}

export async function unsubscribe(userId: number, endpoint: string): Promise<void> {
  // Allow exact removal of a quarantined historical binding by its own user.
  const canonical = pushDestination(endpoint)?.endpoint;
  await pool.query('DELETE FROM push_subs WHERE user_id = $1 AND endpoint = ANY($2::text[])',
    [userId, [...new Set([endpoint, canonical ?? endpoint])]]);
}
export async function devices(userId: number): Promise<{ id: string; label: string; created_at: string }[]> {
  const r = await pool.query('SELECT id::text AS id, label, created_at FROM push_subs WHERE user_id = $1 ORDER BY created_at', [userId]);
  return r.rows;
}

export interface PushMsg { title: string; body: string; url?: string; tag?: string }
export async function pushUser(userId: number, msg: PushMsg, requireAll = false): Promise<number> {
  // Never queue provider traffic behind a slow device or exhaust the shared database pool.
  if (activeOwners.has(userId) || activeOwners.size >= 2)
    throw new DeliveryRejected('Notification delivery temporarily busy',60);
  activeOwners.add(userId);
  try { return await sendOwnedDevices(userId, msg, requireAll); }
  finally { activeOwners.delete(userId); }
}

async function sendOwnedDevices(userId: number, msg: PushMsg, requireAll = false): Promise<number> {
  const scope = alertScope();
  if (!scope?.device || userId !== scope.owner) return 0;
  const r = await pool.query<Device>('SELECT id, endpoint FROM push_subs WHERE user_id = $1 AND id = $2', [userId, scope.device]);
  if (r.rows.length > deviceLimit) throw new Error('Device list requires owner review');
  const payload = JSON.stringify({ title: msg.title.slice(0, 120), body: msg.body.slice(0, 900), url: msg.url ?? '/?view=news', tag: msg.tag });
  let ok = 0, failed = 0, uncertain = 0, expired = 0;
  const retryDelays: number[] = [];
  for (const row of r.rows) {
    const dest = pushDestination(row.endpoint);
    if (!dest) { failed++; continue; }
    try {
      // Initialize outside the transaction so a busy pool cannot deadlock acquiring another client.
      await keys();
      await withIdentity(dest, async (db, matches) => {
        if (matches.length !== 1 || matches[0].user_id !== userId || matches[0].id !== row.id) { failed++; return; }
        const locked = await db.query<Device>(
          'SELECT id, endpoint, p256dh, auth FROM push_subs WHERE id = $1 AND user_id = $2 AND endpoint = $3 FOR UPDATE',
          [row.id, userId, row.endpoint]);
        const device = locked.rows[0];
        if (!device) { expired++; return; }
        let retrySeconds = 0;
        const status = await sendToDevice({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload, seconds => { retrySeconds = seconds; });
        if (status >= 200 && status < 300) ok++;
        else if (status === 404 || status === 410) {
          await db.query('DELETE FROM push_subs WHERE id = $1 AND user_id = $2 AND p256dh = $3 AND auth = $4',
            [device.id, userId, device.p256dh, device.auth]);
          expired++;
        } else if (status === 429) { failed++; retryDelays.push(retrySeconds); }
        else if (status >= 500 || status === 408) uncertain++;
        else failed++;
      });
    } catch (error) {
      if (error instanceof PushDeliveryUnconfirmed) uncertain++;
      else failed++;
    }
  }
  if (failed || uncertain || expired) console.warn('[push] delivery outcomes', { failed, uncertain, expired });
  // One confirmed delivery reserves the event even if a second device failed.
  if (uncertain) throw new PushDeliveryUnconfirmed();
  if (ok && requireAll && (expired || failed)) throw new DeliveryPartial();
  if (!ok && failed) {
    const allThrottled = !expired && retryDelays.length === failed && retryDelays.every(seconds => seconds > 0);
    throw new DeliveryRejected('Notification delivery failed',allThrottled ? Math.max(...retryDelays) : 0);
  }
  return ok;
}
