import pool from '../db';

export class DeliveryRejected extends Error {
  constructor(message = 'Notification delivery failed', readonly retrySeconds = 0) { super(message); }
}
export class DeliveryPartial extends Error {
  constructor() { super('Only part of the notification was accepted'); }
}
export class DeliverySuppressed extends Error {
  constructor() { super('Notification permission or eligibility changed'); }
}

// Reserve in autocommit before calling any provider. A lost connection on either
// side of the send leaves a held row. Only a proven refusal can enable another claim.
export async function deliverOnce(userId: number, key: string, send: () => Promise<void>): Promise<boolean> {
  if (!key || key.length > 200) throw new Error('Invalid notification event key');
  const claim = await pool.query(`INSERT INTO alert_log (user_id, key, attempt_count) VALUES ($1,$2,1)
    ON CONFLICT (user_id,key) DO UPDATE SET attempt_count=alert_log.attempt_count+1,
      delivery_outcome='held', retry_after=NULL
    WHERE alert_log.delivery_outcome='retryable' AND alert_log.attempt_count<3
      AND alert_log.retry_after<=clock_timestamp() RETURNING attempt_count`, [userId,key]);
  if (!claim.rows.length) return false;
  const attempt = claim.rows[0].attempt_count;
  let outcome = 'accepted', delay = 0, failure: unknown;
  try { await send(); }
  catch (error) {
    failure = error;
    if (error instanceof DeliveryRejected) {
      outcome = 'rejected';
      if (attempt < 3 && Number.isSafeInteger(error.retrySeconds) && error.retrySeconds > 0 && error.retrySeconds <= 86400) {
        outcome = 'retryable';
        delay = Math.max(60 * attempt, error.retrySeconds);
      }
    } else if (error instanceof DeliverySuppressed) outcome = 'suppressed';
    else if (error instanceof DeliveryPartial) outcome = 'partial';
    else outcome = 'held';
  }
  const updated = await pool.query(`UPDATE alert_log SET delivery_outcome=$4, retry_after=CASE WHEN $5::integer>0
    THEN clock_timestamp()+$5 * interval '1 second' ELSE NULL END
    WHERE user_id=$1 AND key=$2 AND attempt_count=$3 AND delivery_outcome='held'`, [userId,key,attempt,outcome,delay]);
  if (updated.rowCount !== 1) throw new Error('Notification outcome could not be recorded');
  if (outcome === 'suppressed') return false;
  if (outcome !== 'accepted') throw failure;
  return true;
}
