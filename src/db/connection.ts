import type { PoolConfig } from 'pg';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { checkServerIdentity, rootCertificates } from 'node:tls';
import { BoundScramClient } from './boundScramClient';

/** Materialize every routing field so libpq environment defaults cannot select a database. */
export function isPooledHost(host: string): boolean {
  return host.split('.')[0].toLowerCase().endsWith('-pooler');
}

export function connectionConfig(raw: string | undefined): PoolConfig & { enableChannelBinding: boolean } {
  try {
    if (!raw) throw new Error();
    const u = new URL(raw);
    const database = decodeURIComponent(u.pathname.slice(1));
    if (!['postgres:', 'postgresql:'].includes(u.protocol) || !u.hostname || !u.username ||
        !u.password || !database || database.includes('/') || u.hash) throw new Error();
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const local = ['localhost', '127.0.0.1', '::1'].includes(host);
    const modes = u.searchParams.getAll('sslmode');
    const bindings = u.searchParams.getAll('channel_binding');
    const production = process.env.NODE_ENV === 'production';
    const mandatory = bindings.length === 1 && bindings[0] === 'require';
    if (production && !mandatory) throw new RangeError('Production requires explicit channel_binding=require.');
    if (modes.length > 1 || bindings.length > 1 ||
        Array.from(u.searchParams.keys()).some(k => k !== 'sslmode' && k !== 'channel_binding')) throw new Error();
    if (bindings[0] && !['require', 'prefer', 'disable'].includes(bindings[0])) throw new Error();
    if (bindings.length && !bindings[0]) throw new Error();
    const pooled = isPooledHost(host);
    if (production && pooled) throw new RangeError('A direct endpoint is required.');
    if (pooled && process.env.PGOPTIONS) throw new Error();
    const mode = modes[0];
    if (mode !== undefined && !['require', 'verify-ca', 'verify-full'].includes(mode) &&
        !(local && mode === 'disable')) throw new Error();
    let secure: Partial<PoolConfig> = {};
    if (mandatory) {
      if (mode === 'disable' || process.env.NODE_PG_FORCE_NATIVE ||
          require('pg/package.json').version !== '8.22.0') throw new Error();
      const file = process.env.DATABASE_CA_FILE;
      if (file !== undefined && !isAbsolute(file)) throw new RangeError('Database CA path must be absolute.');
      secure = { Client: BoundScramClient, ssl: { ca: file === undefined ? [...rootCertificates] : readFileSync(file), rejectUnauthorized: true,
        checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) } };
    }
    return { host, port: Number(u.port || 5432), database, user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password), ssl: local && (!mode || mode === 'disable') ? false : { rejectUnauthorized: true },
      connectionTimeoutMillis: 10000, query_timeout: 35000,
      enableChannelBinding: bindings[0] !== 'disable', ...secure,
      ...(pooled ? {} : {statement_timeout: 30000, idle_in_transaction_session_timeout: 60000,
        options: '-c search_path=pg_catalog,public'}) };
  } catch (error) { if (error instanceof RangeError && ['Production requires explicit channel_binding=require.', 'A direct endpoint is required.', 'Database CA path must be absolute.'].includes(error.message)) throw error; throw new Error('Database connection configuration is missing or unsupported.'); }
}
