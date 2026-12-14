// Compare PostgreSQL's own normalized description. Ignore OIDs, row values, ACLs and sequence counters.
export const catalogSQL = `
 SELECT kind, rel, item, definition FROM (
 SELECT 'relation' AS kind, c.relname::text AS rel, '' AS item, c.relkind::text || ':' || c.relrowsecurity::text AS definition
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')
 UNION ALL
 SELECT 'column', c.relname, a.attname, format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull::text ||
 ':' || COALESCE(pg_get_expr(d.adbin,d.adrelid),'')
 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
 WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m') AND a.attnum>0 AND NOT a.attisdropped
 UNION ALL
 SELECT 'index', tbl.relname, idx.relname, pg_get_indexdef(idx.oid) || ':' || i.indisvalid::text || ':' || i.indisready::text
 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class tbl ON tbl.oid=i.indrelid
 JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid
 WHERE tbl.relnamespace='public'::regnamespace
 UNION ALL
 SELECT 'constraint',c.relname,t.conname,pg_get_constraintdef(t.oid) || ':' || t.convalidated::text
 FROM pg_catalog.pg_constraint t JOIN pg_catalog.pg_class c ON c.oid=t.conrelid
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
 UNION ALL
 SELECT 'trigger',c.relname,t.tgname,pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal
 ) s ORDER BY kind COLLATE "C", rel COLLATE "C", item COLLATE "C"`;

