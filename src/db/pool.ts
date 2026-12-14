import { Pool } from 'pg';
import { connectionConfig, isPooledHost } from './connection';

export function createDatabasePool(raw: string | undefined, maintenance = false): Pool {
  const config = connectionConfig(raw);
  if (maintenance && isPooledHost(config.host!)) throw new Error('A direct endpoint is required.');
  return new Pool({ ...config, max: 10, ...(maintenance ? { options: '-c search_path=public' } : {}) });
}
