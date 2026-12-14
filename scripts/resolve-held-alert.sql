-- Supervised maintenance only. Stop and drain all workers before invoking.
-- psql -X -v ON_ERROR_STOP=1 -v owner_id=... -v event_key=... -v attempt=... -v decision=... -v evidence_ref=... -f ...
-- Supply only an independently checked evidence reference, never provider secrets.
BEGIN;
SET LOCAL search_path=pg_catalog,public;
SELECT 1 / pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='public.alert_log'::regclass),'USAGE')::int AS maintenance_owner;
SELECT 1 / pg_try_advisory_xact_lock(723401,1)::int AS scheduler_drained;
WITH resolved AS (
  UPDATE alert_log SET delivery_outcome=:'decision', retry_after=NULL
   WHERE user_id=:'owner_id'::integer AND key=:'event_key' AND attempt_count=:'attempt'::integer
     AND delivery_outcome='held' AND attempt_count>0
     AND :'decision' IN ('accepted','rejected') AND length(trim(:'evidence_ref')) BETWEEN 1 AND 160
   RETURNING user_id,key,attempt_count,delivery_outcome
), receipt AS (
  INSERT INTO app_kv(key,value)
    SELECT 'alert_r:' || md5(json_build_array(user_id,key,attempt_count)::text),
           jsonb_build_object('owner',user_id,'key',key,'attempt',attempt_count,'decision',delivery_outcome,
                              'reference',:'evidence_ref','operator',session_user,'at',clock_timestamp())::text
      FROM resolved RETURNING 1
)
SELECT 1 / count(*)::int AS recorded FROM receipt;
COMMIT;
