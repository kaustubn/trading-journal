import type { Pool } from 'pg';
export interface ArchiveSession {
  symbol:string; contract:number; ticker:string; day:string; first:number; last:number; minutes:number; firstRegular:number|null;
}

// The local historical preview is immutable while serving. The catalog is reusable across pages.
const cache = new WeakMap<Pool,Promise<ArchiveSession[]>>();
export function archiveSessions(pool: Pool):Promise<ArchiveSession[]> {
  let cached=cache.get(pool);
  if(!cached) { cached=pool.query(`SELECT contract,
    ((ts AT TIME ZONE 'America/New_York') + interval '6 hours')::date::text AS day,
    min(ts) AS first,max(ts) AS last,count(*)::int AS minutes,
    min(ts) FILTER (WHERE (ts AT TIME ZONE 'America/New_York')::time >= '09:30'
                      AND (ts AT TIME ZONE 'America/New_York')::time < '16:00') AS first_regular FROM bars_1m
    WHERE sym=1 AND contract BETWEEN 100 AND 9912 AND contract%100 IN (3,6,9,12)
      AND ts = date_trunc('minute',ts)
      AND ((ts AT TIME ZONE 'America/New_York')::time < '17:00' OR (ts AT TIME ZONE 'America/New_York')::time >= '18:00')
    GROUP BY contract,day ORDER BY day,contract`).then(result=>result.rows.map(row=>{
      const contract=Number(row.contract);
      const ticker='NQ'+'FGHJKMNQUVXZ'[contract%100-1]+String(2000+Math.floor(contract/100));
      return {symbol:'NQ',contract,ticker,day:row.day,first:new Date(row.first).getTime(),last:new Date(row.last).getTime(),minutes:row.minutes,
        firstRegular: row.first_regular ? new Date(row.first_regular).getTime() : null};
    })).catch(error=>{cache.delete(pool);throw error;}); cache.set(pool,cached); }
  return cached;
}

/** Execution stays on the selected day. Chart history can read earlier days of this delivery. */
export async function archiveSelection(pool: Pool, symbol: string, contract: unknown, day: unknown) {
  const catalog = await archiveSessions(pool);
  const session = catalog.find(row => row.symbol === symbol && String(row.contract) === contract && row.day === day);
  if (!session) return null;
  const first = catalog.find(row => row.symbol === symbol && row.contract === session.contract)!.first;
  return { session, first };
}

/** The picker needs observed timestamps (never prices) to avoid offering missing minutes. */
export async function archiveMinutes(pool: Pool, sym: number, session: ArchiveSession): Promise<number[]> {
  const result = await pool.query(`SELECT DISTINCT ts FROM bars_1m WHERE sym=$1 AND contract=$2
    AND ts >= $3 AND ts <= $4 AND ts=date_trunc('minute',ts)
    AND ((ts AT TIME ZONE 'America/New_York')::time < '17:00' OR (ts AT TIME ZONE 'America/New_York')::time >= '18:00')
    ORDER BY ts`, [sym, session.contract, new Date(session.first), new Date(session.last)]);
  return result.rows.map(row => row.ts.getTime());
}

