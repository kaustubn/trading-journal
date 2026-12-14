
import { initializeDB } from './initialize';
import { createDatabasePool } from './pool';

async function main() {
  const pool = createDatabasePool(process.env.MIGRATION_DATABASE_URL,true);
  const guard = await pool.connect();
  try {
    const lock = await guard.query('SELECT pg_try_advisory_lock(723401, 2) AS acquired');
    if (!lock.rows[0].acquired) throw new Error('Maintenance already running');
    await initializeDB(pool);
  } finally { guard.release(true); await pool.end(); }
}
main().catch(() => { console.error('Database maintenance did not complete.'); process.exitCode = 1; });
