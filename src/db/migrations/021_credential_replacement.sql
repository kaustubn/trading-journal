-- Separately authorized owner operation. Outside the version-pinned public catalog
-- so the previous binary remains usable. Stop on any unexpected prior grant.
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
BEGIN
  IF has_any_column_privilege('kay_runtime','public.broker_credentials','UPDATE')
    OR has_table_privilege('kay_runtime','public.broker_credentials','DELETE,TRUNCATE,TRIGGER')
    OR NOT has_table_privilege('kay_runtime','public.broker_credentials','SELECT')
    OR NOT has_table_privilege('kay_runtime','public.broker_credentials','INSERT')
  THEN RAISE EXCEPTION 'Unexpected credential permissions'; END IF;
END $$;
CREATE SCHEMA credential_audit;
REVOKE ALL ON SCHEMA credential_audit FROM PUBLIC, kay_runtime;
CREATE TABLE credential_audit.replacements (
  actor_id integer NOT NULL,
  account_id integer NOT NULL,
  request_id uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (actor_id,account_id,request_id)
);
REVOKE ALL ON credential_audit.replacements FROM PUBLIC, kay_runtime;
GRANT USAGE ON SCHEMA credential_audit TO kay_runtime;
GRANT INSERT (actor_id,account_id,request_id) ON credential_audit.replacements TO kay_runtime;
GRANT UPDATE (api_key,api_secret,access_token) ON public.broker_credentials TO kay_runtime;
COMMIT;
