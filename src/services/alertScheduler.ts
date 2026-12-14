import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import pool from '../db';

// Requests can outlive the HTTP client. Track the job through commit/rollback and pool release.
export function schedulerLifecycle() {
  let stopping=false;
  const jobs=new Set<Promise<void>>();
  return {
    get stopping(){return stopping;},
    begin(){
      let finish!:()=>void;
      const done=new Promise<void>(resolve=>{finish=resolve;});
      jobs.add(done);
      return ()=>{jobs.delete(done);finish();};
    },
    drain(){stopping=true;return Promise.all([...jobs]);}
  };
}
export const schedulerJobs=schedulerLifecycle();

export function schedulerHandler(run: () => Promise<{ errors: string[] }>) {
  let windowEnd = 0;
  let attempts = 0;
  let running = false;
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const secret = process.env.ALERT_SCHEDULER_TOKEN;
    if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return res.sendStatus(503);
    const header = req.get('authorization') ?? '';
    if (!/^Bearer [0-9a-f]{64}$/.test(header) || !timingSafeEqual(Buffer.from(header.slice(7)), Buffer.from(secret))) return res.sendStatus(401);
    const now = Date.now();
    if (now >= windowEnd) { windowEnd = now + 60000; attempts = 0; }
    if (++attempts > 6) return res.set('Retry-After', '60').sendStatus(429);
    if (schedulerJobs.stopping) return res.sendStatus(503);
    if (running) return res.set('Retry-After', '10').sendStatus(409);
    running = true;
    const finished=schedulerJobs.begin();
    let client;
    let discard = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const lock = await client.query('SELECT pg_try_advisory_xact_lock(723401, 1) AS acquired');
      if (!lock.rows[0].acquired) {
        await client.query('ROLLBACK');
        return res.set('Retry-After', '10').sendStatus(409);
      }
      const recent = await client.query("SELECT 1 FROM app_kv WHERE key = 'alerts_tick_after' AND value::timestamptz > clock_timestamp()");
      if (!recent.rowCount) {
        const result = await run();
        if (result.errors.length) throw new Error('Incomplete delivery');
        await client.query(`INSERT INTO app_kv (key, value) VALUES ('alerts_tick_after', (clock_timestamp() + interval '1 minute')::text)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
      }
      await client.query('COMMIT');
      return res.status(204).end();
    } catch {
      if (client) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
      }
      console.warn('[alerts] scheduled check incomplete');
      return res.sendStatus(503);
    } finally {
      client?.release(discard);
      running = false;
      finished();
    }
  };
}
