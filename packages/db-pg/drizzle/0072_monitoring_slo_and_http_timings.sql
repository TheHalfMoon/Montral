ALTER TABLE "check_result" ADD COLUMN "dns_ms" integer;--> statement-breakpoint
ALTER TABLE "check_result" ADD COLUMN "connect_ms" integer;--> statement-breakpoint
ALTER TABLE "check_result" ADD COLUMN "tls_ms" integer;--> statement-breakpoint
ALTER TABLE "check_result" ADD COLUMN "ttfb_ms" integer;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "slo_target_pct" double precision;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "slo_window_days" integer;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "expected_header_name" text;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "expected_header_value" text;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "max_redirects" integer;--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_slo_target_chk" CHECK ("monitor"."slo_target_pct" is null or ("monitor"."slo_target_pct" >= 50 and "monitor"."slo_target_pct" <= 99.999));--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_slo_window_chk" CHECK ("monitor"."slo_window_days" is null or "monitor"."slo_window_days" in (7, 30, 90));--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_max_redirects_chk" CHECK ("monitor"."max_redirects" is null or ("monitor"."max_redirects" >= 0 and "monitor"."max_redirects" <= 10));