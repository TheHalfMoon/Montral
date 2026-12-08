CREATE TABLE "check_rollup_5m" (
	"monitor_id" uuid NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"ok" integer DEFAULT 0 NOT NULL,
	"latency_sum" bigint DEFAULT 0 NOT NULL,
	"latency_n" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "check_rollup_5m_monitor_id_bucket_pk" PRIMARY KEY("monitor_id","bucket")
);
--> statement-breakpoint
ALTER TABLE "check_rollup_5m" ADD CONSTRAINT "check_rollup_5m_monitor_id_monitor_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "check_rollup_5m_bucket_idx" ON "check_rollup_5m" USING btree ("bucket");--> statement-breakpoint
CREATE INDEX "alert_delivery_created_at_idx" ON "alert_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "check_rollup_bucket_idx" ON "check_rollup" USING btree ("bucket");--> statement-breakpoint
CREATE INDEX "incident_resolved_at_idx" ON "incident" USING btree ("resolved_at") WHERE "incident"."status" = 'resolved' and "incident"."resolved_at" is not null;--> statement-breakpoint
CREATE INDEX "monitor_due_active_idx" ON "monitor" USING btree ("next_check_at") WHERE "monitor"."paused" = false;--> statement-breakpoint
CREATE INDEX "rate_limit_window_start_idx" ON "rate_limit" USING btree ("window_start");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "check_result_checked_at_brin" ON "check_result" USING brin ("checked_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "monitor_observation_observed_at_brin" ON "monitor_observation" USING brin ("observed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "monitor_org_proj_lower_name_idx" ON "monitor" USING btree ("organization_id", "project_id", lower("name"), "id");
