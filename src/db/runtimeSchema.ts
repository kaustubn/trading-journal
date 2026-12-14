import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { MIGRATIONS } from './migrations';
import { EXPECTED_STRUCTURE } from './schemaSignature';

import { catalogSQL } from './catalog';
export { catalogSQL } from './catalog';

export async function verifyRuntimeSchema(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const path = await client.query("SELECT current_setting('search_path') AS path");
    if (path.rows[0].path.split(',').map((name: string) => name.trim()).join(',') !== 'pg_catalog,public') {
      throw new Error('Unexpected runtime search path');
    }
    const access = await client.query(`SELECT EXISTS (
      SELECT FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER') AND
        (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR
         r.rolname IN ('pg_write_server_files','pg_execute_server_program','pg_read_server_files') OR
         has_database_privilege(r.oid,current_database(),'CREATE') OR
         has_schema_privilege(r.oid,'public','CREATE') OR
         EXISTS(SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relowner=r.oid))) AS elevated`);
    if (access.rows[0].elevated) throw new Error('Runtime database role has maintenance privileges');
    const marker = await client.query("SELECT has_table_privilege(current_user,'public.schema_migrations','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') AS writable");
    if (marker.rows[0].writable) throw new Error('Runtime role can write migration history');
    const versions = (await client.query('SELECT id FROM public.schema_migrations')).rows.map(r=>r.id).sort();
    if (JSON.stringify(versions) !== JSON.stringify(MIGRATIONS.map(m=>m.id).sort())) throw new Error('Migration version mismatch');
    const rows = (await client.query(catalogSQL)).rows;
    if (createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== EXPECTED_STRUCTURE) throw new Error('Database structure mismatch');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally { client.release(); }
}
