'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Client } = require('pg');
const { connectionConfig, isPooledHost } = require('../dist/db/connection');
const { catalogSQL } = require('../dist/db/catalog');
const { EXPECTED_STRUCTURE } = require('../dist/db/schemaSignature');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function inspect() {
  const [expectedDatabase, output] = process.argv.slice(2);
  if (!expectedDatabase || !output || fs.existsSync(output)) throw Error('Invalid inspection destination');
  const cfg = connectionConfig(process.env.INSPECTION_DATABASE_URL);
  if (cfg.database !== expectedDatabase || isPooledHost(cfg.host)) throw Error('Identity check failed');
  const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'inspection-baseline.json'), 'utf8'));
  if (hash(baseline) !== EXPECTED_STRUCTURE) throw Error('Reference fingerprint mismatch');
  const db = new Client(cfg);
  await db.connect();
  let report;
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const state = await db.query("SELECT current_database() AS db, current_setting('transaction_read_only') AS ro");
    if (state.rows[0].ro !== 'on' || state.rows[0].db !== expectedDatabase) throw Error('Invalid inspection session');
    const sections = (await db.query(fs.readFileSync(path.join(__dirname,'inspect-production.sql'),'utf8'))).rows[0].json_build_object;
    const rows = (await db.query(catalogSQL)).rows;
    const lookup = list => new Map(list.map(({kind,rel,item,definition}) => [JSON.stringify([kind,rel,item]), definition]));
    const actual = lookup(rows), expected = lookup(baseline);
    const diff = { missing: [], extra: [], changed: [] };
    for (const [key, definition] of expected) {
      if (!actual.has(key)) diff.missing.push(JSON.parse(key));
      else if (actual.get(key) !== definition) diff.changed.push(JSON.parse(key));
    }
    for (const key of actual.keys()) if (!expected.has(key)) diff.extra.push(JSON.parse(key));
    const structureHash = hash(rows);
    report = {sections, structureHash, expected: EXPECTED_STRUCTURE, match: structureHash === EXPECTED_STRUCTURE, diff};
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
  fs.writeFileSync(output, JSON.stringify(report, null, 2), {flag:'wx', mode:0o600});
  if (!report.match) process.exitCode = 2;
}
inspect().catch(() => { console.error('Metadata inspection failed.'); process.exitCode = 1; });
