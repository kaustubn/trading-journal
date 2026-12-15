-- After rolling back the feature, preserve the append-only history.
BEGIN;
REVOKE UPDATE (api_key,api_secret,access_token) ON public.broker_credentials FROM kay_runtime;
REVOKE INSERT (actor_id,account_id,request_id) ON credential_audit.replacements FROM kay_runtime;
REVOKE USAGE ON SCHEMA credential_audit FROM kay_runtime;
COMMIT;
