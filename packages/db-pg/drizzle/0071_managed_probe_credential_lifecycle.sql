CREATE TABLE "managed_probe_revocation_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"region" text NOT NULL,
	"version_id" uuid,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acked_at" timestamp with time zone,
	"acked_by" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	CONSTRAINT "managed_probe_revocation_outbox_state_chk" CHECK (("managed_probe_revocation_outbox"."state" = 'pending' and "managed_probe_revocation_outbox"."acked_at" is null and "managed_probe_revocation_outbox"."acked_by" is null) or ("managed_probe_revocation_outbox"."state" = 'acked' and "managed_probe_revocation_outbox"."acked_at" is not null and "managed_probe_revocation_outbox"."acked_by" is not null)),
	CONSTRAINT "managed_probe_revocation_outbox_created_by_chk" CHECK (char_length("managed_probe_revocation_outbox"."created_by") between 1 and 200),
	CONSTRAINT "managed_probe_revocation_outbox_acked_by_chk" CHECK ("managed_probe_revocation_outbox"."acked_by" is null or char_length("managed_probe_revocation_outbox"."acked_by") between 1 and 200),
	CONSTRAINT "managed_probe_revocation_outbox_attempts_chk" CHECK ("managed_probe_revocation_outbox"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "managed_probe_credential" DROP CONSTRAINT "managed_probe_credential_state_chk";--> statement-breakpoint
ALTER TABLE "managed_probe_credential_event" DROP CONSTRAINT "managed_probe_credential_event_action_chk";--> statement-breakpoint
DROP INDEX "managed_probe_credential_one_unrevoked_per_region_unique";--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD COLUMN "activated_by" text;--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD COLUMN "retiring_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD COLUMN "probe_revocation_acked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "managed_probe_revocation_outbox" ADD CONSTRAINT "managed_probe_revocation_outbox_region_managed_probe_registration_region_fk" FOREIGN KEY ("region") REFERENCES "public"."managed_probe_registration"("region") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "managed_probe_revocation_outbox_state_created_idx" ON "managed_probe_revocation_outbox" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "managed_probe_revocation_outbox_region_state_idx" ON "managed_probe_revocation_outbox" USING btree ("region","state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "managed_probe_credential_one_staging_per_region_unique" ON "managed_probe_credential" USING btree ("region") WHERE "managed_probe_credential"."state" in ('prepared', 'verified');--> statement-breakpoint
CREATE UNIQUE INDEX "managed_probe_credential_one_active_per_region_unique" ON "managed_probe_credential" USING btree ("region") WHERE "managed_probe_credential"."state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "managed_probe_credential_one_retiring_per_region_unique" ON "managed_probe_credential" USING btree ("region") WHERE "managed_probe_credential"."state" = 'retiring';--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD CONSTRAINT "managed_probe_credential_activated_by_chk" CHECK ("managed_probe_credential"."activated_by" is null or char_length("managed_probe_credential"."activated_by") between 1 and 200);--> statement-breakpoint
ALTER TABLE "managed_probe_credential" ADD CONSTRAINT "managed_probe_credential_state_chk" CHECK (("managed_probe_credential"."state" in ('prepared', 'verified') and "managed_probe_credential"."activated_at" is null and "managed_probe_credential"."activated_by" is null and "managed_probe_credential"."retiring_until" is null and "managed_probe_credential"."revoked_by" is null and "managed_probe_credential"."revoked_at" is null and "managed_probe_credential"."probe_revocation_acked_at" is null) or ("managed_probe_credential"."state" = 'active' and "managed_probe_credential"."activated_at" is not null and "managed_probe_credential"."activated_by" is not null and "managed_probe_credential"."retiring_until" is null and "managed_probe_credential"."revoked_by" is null and "managed_probe_credential"."revoked_at" is null and "managed_probe_credential"."probe_revocation_acked_at" is null) or ("managed_probe_credential"."state" = 'retiring' and "managed_probe_credential"."activated_at" is not null and "managed_probe_credential"."activated_by" is not null and "managed_probe_credential"."retiring_until" is not null and "managed_probe_credential"."revoked_by" is null and "managed_probe_credential"."revoked_at" is null and "managed_probe_credential"."probe_revocation_acked_at" is null) or ("managed_probe_credential"."state" = 'revoked' and "managed_probe_credential"."revoked_by" is not null and "managed_probe_credential"."revoked_at" is not null));--> statement-breakpoint
ALTER TABLE "managed_probe_credential_event" ADD CONSTRAINT "managed_probe_credential_event_action_chk" CHECK ("managed_probe_credential_event"."action" in ('prepare','verify','activate','retire','revoke','revoke_ack','expire'));--> statement-breakpoint
-- Extend credential lifecycle state machine (prepared -> verified -> active -> retiring -> revoked + write-once revocation ack).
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
     OR OLD.key_version IS DISTINCT FROM NEW.key_version
     OR OLD.nonce IS DISTINCT FROM NEW.nonce
     OR OLD.ciphertext IS DISTINCT FROM NEW.ciphertext
     OR OLD.created_by IS DISTINCT FROM NEW.created_by
     OR OLD.created_at IS DISTINCT FROM NEW.created_at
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
--> statement-breakpoint
-- Revocation outbox rows cannot be deleted and only move pending -> acked once.
CREATE FUNCTION montral_managed_probe_revocation_outbox_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $montral$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'managed_probe_revocation_outbox is retained for audit' USING ERRCODE = '42501';
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id
     OR OLD.region IS DISTINCT FROM NEW.region
     OR OLD.version_id IS DISTINCT FROM NEW.version_id
     OR OLD.created_by IS DISTINCT FROM NEW.created_by
     OR OLD.created_at IS DISTINCT FROM NEW.created_at
     OR OLD.state <> 'pending'
     OR NEW.attempts < OLD.attempts
     OR NOT (
       (NEW.state = 'pending' AND NEW.acked_at IS NULL AND NEW.acked_by IS NULL)
       OR (NEW.state = 'acked' AND NEW.acked_at IS NOT NULL AND NEW.acked_by IS NOT NULL)
     ) THEN
    RAISE EXCEPTION 'invalid managed_probe_revocation_outbox transition' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$montral$;
--> statement-breakpoint
CREATE TRIGGER montral_managed_probe_revocation_outbox_guard_trigger
BEFORE UPDATE OR DELETE ON public.managed_probe_revocation_outbox FOR EACH ROW
EXECUTE FUNCTION montral_managed_probe_revocation_outbox_guard();
--> statement-breakpoint
CREATE TRIGGER montral_managed_probe_revocation_outbox_no_truncate_trigger
BEFORE TRUNCATE ON public.managed_probe_revocation_outbox FOR EACH STATEMENT
EXECUTE FUNCTION montral_managed_probe_revocation_outbox_guard();