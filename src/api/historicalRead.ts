import { Router, RequestHandler } from 'express';
import { Pool } from 'pg';
import { connectionConfig, isPooledHost } from '../db/connection';
import { archiveSelection, archiveSessions, archiveMinutes } from './historicalCatalog';

export interface HistoricalConfig { owner: number; dataset: string }
const digest = /^[0-9a-f]{64}$/;
const expectedTape = 'b799b4fe0c5c969ce913df3d6172e77338f1f5bfa9ac297ec9ad0d35587939ef';
export function configured(): HistoricalConfig | null {
  const owner = Number(process.env.HISTORICAL_OWNER_ID);
  const dataset = process.env.HISTORICAL_DATASET_SHA256;
  if (process.env.HISTORICAL_READ_ENABLED !== '1' || !Number.isSafeInteger(owner) || owner < 1 ||
      dataset !== expectedTape || !process.env.HISTORICAL_READ_DATABASE_URL ||
      process.env.HISTORICAL_READ_DATABASE_URL === process.env.DATABASE_URL) return null;
  return { owner, dataset };
}
let pool: Pool | undefined;
export function historicalPool() {
  if (!pool) {
    const config = connectionConfig(process.env.HISTORICAL_READ_DATABASE_URL);
    pool = new Pool({...config, max: 2, query_timeout: 12000, connectionTimeoutMillis: 3000,
      ...(isPooledHost(config.host!) ? {} : {statement_timeout: 10000,
        options: '-c search_path=pg_catalog,public -c default_transaction_read_only=on'})});
  }
  return pool;
}
export function historicalRouter(authenticate: RequestHandler, admin: RequestHandler, config = configured, db = historicalPool) {
  const router = Router();
  router.use((req,res,next) => {
    res.set('Cache-Control','private, no-store'); res.vary('Authorization');
    if (!config()) return res.sendStatus(404);
    if (req.method !== 'GET') return res.set('Allow','GET').sendStatus(405);
    next();
  }, authenticate, (req,res,next) => {
    if (req.userId !== config()?.owner) return res.sendStatus(404);
    next();
  }, admin);
  router.get('/:resource',async (req,res) => {
    const before = config();
    if (!before || req.userId !== before.owner) return res.sendStatus(404);
    const send = (value:unknown) => {
      const now = config();
      return now?.owner === before.owner && now.dataset === before.dataset ? res.json(value) : res.sendStatus(404);
    };
    try {
      const kind = req.params.resource;
      if (kind === 'capabilities') return send({dataset:before.dataset, historicalRead:true, journalWrite:false, sessionTimers:false});
      if (!['sessions','minutes','series'].includes(kind)) return res.sendStatus(404);
      const archive = db();
      const marker = await archive.query(`SELECT sha256 FROM archive_identity
        WHERE current_setting('transaction_read_only') = 'on'
          AND NOT has_table_privilege(current_user,'bars_1m','INSERT,UPDATE,DELETE,TRUNCATE')
          AND NOT has_table_privilege(current_user,'archive_identity','INSERT,UPDATE,DELETE,TRUNCATE')`);
      if (marker.rowCount !== 1 || !digest.test(before.dataset) || marker.rows[0].sha256 !== before.dataset) return res.sendStatus(503);
      if (kind === 'sessions') return send(await archiveSessions(archive));
      const {contract,day,at} = req.query;
      if(typeof contract !== 'string' || !/^\d{4}$/.test(contract) || typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day)) return res.sendStatus(400);
      const selection=await archiveSelection(archive,'NQ',contract,day);
      if(!selection) return res.sendStatus(404);
      if(kind==='minutes') return send(await archiveMinutes(archive,1,selection.session));
      if(typeof at!=='string' || !/^\d{13}$/.test(at)) return res.sendStatus(400);
      const cutoff=Number(at);
      if(cutoff%60000 || cutoff<selection.session.first+60000 || cutoff>selection.session.last+60000) return res.sendStatus(400);
      const rows=await archive.query(
        'SELECT ts,o,h,l,c,v FROM bars_1m WHERE sym=1 AND contract=$1 AND ts >= $2 AND ts <= $3 AND ts=date_trunc(\'minute\',ts) AND ((ts AT TIME ZONE \'America/New_York\')::time < \'17:00\' OR (ts AT TIME ZONE \'America/New_York\')::time >= \'18:00\') ORDER BY ts DESC LIMIT 1500',
        [selection.session.contract,new Date(selection.first),new Date(cutoff-60000)]);
      if (!rows.rows.length || rows.rows[0].ts.getTime() !== cutoff-60000) return res.sendStatus(422);
      return send({dataset:before.dataset,asOf:cutoff,bars:rows.rows.reverse().map(r=>[r.ts.getTime(),r.o/100,r.h/100,r.l/100,r.c/100,r.v])});
    } catch { return res.status(503).json({error:'Historical archive unavailable'}); }
  });
  router.use((_req,res)=>res.sendStatus(404));
  return router;
}
