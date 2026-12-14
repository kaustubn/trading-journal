WITH
 v AS (SELECT current_database() db, current_setting('server_version_num')::int ver,
              current_setting('transaction_read_only') ro, now() at_utc),
 rel AS (SELECT n.nspname s, c.relname r, c.relkind k, c.relpersistence p, pg_get_userbyid(c.relowner) owner,
              c.relrowsecurity rls, c.relforcerowsecurity frls, c.reltuples::bigint est_rows,
              pg_total_relation_size(c.oid) bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','S','f','i')),
 col AS (SELECT c.relname r, a.attname col, format_type(a.atttypid,a.atttypmod) typ, a.attnotnull nn,
              encode(sha256(convert_to(pg_get_expr(d.adbin,d.adrelid),'UTF8')),'hex') default_hash, a.attnum pos
         FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
         LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
         WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m') AND a.attnum>0 AND NOT a.attisdropped),
 con AS (SELECT c.relname r, t.conname, t.contype, encode(sha256(convert_to(pg_get_constraintdef(t.oid),'UTF8')),'hex') definition_hash, t.convalidated
         FROM pg_constraint t JOIN pg_class c ON c.oid=t.conrelid WHERE c.relnamespace='public'::regnamespace),
 idx AS (SELECT tablename r, indexname, encode(sha256(convert_to(indexdef,'UTF8')),'hex') definition_hash FROM pg_indexes WHERE schemaname='public'),
 trg AS (SELECT c.relname r, t.tgname, encode(sha256(convert_to(pg_get_triggerdef(t.oid),'UTF8')),'hex') definition_hash, t.tgenabled
         FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal),
 fn AS (SELECT n.nspname s, p.oid::regprocedure::text sig, p.prosecdef secdef, pg_get_userbyid(p.proowner) owner,
              md5(p.prosrc) body_md5, array_to_string(p.proacl,',') acl
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'),
 pol AS (SELECT schemaname, tablename, policyname, cmd, roles::text FROM pg_policies),
 ext AS (SELECT extname, extversion, pg_get_userbyid(extowner) owner FROM pg_extension),
 sch AS (SELECT nspname, pg_get_userbyid(nspowner) owner, array_to_string(nspacl,',') acl,
              has_schema_privilege('public', oid, 'CREATE') public_create
         FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname<>'information_schema'),
 rol AS (SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit, rolconnlimit,
              (rolvaliduntil IS NOT NULL) has_expiry,
              ARRAY(SELECT b.rolname FROM pg_auth_members m JOIN pg_roles b ON b.oid=m.roleid WHERE m.member=r.oid ORDER BY 1) member_of
         FROM pg_roles r WHERE rolname !~ '^pg_' ORDER BY rolname),
 acl AS (SELECT c.relname r, array_to_string(c.relacl,',') relacl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','S','v','m')),
 dacl AS (SELECT pg_get_userbyid(defaclrole) creator, defaclnamespace::regnamespace::text sch, defaclobjtype, array_to_string(defaclacl,',') acl FROM pg_default_acl),
 mig AS (SELECT id FROM public.schema_migrations ORDER BY id),
 lo AS (SELECT count(*) n FROM pg_largeobject_metadata),
 rt AS (SELECT x name, to_regclass('public.'||x) IS NOT NULL present
        FROM unnest(ARRAY['footprint_days','footprint_spend','edge_runs','ai_playbooks','ai_playbook_trades']) x)
SELECT json_build_object(
 'meta',(SELECT row_to_json(v) FROM v), 'relations',(SELECT json_agg(rel) FROM rel), 'columns',(SELECT json_agg(col) FROM col),
 'constraints',(SELECT json_agg(con) FROM con), 'indexes',(SELECT json_agg(idx) FROM idx), 'triggers',(SELECT json_agg(trg) FROM trg),
 'functions',(SELECT json_agg(fn) FROM fn), 'policies',(SELECT json_agg(pol) FROM pol), 'extensions',(SELECT json_agg(ext) FROM ext),
 'schemas',(SELECT json_agg(sch) FROM sch), 'roles',(SELECT json_agg(rol) FROM rol), 'relacl',(SELECT json_agg(acl) FROM acl),
 'default_acl',(SELECT json_agg(dacl) FROM dacl), 'schema_migrations',(SELECT json_agg(id) FROM mig),
 'large_objects',(SELECT n FROM lo), 'runtime_tables',(SELECT json_agg(rt) FROM rt));
