ALTER TYPE "public"."monitor_type" ADD VALUE IF NOT EXISTS 'grpc';--> statement-breakpoint
ALTER TYPE "public"."monitor_type" ADD VALUE IF NOT EXISTS 'http_chain';--> statement-breakpoint
CREATE TABLE "monitor_dependency" (
	"child_monitor_id" uuid NOT NULL,
	"parent_monitor_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_dependency_pk" PRIMARY KEY("child_monitor_id","parent_monitor_id"),
	CONSTRAINT "monitor_dependency_no_self_chk" CHECK ("monitor_dependency"."child_monitor_id" <> "monitor_dependency"."parent_monitor_id")
);
--> statement-breakpoint
CREATE TABLE "probe_credential" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config_public" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_enc" text NOT NULL,
	"secret_version" integer DEFAULT 1 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "probe_credential_name_chk" CHECK (char_length(trim("probe_credential"."name")) between 1 and 80),
	CONSTRAINT "probe_credential_kind_chk" CHECK ("probe_credential"."kind" in ('oauth2_client_credentials', 'mtls_client_cert'))
);
--> statement-breakpoint
DROP INDEX "incident_open_auto_idx";--> statement-breakpoint
ALTER TABLE "incident" ADD COLUMN "kind" text DEFAULT 'outage' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "assertions" jsonb;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "http_chain" jsonb;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "grpc_service" text;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "grpc_tls" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "probe_credential_id" uuid;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "dependency_mode" text DEFAULT 'any' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "slo_burn_alerts_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "slo_fast_burn_threshold" double precision;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "slo_slow_burn_threshold" double precision;--> statement-breakpoint
ALTER TABLE "monitor_dependency" ADD CONSTRAINT "monitor_dependency_child_monitor_id_monitor_id_fk" FOREIGN KEY ("child_monitor_id") REFERENCES "public"."monitor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_dependency" ADD CONSTRAINT "monitor_dependency_parent_monitor_id_monitor_id_fk" FOREIGN KEY ("parent_monitor_id") REFERENCES "public"."monitor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_dependency" ADD CONSTRAINT "monitor_dependency_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_credential" ADD CONSTRAINT "probe_credential_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_credential" ADD CONSTRAINT "probe_credential_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_credential" ADD CONSTRAINT "probe_credential_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_dependency_parent_idx" ON "monitor_dependency" USING btree ("parent_monitor_id");--> statement-breakpoint
CREATE INDEX "monitor_dependency_org_idx" ON "monitor_dependency" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "probe_credential_org_project_idx" ON "probe_credential" USING btree ("organization_id","project_id");--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_probe_credential_id_probe_credential_id_fk" FOREIGN KEY ("probe_credential_id") REFERENCES "public"."probe_credential"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_slo_burn_active_idx" ON "monitor" USING btree ("organization_id","id") WHERE "monitor"."paused" = false and "monitor"."slo_target_pct" is not null and "monitor"."slo_burn_alerts_enabled" = true;--> statement-breakpoint
UPDATE "incident" SET "kind" = CASE WHEN NOT "auto" THEN 'manual' WHEN "severity" = 'minor' THEN 'latency' ELSE 'outage' END;--> statement-breakpoint
INSERT INTO "monitor_dependency" ("child_monitor_id", "parent_monitor_id", "organization_id") SELECT "id", "depends_on_monitor_id", "organization_id" FROM "monitor" WHERE "depends_on_monitor_id" IS NOT NULL AND "depends_on_monitor_id" <> "id" ON CONFLICT DO NOTHING;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_open_auto_idx" ON "incident" USING btree ("monitor_id","kind") WHERE "incident"."auto" and "incident"."resolved_at" is null and "incident"."monitor_id" is not null;--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_kind_chk" CHECK ("incident"."kind" in ('outage', 'latency', 'slo_burn_fast', 'slo_burn_slow', 'manual'));--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_dependency_mode_chk" CHECK ("monitor"."dependency_mode" in ('any', 'all'));--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_slo_fast_burn_chk" CHECK ("monitor"."slo_fast_burn_threshold" is null or "monitor"."slo_fast_burn_threshold" > 0);--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_slo_slow_burn_chk" CHECK ("monitor"."slo_slow_burn_threshold" is null or "monitor"."slo_slow_burn_threshold" > 0);