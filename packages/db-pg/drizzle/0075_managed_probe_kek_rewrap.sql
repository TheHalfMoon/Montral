ALTER TABLE "managed_probe_credential_event" DROP CONSTRAINT "managed_probe_credential_event_action_chk";--> statement-breakpoint
ALTER TABLE "managed_probe_credential_event" ADD CONSTRAINT "managed_probe_credential_event_action_chk" CHECK ("managed_probe_credential_event"."action" in ('prepare','verify','activate','retire','revoke','revoke_ack','expire','rewrap'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION montral_managed_probe_credential_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $montral$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'managed_probe_credential is retained for audit' USING ERRCODE = '42501';
  END IF;
  IF OLD.region IS DISTINCT FROM NEW.region
     OR OLD.version_id IS DISTINCT FROM NEW.version_id
     OR OLD.format_version IS DISTINCT FROM NEW.format_version
     OR OLD.algorithm IS DISTINCT FROM NEW.algorithm
     OR OLD.created_by IS DISTINCT FROM NEW.created_by
     OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'invalid managed_probe_credential transition' USING ERRCODE = '42501';
  END IF;
  IF OLD.state IN ('prepared', 'verified', 'active', 'retiring')
     AND NEW.state = OLD.state
     AND NEW.key_version > OLD.key_version
     AND OLD.nonce IS DISTINCT FROM NEW.nonce
     AND OLD.ciphertext IS DISTINCT FROM NEW.ciphertext
     AND OLD.activated_at IS NOT DISTINCT FROM NEW.activated_at
     AND OLD.activated_by IS NOT DISTINCT FROM NEW.activated_by
     AND OLD.retiring_until IS NOT DISTINCT FROM NEW.retiring_until
     AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at
     AND OLD.revoked_by IS NOT DISTINCT FROM NEW.revoked_by
     AND OLD.revoked_at IS NOT DISTINCT FROM NEW.revoked_at
     AND OLD.probe_revocation_acked_at IS NOT DISTINCT FROM NEW.probe_revocation_acked_at THEN
    RETURN NEW;
  END IF;
  IF OLD.key_version IS DISTINCT FROM NEW.key_version
     OR OLD.nonce IS DISTINCT FROM NEW.nonce
     OR OLD.ciphertext IS DISTINCT FROM NEW.ciphertext
     OR NOT (
       (OLD.state = 'prepared' AND NEW.state = 'verified'
         AND NEW.activated_at IS NULL AND NEW.activated_by IS NULL
         AND NEW.retiring_until IS NULL AND NEW.revoked_by IS NULL
         AND NEW.revoked_at IS NULL AND NEW.probe_revocation_acked_at IS NULL
         AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at)
       OR (OLD.state = 'verified' AND NEW.state = 'active'
         AND NEW.activated_at IS NOT NULL AND NEW.activated_by IS NOT NULL
         AND NEW.retiring_until IS NULL AND NEW.revoked_by IS NULL
         AND NEW.revoked_at IS NULL AND NEW.probe_revocation_acked_at IS NULL)
       OR (OLD.state = 'active' AND NEW.state = 'retiring'
         AND OLD.activated_at IS NOT DISTINCT FROM NEW.activated_at
         AND OLD.activated_by IS NOT DISTINCT FROM NEW.activated_by
         AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at
         AND NEW.retiring_until IS NOT NULL
         AND NEW.retiring_until <= clock_timestamp() + interval '15 minutes'
         AND NEW.revoked_by IS NULL AND NEW.revoked_at IS NULL
         AND NEW.probe_revocation_acked_at IS NULL)
       OR (OLD.state IN ('prepared', 'verified', 'active', 'retiring') AND NEW.state = 'revoked'
         AND OLD.activated_at IS NOT DISTINCT FROM NEW.activated_at
         AND OLD.activated_by IS NOT DISTINCT FROM NEW.activated_by
         AND OLD.retiring_until IS NOT DISTINCT FROM NEW.retiring_until
         AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at
         AND NEW.revoked_by IS NOT NULL AND NEW.revoked_at IS NOT NULL
         AND NEW.probe_revocation_acked_at IS NULL)
       OR (OLD.state = 'revoked' AND NEW.state = 'revoked'
         AND OLD.activated_at IS NOT DISTINCT FROM NEW.activated_at
         AND OLD.activated_by IS NOT DISTINCT FROM NEW.activated_by
         AND OLD.retiring_until IS NOT DISTINCT FROM NEW.retiring_until
         AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at
         AND OLD.revoked_by IS NOT DISTINCT FROM NEW.revoked_by
         AND OLD.revoked_at IS NOT DISTINCT FROM NEW.revoked_at
         AND OLD.probe_revocation_acked_at IS NULL
         AND NEW.probe_revocation_acked_at IS NOT NULL)
     ) THEN
    RAISE EXCEPTION 'invalid managed_probe_credential transition' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$montral$;