import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { BrowserJourney, DomainExpiry, HttpChainConfig, MonitorAssertion } from "@montral/repo";
import { organization, session, user } from "./auth-schema";

export const monitorType = pgEnum("monitor_type", ["http", "tcp", "dns", "heartbeat", "postgres", "mysql", "redis", "websocket", "domain", "certificate", "ping", "browser", "grpc", "http_chain"]);
export const monitorStatus = pgEnum("monitor_status", ["pending", "up", "degraded", "down", "paused"]);
export const incidentStatus = pgEnum("incident_status", ["investigating", "identified", "monitoring", "resolved"]);
export const incidentUpdateVisibility = pgEnum("incident_update_visibility", ["public", "internal"]);
export const incidentSeverity = pgEnum("incident_severity", ["minor", "major"]);
export const channelType = pgEnum("channel_type", ["email", "slack", "telegram", "webhook", "pagerduty", "lark", "push", "discord", "teams", "ntfy", "googlechat", "mattermost", "gotify", "pushover"]);

/** Per-user, per-workspace onboarding dismissal. Counts/step completion are derived live. */
export const onboardingDismissal = pgTable("onboarding_dismissal", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ name: "onboarding_dismissal_pk", columns: [t.organizationId, t.userId] })]);

/** A project groups monitors, status pages, channels and maintenance inside one workspace (organization). */
export const project = pgTable(
  "project",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Repeat a push alert every N minutes until the incident is acknowledged or resolved; null = off. */
    reminderIntervalMin: integer("reminder_interval_min"),
    /** Whether repeats also go to email channels (push channels always get them when repeats are on). */
    reminderEmail: boolean("reminder_email").notNull().default(false),
    /** Ordered escalation steps: [{ channelIds, escalateAfterMin }], minutes counted from the start of the incident. */
    escalation: jsonb("escalation").$type<{ channelIds: string[]; escalateAfterMin: number; userIds?: string[]; scheduleIds?: string[] }[]>().notNull().default([]),
    /** Last incident number handed out in this project; bumped atomically when an incident is created. */
    incidentSeq: integer("incident_seq").notNull().default(0),
  },
  (t) => [index("project_org_idx").on(t.organizationId)],
);

const projectRef = () => uuid("project_id").references(() => project.id, { onDelete: "cascade" });

export const probeCredential = pgTable(
  "probe_credential",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    name: text("name").notNull(),
    kind: text("kind").$type<"oauth2_client_credentials" | "mtls_client_cert">().notNull(),
    configPublic: jsonb("config_public").$type<Record<string, unknown>>().notNull().default({}),
    secretEnc: text("secret_enc").notNull(),
    secretVersion: integer("secret_version").notNull().default(1),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("probe_credential_org_project_idx").on(t.organizationId, t.projectId),
    check("probe_credential_name_chk", sql`char_length(trim(${t.name})) between 1 and 80`),
    check("probe_credential_kind_chk", sql`${t.kind} in ('oauth2_client_credentials', 'mtls_client_cert')`),
  ],
);

export const monitor = pgTable(
  "monitor",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    importSource: text("import_source"),
    importSourceId: text("import_source_id"),
    name: text("name").notNull(),
    type: monitorType("type").notNull().default("http"),
    /** URL for http, ws(s):// URL for websocket, host:port for tcp / postgres / mysql / redis, hostname for dns, host or host:port for certificate, hostname or IP address for ping, start URL (the first goto step) for browser. */
    target: text("target").notNull(),
    method: text("method").notNull().default("GET"),
    requestBody: text("request_body"),
    // expiry warning window for both domain and certificate monitors; the column name predates certificate checks
    domainExpiryWarnDays: integer("domain_expiry_warn_days").notNull().default(30),
    domainExpiry: jsonb("domain_expiry").$type<DomainExpiry>(),
    expectedStatus: integer("expected_status").notNull().default(200),
    intervalSec: integer("interval_sec").notNull().default(60),
    timeoutMs: integer("timeout_ms").notNull().default(10000),
    /** consecutive failures before an incident is opened */
    failureThreshold: integer("failure_threshold").notNull().default(3),
    recoveryThreshold: integer("recovery_threshold").notNull().default(1),
    consecutiveSuccesses: integer("consecutive_successes").notNull().default(0),
    regions: text("regions").array().notNull().default(["auto"]),
    status: monitorStatus("status").notNull().default("pending"),
    /** When `status` last changed: the start of the current streak, which bounds what counts as handled during it. */
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }).notNull().defaultNow(),
    /** due time the claim of the run that started last had assigned; a redelivered queue message carries the same one */
    lastRunToken: timestamp("last_run_token", { withTimezone: true }),
    /** Claim order is independent of the interval and heartbeat deadline. */
    runGeneration: integer("run_generation").notNull().default(0),
    coverageRevision: integer("coverage_revision").notNull().default(0),
    coverageGeneration: integer("coverage_generation").notNull().default(0),
    coverageHeartbeatVersion: integer("coverage_heartbeat_version").notNull().default(0),
    lastRunGeneration: integer("last_run_generation").notNull().default(0),
    /**
     * Run coalescing: `run_generation` as it stood when the check behind the latest recorded result STARTED. Every run up
     * to this generation was claimed before that check began, so one of them that starts later would only repeat it
     * and is skipped (beginRuns). A check that started before a claim never supersedes it, however late it finishes.
     */
    checkedThroughGeneration: integer("checked_through_generation").notNull().default(0),
    /** when that check started; it supersedes a claimed run only for half an interval (a backlog, not a late schedule) */
    checkedStartedAt: timestamp("checked_started_at", { withTimezone: true }),
    /** `run_generation` when the latest scheduled run started (beginRuns); recordObservation copies it to the above */
    runStartedThroughGeneration: integer("run_started_through_generation").notNull().default(0),
    /** when the latest scheduled run started (beginRuns); a run started this recently that has not recorded is in flight */
    runStartedAt: timestamp("run_started_at", { withTimezone: true }),
    paused: boolean("paused").notNull().default(false),
    heartbeatToken: text("heartbeat_token"),
    /** http: response body must contain (or, with keywordMode "absent", must not contain) this text; websocket: the first message back */
    keyword: text("keyword"),
    keywordMode: text("keyword_mode").notNull().default("contains"),
    /** http: path of one value in a JSON response body (dot keys, [index], ["quoted key"]); null = no JSON assertion */
    jsonPath: text("json_path"),
    /** http: text the value at json_path must equal or contain; unused by json_match "exists" */
    jsonExpected: text("json_expected"),
    jsonMatch: text("json_match").$type<"equals" | "contains" | "exists">().notNull().default("equals"),
    /** http, with a redirect status expected: where the redirect must lead (absolute URL, or a path on the target's site) */
    expectedLocation: text("expected_location"),
    /** http: extra request headers (also used for bearer / basic auth) */
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    /** websocket: text sent once the connection is open; a reply must then come back */
    wsMessage: text("ws_message"),
    /** browser: the declarative journey (steps, total timeout, screenshot policy); validated by the API, never user code */
    browser: jsonb("browser").$type<BrowserJourney>(),
    /** browser: secret name -> AES-GCM ciphertext (key derived from BETTER_AUTH_SECRET); never returned by the API */
    browserSecrets: jsonb("browser_secrets").$type<Record<string, string>>().notNull().default({}),
    /** browser: since when the monitor's checks have not been running (runtime errors or capacity); null while they run */
    uncheckedSince: timestamp("unchecked_since", { withTimezone: true }),
    /** browser: when the owners/admins digest covering the current unchecked streak went out; null until it has */
    uncheckedNotifiedAt: timestamp("unchecked_notified_at", { withTimezone: true }),
    /** browser: bumped whenever the secrets change; a run started on an older version keeps no screenshot */
    browserSecretsVersion: integer("browser_secrets_version").notNull().default(0),
    /** browser: start of the current capacity-deferral streak (null while checks run); judged against the interval */
    deferredSince: timestamp("deferred_since", { withTimezone: true }),
    /** browser: when the current streak last stored a 'deferred' run (at most one per interval, so retries never fill the history) */
    lastDeferredRunAt: timestamp("last_deferred_run_at", { withTimezone: true }),
    dnsRecordType: text("dns_record_type").$type<"A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS">().notNull().default("A"),
    dnsExpectedValue: text("dns_expected_value"),
    dnsMatchMode: text("dns_match_mode").$type<"exact" | "contains">().notNull().default("exact"),
    /** heartbeat: how long after the expected ping we wait before declaring it missed */
    graceSec: integer("grace_sec").notNull().default(0),
    /** alert only these channels; empty = every enabled channel in the org */
    channelIds: uuid("channel_ids").array().notNull().default([]),
    /** free-form labels for grouping and filtering */
    tags: text("tags").array().notNull().default([]),
    /** a successful check slower than this marks the monitor "degraded" */
    slowThresholdMs: integer("slow_threshold_ms").notNull().default(1500),
    /** open a "slow" incident after this many consecutive slow checks; 0 = never alert on latency */
    slowAlertAfter: integer("slow_alert_after").notNull().default(0),
    consecutiveSlow: integer("consecutive_slow").notNull().default(0),
    /** while this monitor is down, a failure of this one opens no incident and sends no alert (same project, never a cycle) */
    dependsOnMonitorId: uuid("depends_on_monitor_id").references((): AnyPgColumn => monitor.id, { onDelete: "set null" }),
    /** several regions: this many must fail before the monitor goes down; 0 = a majority of the regions that answered */
    minRegionsFailing: integer("min_regions_failing").notNull().default(0),
    /** a workspace escalation policy that drives this monitor's escalation instead of the project's levels; null = the project's */
    escalationPolicyId: uuid("escalation_policy_id").references((): AnyPgColumn => escalationPolicy.id, { onDelete: "set null" }),
    /** optional availability SLO objective percentage (50–99.999) evaluated over sloWindowDays */
    sloTargetPct: doublePrecision("slo_target_pct"),
    /** rolling SLO evaluation window in days (7, 30, or 90) */
    sloWindowDays: integer("slo_window_days"),
    /** optional HTTP response header assertion name (case-insensitive) */
    expectedHeaderName: text("expected_header_name"),
    /** optional trimmed response header value required when expectedHeaderName is set; null requires presence only */
    expectedHeaderValue: text("expected_header_value"),
    /** optional per-monitor HTTP redirect hop cap (0–10); null uses deployment default */
    maxRedirects: integer("max_redirects"),
    /** ordered structured assertions evaluated across HTTP/chain responses */
    assertions: jsonb("assertions").$type<MonitorAssertion[]>(),
    /** declarative 1-5 step HTTP transaction sequence */
    httpChain: jsonb("http_chain").$type<HttpChainConfig>(),
    /** gRPC Health/Check service name */
    grpcService: text("grpc_service"),
    /** gRPC TLS mode (true = TLS + ALPN h2, false = h2c) */
    grpcTls: boolean("grpc_tls").notNull().default(true),
    /** optional encrypted OAuth2 or mTLS credential */
    probeCredentialId: uuid("probe_credential_id").references(() => probeCredential.id, { onDelete: "restrict" }),
    /** DAG dependency quorum mode ("any" or "all") */
    dependencyMode: text("dependency_mode").$type<"any" | "all">().notNull().default("any"),
    /** active dual-window SLO burn-rate alerting opt-in */
    sloBurnAlertsEnabled: boolean("slo_burn_alerts_enabled").notNull().default(false),
    sloFastBurnThreshold: doublePrecision("slo_fast_burn_threshold"),
    sloSlowBurnThreshold: doublePrecision("slo_slow_burn_threshold"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("monitor_org_idx").on(t.organizationId), index("monitor_due_idx").on(t.nextCheckAt), index("monitor_due_active_idx").on(t.nextCheckAt).where(sql`${t.paused} = false`),
    index("monitor_slo_burn_active_idx").on(t.organizationId, t.id).where(sql`${t.paused} = false and ${t.sloTargetPct} is not null and ${t.sloBurnAlertsEnabled} = true`),
    uniqueIndex("monitor_import_source_unique").on(t.organizationId, t.projectId, t.importSource, t.importSourceId),
    check("monitor_json_match_chk", sql`${t.jsonMatch} in ('equals', 'contains', 'exists')`),
    check("monitor_slo_target_chk", sql`${t.sloTargetPct} is null or (${t.sloTargetPct} >= 50 and ${t.sloTargetPct} <= 99.999)`),
    check("monitor_slo_window_chk", sql`${t.sloWindowDays} is null or ${t.sloWindowDays} in (7, 30, 90)`),
    check("monitor_max_redirects_chk", sql`${t.maxRedirects} is null or (${t.maxRedirects} >= 0 and ${t.maxRedirects} <= 10)`),
    check("monitor_dependency_mode_chk", sql`${t.dependencyMode} in ('any', 'all')`),
    check("monitor_slo_fast_burn_chk", sql`${t.sloFastBurnThreshold} is null or ${t.sloFastBurnThreshold} > 0`),
    check("monitor_slo_slow_burn_chk", sql`${t.sloSlowBurnThreshold} is null or ${t.sloSlowBurnThreshold} > 0`)],
);

export const monitorDependency = pgTable(
  "monitor_dependency",
  {
    childMonitorId: uuid("child_monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    parentMonitorId: uuid("parent_monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "monitor_dependency_pk", columns: [t.childMonitorId, t.parentMonitorId] }),
    index("monitor_dependency_parent_idx").on(t.parentMonitorId),
    index("monitor_dependency_org_idx").on(t.organizationId),
    check("monitor_dependency_no_self_chk", sql`${t.childMonitorId} <> ${t.parentMonitorId}`),
  ],
);

/** Append-only observations and configuration fences. No historical backfill from mutable status or incidents. */
export const monitorObservation = pgTable("monitor_observation", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  state: text("state").$type<"up" | "down" | "degraded" | "paused" | "unknown">().notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true }),
  maintenanceUntil: timestamp("maintenance_until", { withTimezone: true }),
  revision: integer("revision").notNull(),
  generation: integer("generation"),
  intervalSec: integer("interval_sec"),
  graceSec: integer("grace_sec"),
  timeoutMs: integer("timeout_ms"),
}, (t) => [index("monitor_observation_time_idx").on(t.monitorId, t.observedAt, t.id)]);

export const rdapCache = pgTable("rdap_cache", { key: text("key").primaryKey(), value: jsonb("value").$type<unknown>().notNull(), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull() }, (t) => [index("rdap_cache_expiry_idx").on(t.expiresAt)]);

export const checkResult = pgTable(
  "check_result",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    region: text("region").notNull().default("auto"),
    ok: boolean("ok").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    dnsMs: integer("dns_ms"),
    connectMs: integer("connect_ms"),
    tlsMs: integer("tls_ms"),
    ttfbMs: integer("ttfb_ms"),
    error: text("error"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("check_result_monitor_time_idx").on(t.monitorId, t.checkedAt)],
);

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (v) => Buffer.from(v),
  fromDriver: (v) => new Uint8Array(v),
});

/**
 * One run of a browser check: per-step timings, the failing step and a fixed error, what the run measured, and (only
 * when the monitor asks for it, on failure) a small PNG with secret fields masked. Bounded per monitor by the repo
 * (latest runs only; screenshots only on the newest of them) and by age in purgeExpired.
 */
export const browserCheckRun = pgTable(
  "browser_check_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    ok: boolean("ok").notNull(),
    /** 0-based index of the step that failed; null when every step passed or the run was stopped as a whole */
    failedStep: integer("failed_step"),
    error: text("error"),
    durationMs: integer("duration_ms").notNull(),
    steps: jsonb("steps").$type<{ action: string; ms: number; ok: boolean }[]>().notNull().default([]),
    blockedRequests: integer("blocked_requests").notNull().default(0),
    peakRssMb: integer("peak_rss_mb"),
    cpuMs: integer("cpu_ms"),
    screenshot: bytea("screenshot"),
    /** run: the journey ran; deferred: capacity (server or workspace) was full; error: the browser runtime failed (runner
     * unreachable or refusing, Chromium not starting, no report). Deferred and error runs keep a monitor visibly unchecked. */
    kind: text("kind").$type<"run" | "deferred" | "error">().notNull().default("run"),
    /** the journey typed stored secrets: its screenshot is for owners and admins only, whatever the monitor holds later */
    usedSecrets: boolean("used_secrets").notNull().default(false),
  },
  (t) => [index("browser_check_run_monitor_time_idx").on(t.monitorId, t.createdAt), check("browser_check_run_screenshot_size_chk", sql`octet_length(${t.screenshot}) <= 204800`),
    check("browser_check_run_kind_chk", sql`${t.kind} in ('run', 'deferred', 'error')`)],
);

/** Pre-aggregated check results per monitor and hour: uptime and latency stats read this instead of scanning check_result. */
export const checkRollup = pgTable(
  "check_rollup",
  {
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    bucket: timestamp("bucket", { withTimezone: true }).notNull(),
    total: integer("total").notNull().default(0),
    ok: integer("ok").notNull().default(0),
    latencySum: bigint("latency_sum", { mode: "number" }).notNull().default(0),
    latencyN: integer("latency_n").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.bucket] }), index("check_rollup_bucket_idx").on(t.bucket)],
);

/** 5-minute run-level rollups (short-lived) used by fast-window burn-rate alerts without counting N regions as N runs. */
export const checkRollup5m = pgTable(
  "check_rollup_5m",
  {
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    bucket: timestamp("bucket", { withTimezone: true }).notNull(),
    total: integer("total").notNull().default(0),
    ok: integer("ok").notNull().default(0),
    latencySum: bigint("latency_sum", { mode: "number" }).notNull().default(0),
    latencyN: integer("latency_n").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.bucket] }), index("check_rollup_5m_bucket_idx").on(t.bucket)],
);

export const incident = pgTable(
  "incident",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    monitorId: uuid("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    /** The project the incident belongs to; it keeps it when its monitor is deleted. */
    projectId: projectRef(),
    /** Sequential number inside the project (INC-12). */
    number: integer("number"),
    title: text("title").notNull(),
    status: incidentStatus("status").notNull().default("investigating"),
    severity: incidentSeverity("severity").notNull().default("major"),
    kind: text("kind").$type<"outage" | "latency" | "slo_burn_fast" | "slo_burn_slow" | "manual">().notNull().default("outage"),
    auto: boolean("auto").notNull().default(false),
    assigneeId: text("assignee_id").references(() => user.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** short human-readable reason an automatic incident opened or was reopened ("3 of 3 regions failed") */
    evaluationNote: text("evaluation_note"),
    /** When the next repeat alert is due; null once acknowledged, resolved, capped or when repeats are off. */
    nextReminderAt: timestamp("next_reminder_at", { withTimezone: true }),
    reminderCount: integer("reminder_count").notNull().default(0),
    /** How many escalation steps have fired, and when the next one is due (null = none left). */
    escalationLevel: integer("escalation_level").notNull().default(0),
    nextEscalationAt: timestamp("next_escalation_at", { withTimezone: true }),
    /** Short cause, written once it is known. Public once the incident is resolved and the write-up is published. */
    rootCause: text("root_cause"),
    /** Longer write-up (markdown or plain text). Public once the incident is resolved and the write-up is published. */
    postmortem: text("postmortem"),
    /** When a person chose to show the root cause and postmortem on the status page; null keeps them private. */
    postmortemPublishedAt: timestamp("postmortem_published_at", { withTimezone: true }),
  },
  (t) => [
    index("incident_org_idx").on(t.organizationId, t.startedAt),
    // the flap, reopen and "handled by a person" lookups all start from one monitor's recent incidents
    index("incident_monitor_idx").on(t.monitorId, t.startedAt),
    uniqueIndex("incident_project_number_idx").on(t.projectId, t.number),
    // at most one open automatic outage, latency, fast burn, or slow burn incident per monitor
    uniqueIndex("incident_open_auto_idx")
      .on(t.monitorId, t.kind)
      .where(sql`${t.auto} and ${t.resolvedAt} is null and ${t.monitorId} is not null`),
    check("incident_kind_chk", sql`${t.kind} in ('outage', 'latency', 'slo_burn_fast', 'slo_burn_slow', 'manual')`),
    index("incident_resolved_at_idx").on(t.resolvedAt).where(sql`${t.status} = 'resolved' and ${t.resolvedAt} is not null`),
  ],
);

export const incidentUpdate = pgTable(
  "incident_update",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    incidentId: uuid("incident_id").notNull().references(() => incident.id, { onDelete: "cascade" }),
    status: incidentStatus("status").notNull(),
    body: text("body").notNull(),
    /** "internal" updates are visible to the team only: never on status pages, feeds or subscriber emails. */
    visibility: incidentUpdateVisibility("visibility").notNull().default("public"),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    /** Written by a person (session, API key or agent), as opposed to the checks. Survives the author's account being deleted. */
    byPerson: boolean("by_person").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("incident_update_incident_idx").on(t.incidentId, t.createdAt)],
);

export const alertChannel = pgTable("alert_channel", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  projectId: projectRef(),
  type: channelType("type").notNull(),
  name: text("name").notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  /** New monitors (of the channel's project, or of every project for a workspace-wide channel) start out alerting this channel. */
  autoEnable: boolean("auto_enable").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A phone registered for push alerts. Belongs to a user, not to a channel: a `push` channel reaches every member's devices. */
export const pushDevice = pgTable(
  "push_device",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** the APNs device token (hex); one device is one row, whoever registered it last owns it */
    token: text("token").notNull(),
    platform: text("platform").notNull().default("ios"),
    /** sandbox | production: which APNs host the token belongs to */
    environment: text("environment").notNull().default("production"),
    locale: text("locale"),
    name: text("name"),
    /** opted in to critical alerts: a "down" push may break through Do Not Disturb */
    critical: boolean("critical").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("push_device_token_idx").on(t.token), index("push_device_user_idx").on(t.userId)],
);

/** One row per attempt to notify a channel (or the subscribers of a status page), kept for the workspace's retention window. */
export const alertDelivery = pgTable(
  "alert_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    /** no foreign key: the log outlives a removed channel, so the name and type are snapshotted */
    channelId: uuid("channel_id"),
    channelName: text("channel_name").notNull(),
    channelType: text("channel_type").notNull(),
    /** incident.opened | incident.resolved | test | subscribers */
    kind: text("kind").notNull(),
    incidentId: uuid("incident_id"),
    monitorName: text("monitor_name"),
    ok: boolean("ok").notNull(),
    error: text("error"),
    /** pending | sending | sent | failed | skipped; null on rows written before delivery states existed */
    status: text("status").$type<"pending" | "sending" | "sent" | "failed" | "skipped">(),
    /** human reason shown next to the status, e.g. "failed: HTTP 500" or "skipped: channel disabled" */
    statusMessage: text("status_message"),
    /** set when a worker took the row (pending -> sending); a row stuck in sending is handed back after a few minutes */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    emailQuotaAttempted: boolean("email_quota_attempted").notNull().default(false),
    /** set when the incident was acknowledged after this alert went out */
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(1),
    /** set while a failed incident alert is waiting for another attempt */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /** set when retries are exhausted and the failed delivery enters the dead-letter state */
    deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
    /** original failed/dead-lettered delivery id when manually replayed */
    replayedFromId: uuid("replayed_from_id").references((): AnyPgColumn => alertDelivery.id, { onDelete: "set null" }),
    /** a person notified directly (on call, or named in an escalation step) rather than through a channel; no foreign key, like channel_id */
    targetUserId: text("target_user_id"),
    /** domain.* notices: the status page they are about (no foreign key: the log outlives a removed page) */
    statusPageId: uuid("status_page_id"),
    /** one row per event and recipient: a second insert with the same key is ignored (custom-domain notices) */
    dedupeKey: text("dedupe_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("alert_delivery_org_time_idx").on(t.organizationId, t.createdAt), index("alert_delivery_retry_idx").on(t.nextAttemptAt), index("alert_delivery_status_idx").on(t.status, t.claimedAt), index("alert_delivery_incident_idx").on(t.incidentId),
    index("alert_delivery_dead_letter_idx").on(t.organizationId, t.deadLetteredAt).where(sql`${t.deadLetteredAt} is not null`),
    uniqueIndex("alert_delivery_dedupe_idx").on(t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
    index("alert_delivery_created_at_idx").on(t.createdAt)],
);

/** Per-workspace preferences; a missing row means defaults. */
export const workspaceSetting = pgTable(
  "workspace_setting",
  {
    organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "cascade" }),
    alertLogRetentionDays: integer("alert_log_retention_days").notNull().default(30),
    /** raw check results older than this are deleted (hourly rollups are kept for a year regardless) */
    checkRetentionDays: integer("check_retention_days").notNull().default(90),
    /** resolved incidents older than this are deleted; open incidents are never automatically pruned */
    incidentRetentionDays: integer("incident_retention_days").notNull().default(365),
    /** opt-in: email the owners a summary of the previous month on the first days of each month */
    monthlyReport: boolean("monthly_report").notNull().default(false),
    /** the month (YYYY-MM) a report was last claimed for, so each month is sent once */
    lastReportMonth: text("last_report_month"),
  },
  (t) => [check("workspace_setting_incident_retention_chk", sql`${t.incidentRetentionDays} between 30 and 3650`)],
);

/** Durable accounting boundary for one owner/month: NOT yet connected to production SMTP.
 * It is intentionally impossible to transition attempted -> prepared for automatic replay.
 * Recipient addresses are stored only for authorized owner notifications; never log them. */
export const monthlyReportRecipient = pgTable("monthly_report_recipient", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  reportMonth: text("report_month").notNull(),
  recipientUserId: text("recipient_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  recipientEmail: text("recipient_email").notNull(),
  locale: text("locale"),
  state: text("state").notNull().default("prepared"),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ name: "monthly_report_recipient_pk", columns: [t.organizationId, t.reportMonth, t.recipientUserId] }),
  index("monthly_report_recipient_org_month_state_idx").on(t.organizationId, t.reportMonth, t.state),
  check("monthly_report_recipient_state_chk", sql`${t.state} in ('prepared', 'attempted', 'accepted', 'uncertain', 'skipped')`),
  check("monthly_report_recipient_month_chk", sql`${t.reportMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  check("monthly_report_recipient_attempt_chk", sql`(${t.state} = 'prepared' and ${t.attemptedAt} is null and ${t.decidedAt} is null) or (${t.state} = 'attempted' and ${t.attemptedAt} is not null and ${t.decidedAt} is null) or (${t.state} in ('accepted', 'uncertain', 'skipped') and ${t.attemptedAt} is not null and ${t.decidedAt} is not null)`),
]);

/** Staged-only, once-frozen report content shared by all recipients of a workspace/month.
 * Never log monitor names; cascades on workspace deletion. */
export const monthlyReportContent = pgTable("monthly_report_content", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  reportMonth: text("report_month").notNull(),
  workspaceName: text("workspace_name").notNull(),
  components: jsonb("components").$type<import("@montral/repo").MonthlyComponent[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ name: "monthly_report_content_pk", columns: [t.organizationId, t.reportMonth] }),
  check("monthly_report_content_month_chk", sql`${t.reportMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  check("monthly_report_content_components_chk", sql`jsonb_typeof(${t.components})='array' and jsonb_array_length(${t.components})>0`),
  check("monthly_report_content_name_chk", sql`length(trim(${t.workspaceName})) > 0`),
]);

/** Staged-only, immutable evidence digest of one reviewed monthly delivery.
 * No raw provider reference, email address, secret or message body stored.
 * The actor is nullable on user deletion; workspace and recipient cascade. */
export const monthlyReportReconciliation = pgTable("monthly_report_reconciliation", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  reportMonth: text("report_month").notNull(),
  recipientUserId: text("recipient_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  previousState: text("previous_state").notNull(),
  decision: text("decision").notNull(),
  evidenceSha256: text("evidence_sha256").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ name: "monthly_report_reconciliation_pk", columns: [t.organizationId, t.reportMonth, t.recipientUserId] }),
  index("monthly_report_reconciliation_org_month_idx").on(t.organizationId, t.reportMonth),
  check("monthly_report_reconciliation_month_chk", sql`${t.reportMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  check("monthly_report_reconciliation_prev_chk", sql`${t.previousState} in ('attempted','uncertain')`),
  check("monthly_report_reconciliation_decision_chk", sql`${t.decision} in ('provider_accepted','unresolved')`),
  check("monthly_report_reconciliation_sha_chk", sql`${t.evidenceSha256} ~ '^[0-9a-f]{64}$'`),
]);

/** While a window is active, monitors it covers keep being checked but open no incidents and send no alerts. */
export const maintenanceWindow = pgTable(
  "maintenance_window",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    name: text("name").notNull(),
    seriesId: uuid("series_id"),
    recurrence: jsonb("recurrence").$type<import("@montral/repo").MaintenanceRecurrence>(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** empty = all monitors in the org */
    monitorIds: uuid("monitor_ids").array().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("maintenance_org_idx").on(t.organizationId, t.startsAt), index("maintenance_series_idx").on(t.organizationId, t.seriesId)],
);

export const statusPage = pgTable(
  "status_page",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    /**
     * A hostname (lowercase FQDN) the page is served on by the self-hosted Node server, once DNS proves control of it:
     * a TXT record `_montral-challenge.<domain>` holding `customDomainToken`. Unverified domains are never routed.
     */
    customDomain: text("custom_domain"),
    /** the TXT value that proves control of `customDomain`; replaced whenever the domain is set (public once in DNS) */
    customDomainToken: text("custom_domain_token"),
    /** when the TXT record last matched; null = not verified (setting the domain again resets it) */
    customDomainVerifiedAt: timestamp("custom_domain_verified_at", { withTimezone: true }),
    /** when the scheduler last re-checked the TXT record of a verified domain (null = not since it was verified) */
    customDomainCheckedAt: timestamp("custom_domain_checked_at", { withTimezone: true }),
    /** first re-check of the current failing streak; null while the record keeps matching */
    customDomainFailingSince: timestamp("custom_domain_failing_since", { withTimezone: true }),
    /** consecutive failed re-checks in the current streak */
    customDomainFailures: integer("custom_domain_failures").notNull().default(0),
    /** outcome of the last failed re-check ("missing" | "mismatch" | "lookup_failed"); kept after a withdrawal */
    customDomainCheckError: text("custom_domain_check_error", { enum: ["missing", "mismatch", "lookup_failed"] }),
    /**
     * Outbox for owner/admin emails about this domain: set by the re-check in the same UPDATE that withdraws the domain
     * ("domain.withdrawn") or records the second failure of a streak ("domain.failing"); cleared in the statement that
     * queues the emails. A crash between the two cannot lose a notice: the next re-check round queues it.
     */
    customDomainNotice: text("custom_domain_notice", { enum: ["domain.withdrawn", "domain.failing"] }),
    theme: text("theme").notNull().default("light"),
    showLatency: boolean("show_latency").notNull().default(true),
    externalUrl: text("external_url"),
    hideBranding: boolean("hide_branding").notNull().default(false),
    /** uptime bars are green at or above this percentage, amber at or above `uptimeWarnPct`, red below */
    uptimeOkPct: doublePrecision("uptime_ok_pct").notNull().default(99.9),
    uptimeWarnPct: doublePrecision("uptime_warn_pct").notNull().default(98),
    /** whether the public MCP tools may serve this page */
    mcpEnabled: boolean("mcp_enabled").notNull().default(true),
    /** subscribers get a reminder this many hours before maintenance starts; 0 turns it off */
    maintenanceReminderHours: integer("maintenance_reminder_hours").notNull().default(24),
    /**
     * "public": anyone; "members": only signed-in members of the page's workspace (everyone else gets 404);
     * "password": members, or anyone who unlocks it with the page password or a share link.
     */
    visibility: text("visibility", { enum: ["public", "members", "password"] }).notNull().default("public"),
    /** PBKDF2 hash of the page password ("pbkdf2-sha256$iterations$salt$hash"); never returned by the API */
    accessPasswordHash: text("access_password_hash"),
    /** bumped to sign every visitor out: access cookies carry the version they were issued for */
    accessVersion: integer("access_version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("status_page_slug_idx").on(t.slug),
    // Only a verified domain is exclusive: an unverified claim cannot squat a name its owner later proves in DNS.
    uniqueIndex("status_page_custom_domain_verified_idx").on(t.customDomain).where(sql`${t.customDomainVerifiedAt} is not null`),
    check("status_page_visibility_chk", sql`${t.visibility} in ('public', 'members', 'password')`),
    check("status_page_password_chk", sql`${t.visibility} <> 'password' or ${t.accessPasswordHash} is not null`),
  ],
);

/** Revocable, expiring links that let someone outside the workspace open a non-public status page. */
export const statusPageShareLink = pgTable(
  "status_page_share_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    /** SHA-256 of the link's secret token; the token itself is shown once and never stored */
    tokenHash: text("token_hash").notNull(),
    label: text("label"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("status_page_share_link_token_idx").on(t.tokenHash), index("status_page_share_link_page_idx").on(t.statusPageId)],
);

/**
 * Who changed what in a workspace (apps/api/src/audit.ts). Append-only: a trigger refuses UPDATE, TRUNCATE and DELETE,
 * except retention pruning through montral_prune_audit() and the cascade when the workspace itself is deleted.
 * `changes` holds field names (and allowlisted non-secret values) only, never passwords, tokens, keys or channel URLs.
 * project_id, actor_id and target_id carry no foreign keys on purpose: the record outlives what it describes.
 */
export const auditEvent = pgTable(
  "audit_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id"),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    /** the user's email or the API key's name at the time of the action */
    actorLabel: text("actor_label"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    changes: jsonb("changes").$type<{ fields: string[]; values?: Record<string, string | number | boolean | null> }>(),
    ip: text("ip"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_event_org_created_idx").on(t.organizationId, t.createdAt.desc(), t.id.desc()),
    index("audit_event_org_target_idx").on(t.organizationId, t.targetType, t.targetId),
    // retention prunes the oldest rows first, in bounded batches, across every workspace
    index("audit_event_created_idx").on(t.createdAt),
    check("audit_event_actor_type_chk", sql`${t.actorType} in ('user', 'api_key', 'system')`),
    check("audit_event_action_chk", sql`${t.action} ~ '^[a-z_]+(\\.[a-z_]+)+$' and length(${t.action}) <= 64`),
    check("audit_event_changes_chk", sql`${t.changes} is null or (jsonb_typeof(${t.changes}) = 'object' and octet_length(${t.changes}::text) <= 4096)`),
  ],
);

/**
 * Single sign-on (OpenID Connect) for one workspace, configured by its owner (apps/api/src/sso-*.ts). The client secret
 * is stored AES-256-GCM encrypted with a key derived from BETTER_AUTH_SECRET and bound to the row id; the API never
 * returns it. At most one connection per workspace.
 */
export const ssoConnection = pgTable(
  "sso_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretEnc: text("client_secret_enc").notNull(),
    /** the token endpoint discovery named when the secret was entered: the secret is only ever sent there */
    tokenEndpoint: text("token_endpoint"),
    /** role given to people provisioned on their first SSO sign-in; never owner */
    defaultRole: text("default_role").notNull().default("member"),
    /** members other than the owner may only use this workspace through this connection */
    requireSso: boolean("require_sso").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sso_connection_org_uidx").on(t.organizationId),
    check("sso_connection_role_chk", sql`${t.defaultRole} in ('member', 'admin')`),
    check("sso_connection_issuer_chk", sql`length(${t.issuer}) between 8 and 500`),
    check("sso_connection_client_chk", sql`length(${t.clientId}) between 1 and 255`),
  ],
);

/**
 * Email domains a connection may sign in and provision. A domain counts only once its TXT record was verified, and a
 * verified domain belongs to one connection on the whole instance.
 */
export const ssoDomain = pgTable(
  "sso_domain",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id").notNull().references(() => ssoConnection.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    /** published in DNS, so not a secret: only unguessable */
    token: text("token").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    /** periodic re-verification (same policy as status page custom domains); a withdrawal clears verified_at */
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    failingSince: timestamp("failing_since", { withTimezone: true }),
    failures: integer("failures").notNull().default(0),
    checkError: text("check_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sso_domain_connection_domain_uidx").on(t.connectionId, t.domain),
    uniqueIndex("sso_domain_verified_uidx").on(t.domain).where(sql`${t.verifiedAt} is not null`),
  ],
);

/**
 * One pending SSO sign-in: single use (deleted when the callback consumes it), short-lived, and bound to the browser
 * that started it (`binding_hash` is the SHA-256 of a cookie only that browser holds). Only the state's hash is kept.
 */
export const ssoFlow = pgTable(
  "sso_flow",
  {
    stateHash: text("state_hash").primaryKey(),
    bindingHash: text("binding_hash").notNull(),
    /** a sso_connection id, or "instance" for the operator's OIDC_* provider */
    connectionId: text("connection_id").notNull(),
    organizationId: text("organization_id"),
    nonce: text("nonce").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    intent: text("intent").notNull(),
    linkUserId: text("link_user_id"),
    returnTo: text("return_to").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sso_flow_expires_idx").on(t.expiresAt), check("sso_flow_intent_chk", sql`${t.intent} in ('signin', 'link')`)],
);

/** Sessions created by an SSO sign-in, and through which connection: what "require SSO" checks per request. */
export const ssoSession = pgTable("sso_session", {
  sessionId: text("session_id").primaryKey().references(() => session.id, { onDelete: "cascade" }),
  connectionId: text("connection_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * API keys created from an SSO session, and through which connection: in a require-SSO workspace a member's key only
 * works when its row names that workspace's connection.
 */
export const ssoCredential = pgTable(
  "sso_credential",
  {
    /** "api_key" (credential_id = key id); agent tokens need no row, they carry the session that authorized them */
    kind: text("kind").notNull(),
    credentialId: text("credential_id").notNull(),
    connectionId: text("connection_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.credentialId, t.connectionId] }), check("sso_credential_kind_chk", sql`${t.kind} in ('api_key')`)],
);

/**
 * People removed from (or who left) a workspace, by address and by SSO identity: single sign-on does not provision them
 * into it again, even with a new account, until the address is invited again (which deletes the rows).
 */
export const ssoRemoval = pgTable(
  "sso_removal",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    /** the removed user (no foreign key: the record outlives a deleted account) */
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    /** "<issuer>|<subject>" of an SSO identity the person had at the workspace's connection; null for the address row */
    accountId: text("account_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sso_removal_org_email_idx").on(t.organizationId, t.email), index("sso_removal_org_account_idx").on(t.organizationId, t.accountId)],
);

/**
 * The bearer token an identity provider uses for SCIM 2.0 provisioning into one workspace (stored as a SHA-256 hash,
 * shown once). At most one active token per workspace; replacing it revokes the old one.
 */
export const scimToken = pgTable(
  "scim_token",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("scim_token_hash_idx").on(t.tokenHash),
    uniqueIndex("scim_token_active_org_idx").on(t.organizationId).where(sql`${t.revokedAt} is null`),
  ],
);

/**
 * A person as the workspace's identity provider manages them over SCIM: the address (userName), whether the provider
 * wants them active, and the Montral account once there is one. An active row lets single sign-on provision the person;
 * deactivating ends the membership and blocks single sign-on until the provider reactivates them.
 */
export const scimUser = pgTable(
  "scim_user",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    /** lower-cased email address */
    userName: text("user_name").notNull(),
    externalId: text("external_id"),
    displayName: text("display_name"),
    givenName: text("given_name"),
    familyName: text("family_name"),
    active: boolean("active").notNull().default(true),
    /** the Montral account, once one exists for the address (no foreign key: the record outlives a deleted account) */
    userId: text("user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("scim_user_org_name_idx").on(t.organizationId, t.userName), index("scim_user_org_user_idx").on(t.organizationId, t.userId)],
);

/** Fixed-window counters for public endpoints; shared across Worker isolates via Postgres. */
export const rateLimit = pgTable("rate_limit", {
  key: text("key").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
  count: integer("count").notNull().default(0),
}, (t) => [index("rate_limit_window_start_idx").on(t.windowStart)]);

export const statusSubscriber = pgTable(
  "status_subscriber",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** doubles as the confirm and unsubscribe secret */
    token: text("token").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    /** language of the subscribe request, used for the emails they get */
    locale: text("locale"),
    /** components (monitors) the subscriber wants mail about; empty = all of the page */
    monitorIds: uuid("monitor_ids").array().notNull().default([]),
    /** the page's access version when they last subscribed: a password page mails only current-version subscribers */
    accessVersion: integer("access_version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("status_subscriber_page_email_idx").on(t.statusPageId, t.email), uniqueIndex("status_subscriber_token_idx").on(t.token)],
);

/** One row per maintenance window and status page whose subscribers were reminded; inserting it first is the claim. */
export const maintenanceReminder = pgTable(
  "maintenance_reminder",
  {
    maintenanceId: uuid("maintenance_id").notNull().references(() => maintenanceWindow.id, { onDelete: "cascade" }),
    statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.maintenanceId, t.statusPageId] })],
);

export const statusPageComponent = pgTable("status_page_component", {
  id: uuid("id").primaryKey().defaultRandom(),
  statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
  monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  groupName: text("group_name").notNull().default("Services"),
  position: integer("position").notNull().default(0),
  visible: boolean("visible").notNull().default(true),
});

/**
 * An on-call schedule (apps/api/src/oncall-engine.ts computes who is on call from it). Workspace-wide when project_id is
 * null. `version` is bumped by every change to the schedule or its layers: writers send the version they read and a
 * stale one is refused (optimistic concurrency), so two people editing at once cannot silently lose an update.
 */
export const oncallSchedule = pgTable(
  "oncall_schedule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    name: text("name").notNull(),
    /** IANA zone the handoff times and restriction windows are read in */
    timeZone: text("time_zone").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("oncall_schedule_org_idx").on(t.organizationId), check("oncall_schedule_version_chk", sql`${t.version} >= 1`)],
);

/** One rotation of a schedule; a higher `position` takes precedence wherever it has someone on call. */
export const oncallLayer = pgTable(
  "oncall_layer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scheduleId: uuid("schedule_id").notNull().references(() => oncallSchedule.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    /** rotation order; no foreign key: a person removed from the workspace is skipped by the engine, not deleted from history */
    userIds: text("user_ids").array().notNull().default([]),
    rotationType: text("rotation_type").$type<"daily" | "weekly" | "custom">().notNull(),
    shiftLengthHours: integer("shift_length_hours"),
    /** local "HH:MM" in the schedule's zone */
    handoffTime: text("handoff_time").notNull(),
    /** weekly: 0 = Sunday … 6 = Saturday */
    handoffWeekday: integer("handoff_weekday"),
    /** local "YYYY-MM-DD" the first shift starts on */
    startDate: text("start_date").notNull(),
    restrictions: jsonb("restrictions").$type<{ days: number[]; start: string; end: string }[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("oncall_layer_schedule_idx").on(t.scheduleId, t.position),
    check("oncall_layer_rotation_chk", sql`${t.rotationType} in ('daily', 'weekly', 'custom')`),
    check("oncall_layer_shift_chk", sql`(${t.rotationType} <> 'custom' and ${t.shiftLengthHours} is null) or (${t.rotationType} = 'custom' and ${t.shiftLengthHours} between 1 and 2016)`),
    check("oncall_layer_handoff_chk", sql`${t.handoffTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check("oncall_layer_weekday_chk", sql`${t.handoffWeekday} is null or ${t.handoffWeekday} between 0 and 6`),
    check("oncall_layer_start_chk", sql`${t.startDate} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`),
  ],
);

/** Someone covers part of a schedule (a swap, a holiday). Overrides beat every layer; on overlap the latest created wins. */
export const oncallOverride = pgTable(
  "oncall_override",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    scheduleId: uuid("schedule_id").notNull().references(() => oncallSchedule.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("oncall_override_schedule_idx").on(t.scheduleId, t.endsAt), check("oncall_override_span_chk", sql`${t.endsAt} > ${t.startsAt}`)],
);

/**
 * Ordered escalation steps a monitor can use instead of its project's levels. Each step notifies channels, people and
 * whoever is on call on the named schedules, then waits `timeoutMin` for an acknowledgement before the next step; after
 * the last step the policy starts over `repeatCount` more times. Optimistic concurrency like schedules.
 */
export const escalationPolicy = pgTable(
  "escalation_policy",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    name: text("name").notNull(),
    steps: jsonb("steps").$type<{ timeoutMin: number; channelIds: string[]; userIds: string[]; scheduleIds: string[] }[]>().notNull().default([]),
    repeatCount: integer("repeat_count").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("escalation_policy_org_idx").on(t.organizationId),
    check("escalation_policy_repeat_chk", sql`${t.repeatCount} between 0 and 5`),
    check("escalation_policy_version_chk", sql`${t.version} >= 1`),
    check("escalation_policy_steps_chk", sql`jsonb_typeof(${t.steps}) = 'array'`),
  ],
);

/** A revocable secret link to one person's shifts as an iCalendar feed. Only the SHA-256 of the token is stored. */
export const oncallCalendarToken = pgTable(
  "oncall_calendar_token",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("oncall_calendar_token_hash_idx").on(t.tokenHash), index("oncall_calendar_token_user_idx").on(t.organizationId, t.userId)],
);

/**
 * A workspace suspended by a platform operator (docs/OPERATOR.md). While a row exists the workspace's API access,
 * checks, alerts, webhook capture and public status pages are refused; its data is kept and deleting the row restores
 * everything. `suspended_by` is the operator's user id (no foreign key: the record outlives the operator's account).
 * The foreign key RESTRICTs: a suspended workspace cannot be deleted (by its owner or by cascade) until it is unsuspended.
 */
export const workspaceSuspension = pgTable(
  "workspace_suspension",
  {
    organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "restrict" }),
    reason: text("reason").notNull(),
    note: text("note"),
    suspendedBy: text("suspended_by"),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("workspace_suspension_reason_chk", sql`${t.reason} in ('abuse', 'payment', 'legal', 'operator')`),
    check("workspace_suspension_note_chk", sql`${t.note} is null or char_length(${t.note}) <= 500`),
  ],
);

/**
 * Sessions that were created by passing a second factor (Better Auth's two-factor verify endpoints during sign-in).
 * Operator requests (docs/OPERATOR.md) need such a session: a GitHub, SSO or one-time-token sign-in never gets a row.
 */
export const operatorMfaSession = pgTable("operator_mfa_session", {
  sessionId: text("session_id").primaryKey().references(() => session.id, { onDelete: "cascade" }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * What the platform knows about one probe region (docs/OPERATOR.md, "Probe regions"). Which regions exist stays
 * deployment configuration (PROBE_REGIONS); a row appears once a region is asked or drained. A drained region is not
 * asked by the scheduler. Health is written at most once a minute per region and process, or when it flips; the
 * reason is one of the scheduler's fixed, secret-free strings.
 */
export const probeRegionState = pgTable(
  "probe_region_state",
  {
    region: text("region").primaryKey(),
    /** Persistently deactivated by an operator. Existing/configured probes remain enabled by default. */
    enabled: boolean("enabled").notNull().default(true),
    drained: boolean("drained").notNull().default(false),
    drainedAt: timestamp("drained_at", { withTimezone: true }),
    drainedBy: text("drained_by"),
    drainNote: text("drain_note"),
    /** The operator who most recently lifted a drain (not cleared by a later drain). */
    lastUndrainedAt: timestamp("last_undrained_at", { withTimezone: true }),
    lastUndrainedBy: text("last_undrained_by"),
    lastAnswerAt: timestamp("last_answer_at", { withTimezone: true }),
    lastUnreachableAt: timestamp("last_unreachable_at", { withTimezone: true }),
    lastUnreachableReason: text("last_unreachable_reason"),
    unreachableSince: timestamp("unreachable_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("probe_region_state_region_chk", sql`char_length(${t.region}) between 1 and 24`),
    check("probe_region_state_note_chk", sql`${t.drainNote} is null or char_length(${t.drainNote}) <= 200`),
    check("probe_region_state_reason_chk", sql`${t.lastUnreachableReason} is null or char_length(${t.lastUnreachableReason}) <= 120`),
  ],
);

/** Private identity for new operator workspace actions. Customer audit reads never join this table.
 * No user FK: deleting an operator account must not rewrite historical attribution.
 * The parent audit event's guarded deletion controls retention and workspace erasure. */
export const workspaceOperatorAudit = pgTable(
  "workspace_operator_audit",
  {
    auditEventId: uuid("audit_event_id").primaryKey().references(() => auditEvent.id, { onDelete: "cascade" }),
    operatorId: text("operator_id").notNull(),
  },
  (t) => [check("workspace_operator_audit_operator_chk", sql`char_length(${t.operatorId}) between 1 and 200`)],
);

/** Append-only platform-operator actions, not tied to a customer workspace or project. */
export const probeRegionDrainEvent = pgTable(
  "probe_region_drain_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    region: text("region").notNull(),
    action: text("action").notNull(),
    operatorId: text("operator_id").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("probe_region_drain_event_region_id_idx").on(t.region, t.id),
    check("probe_region_drain_event_action_chk", sql`${t.action} in ('drain', 'undrain')`),
    check("probe_region_drain_event_region_chk", sql`char_length(${t.region}) between 1 and 24`),
    check("probe_region_drain_event_note_chk", sql`${t.note} is null or char_length(${t.note}) <= 200`),
  ],
);

/** Append-only, secret-free record of MFA operator probe challenge outcomes. */
export const probeRegionValidationEvent = pgTable(
  "probe_region_validation_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    region: text("region").notNull(),
    outcome: text("outcome").notNull(),
    configurationFingerprint: text("configuration_fingerprint"),
    operatorId: text("operator_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("probe_region_validation_event_region_id_idx").on(t.region, t.id),
    check("probe_region_validation_event_region_chk", sql`char_length(${t.region}) between 1 and 24`),
    check("probe_region_validation_event_outcome_chk", sql`${t.outcome} in ('validated','identity_mismatch','credential_mismatch','unavailable')`),
    check("probe_region_validation_event_fingerprint_chk", sql`${t.configurationFingerprint} is null or ${t.configurationFingerprint} ~ '^[0-9a-f]{64}$'`),
    check("probe_region_validation_event_operator_chk", sql`char_length(${t.operatorId}) between 1 and 200`),
  ],
);

/** Append-only, secret-free record of explicit activation/deactivation of a configured probe region. */
export const probeRegionLifecycleEvent = pgTable(
  "probe_region_lifecycle_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    region: text("region").notNull(),
    action: text("action").notNull(),
    operatorId: text("operator_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("probe_region_lifecycle_event_region_id_idx").on(t.region, t.id),
    check("probe_region_lifecycle_event_region_chk", sql`char_length(${t.region}) between 1 and 24`),
    check("probe_region_lifecycle_event_action_chk", sql`${t.action} in ('activate','deactivate')`),
    check("probe_region_lifecycle_event_operator_chk", sql`char_length(${t.operatorId}) between 1 and 200`),
  ],
);

/** Persistent non-secret inventory for operator-managed probes. This table is deliberately not read by the scheduler. */
export const managedProbeRegistration = pgTable(
  "managed_probe_registration",
  {
    region: text("region").primaryKey(),
    displayName: text("display_name").notNull(),
    endpointUrl: text("endpoint_url").notNull(),
    state: text("state").notNull().default("registered"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("managed_probe_registration_endpoint_unique").on(t.endpointUrl),
    index("managed_probe_registration_state_region_idx").on(t.state, t.region),
    check("managed_probe_registration_region_chk", sql`${t.region} ~ '^[a-z0-9][a-z0-9-]{1,23}$' and ${t.region} <> 'auto'`),
    check("managed_probe_registration_name_chk", sql`char_length(trim(${t.displayName})) between 1 and 60`),
    check("managed_probe_registration_endpoint_chk", sql`char_length(${t.endpointUrl}) between 1 and 2048 and ${t.endpointUrl} ~ '^https://'`),
    check("managed_probe_registration_state_chk", sql`${t.state} in ('registered','suspended','revoked')`),
    check("managed_probe_registration_created_by_chk", sql`char_length(${t.createdBy}) between 1 and 200`),
    check("managed_probe_registration_updated_by_chk", sql`char_length(${t.updatedBy}) between 1 and 200`),
  ],
);

/** Append-only actions; deliberately excludes endpoint values, credentials, and request payloads. */
export const managedProbeRegistrationEvent = pgTable(
  "managed_probe_registration_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    region: text("region").notNull(),
    action: text("action").notNull(),
    operatorId: text("operator_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("managed_probe_registration_event_region_id_idx").on(t.region, t.id),
    check("managed_probe_registration_event_region_chk", sql`char_length(${t.region}) between 2 and 24`),
    check("managed_probe_registration_event_action_chk", sql`${t.action} in ('register','suspend','restore','revoke')`),
    check("managed_probe_registration_event_operator_chk", sql`char_length(${t.operatorId}) between 1 and 200`),
  ],
);

/** Sealed credential envelopes with bounded runtime activation, rotation, and revocation state. */
export const managedProbeCredential = pgTable(
  "managed_probe_credential",
  {
    region: text("region").notNull().references(() => managedProbeRegistration.region, { onDelete: "restrict" }),
    versionId: uuid("version_id").notNull(),
    formatVersion: integer("format_version").notNull(),
    algorithm: text("algorithm").notNull(),
    keyVersion: integer("key_version").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    state: text("state").notNull().default("prepared"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    activatedBy: text("activated_by"),
    retiringUntil: timestamp("retiring_until", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    probeRevocationAckedAt: timestamp("probe_revocation_acked_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.region, t.versionId], name: "managed_probe_credential_pk" }),
    uniqueIndex("managed_probe_credential_one_staging_per_region_unique").on(t.region).where(sql`${t.state} in ('prepared', 'verified')`),
    uniqueIndex("managed_probe_credential_one_active_per_region_unique").on(t.region).where(sql`${t.state} = 'active'`),
    uniqueIndex("managed_probe_credential_one_retiring_per_region_unique").on(t.region).where(sql`${t.state} = 'retiring'`),
    check("managed_probe_credential_format_chk", sql`${t.formatVersion} = 1 and ${t.algorithm} = 'A256GCM'`),
    check("managed_probe_credential_key_version_chk", sql`${t.keyVersion} between 1 and 2147483647`),
    check("managed_probe_credential_nonce_chk", sql`octet_length(${t.nonce}) = 12`),
    check("managed_probe_credential_ciphertext_chk", sql`octet_length(${t.ciphertext}) = 48`),
    check("managed_probe_credential_state_chk", sql`(${t.state} in ('prepared', 'verified') and ${t.activatedAt} is null and ${t.activatedBy} is null and ${t.retiringUntil} is null and ${t.revokedBy} is null and ${t.revokedAt} is null and ${t.probeRevocationAckedAt} is null) or (${t.state} = 'active' and ${t.activatedAt} is not null and ${t.activatedBy} is not null and ${t.retiringUntil} is null and ${t.revokedBy} is null and ${t.revokedAt} is null and ${t.probeRevocationAckedAt} is null) or (${t.state} = 'retiring' and ${t.activatedAt} is not null and ${t.activatedBy} is not null and ${t.retiringUntil} is not null and ${t.revokedBy} is null and ${t.revokedAt} is null and ${t.probeRevocationAckedAt} is null) or (${t.state} = 'revoked' and ${t.revokedBy} is not null and ${t.revokedAt} is not null)`),
    check("managed_probe_credential_created_by_chk", sql`char_length(${t.createdBy}) between 1 and 200`),
    check("managed_probe_credential_activated_by_chk", sql`${t.activatedBy} is null or char_length(${t.activatedBy}) between 1 and 200`),
    check("managed_probe_credential_revoked_by_chk", sql`${t.revokedBy} is null or char_length(${t.revokedBy}) between 1 and 200`),
  ],
);

/** Append-only, secret-free audit events for sealed credential lifecycle operations. */
export const managedProbeCredentialEvent = pgTable(
  "managed_probe_credential_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    region: text("region").notNull(),
    versionId: uuid("version_id").notNull(),
    action: text("action").notNull(),
    operatorId: text("operator_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("managed_probe_credential_event_region_id_idx").on(t.region, t.id),
    check("managed_probe_credential_event_region_chk", sql`char_length(${t.region}) between 2 and 24`),
    check("managed_probe_credential_event_action_chk", sql`${t.action} in ('prepare','verify','activate','retire','revoke','revoke_ack','expire','rewrap')`),
    check("managed_probe_credential_event_operator_chk", sql`char_length(${t.operatorId}) between 1 and 200`),
  ],
);

/** Durable outbox for remote probe credential revocation and region decommissioning delivery. */
export const managedProbeRevocationOutbox = pgTable(
  "managed_probe_revocation_outbox",
  {
    id: uuid("id").primaryKey(),
    region: text("region").notNull().references(() => managedProbeRegistration.region, { onDelete: "restrict" }),
    versionId: uuid("version_id"),
    state: text("state").notNull().default("pending"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    ackedAt: timestamp("acked_at", { withTimezone: true }),
    ackedBy: text("acked_by"),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  },
  (t) => [
    index("managed_probe_revocation_outbox_state_created_idx").on(t.state, t.createdAt),
    index("managed_probe_revocation_outbox_region_state_idx").on(t.region, t.state, t.createdAt),
    check("managed_probe_revocation_outbox_state_chk", sql`(${t.state} = 'pending' and ${t.ackedAt} is null and ${t.ackedBy} is null) or (${t.state} = 'acked' and ${t.ackedAt} is not null and ${t.ackedBy} is not null)`),
    check("managed_probe_revocation_outbox_created_by_chk", sql`char_length(${t.createdBy}) between 1 and 200`),
    check("managed_probe_revocation_outbox_acked_by_chk", sql`${t.ackedBy} is null or char_length(${t.ackedBy}) between 1 and 200`),
    check("managed_probe_revocation_outbox_attempts_chk", sql`${t.attempts} >= 0`),
  ],
);

/** Persisted activation intent envelope enabling crash-safe byte-identical `/activate` retries across replicas. */
export const managedProbeActivationGrant = pgTable(
  "managed_probe_activation_grant",
  {
    id: uuid("id").primaryKey(),
    region: text("region").notNull(),
    versionId: uuid("version_id").notNull(),
    endpointUrl: text("endpoint_url").notNull(),
    retirePreviousVersionId: uuid("retire_previous_version_id"),
    overlapMs: integer("overlap_ms").notNull().default(0),
    credentialExpiresAt: timestamp("credential_expires_at", { withTimezone: true }),
    signedEnvelope: jsonb("signed_envelope").$type<unknown>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    state: text("state").notNull().default("issued"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("managed_probe_activation_grant_one_issued_per_region_unique").on(t.region).where(sql`${t.state} = 'issued'`),
    index("managed_probe_activation_grant_expiry_idx").on(t.state, t.expiresAt),
    check("managed_probe_activation_grant_endpoint_chk", sql`char_length(${t.endpointUrl}) between 1 and 2048 and ${t.endpointUrl} ~ '^https://'`),
    check("managed_probe_activation_grant_overlap_chk", sql`${t.overlapMs} between 0 and 900000`),
    check("managed_probe_activation_grant_state_chk", sql`(${t.state} = 'issued' and ${t.consumedAt} is null) or (${t.state} = 'consumed' and ${t.consumedAt} is not null) or (${t.state} in ('expired','revoked') and ${t.consumedAt} is null)`),
    check("managed_probe_activation_grant_created_by_chk", sql`char_length(${t.createdBy}) between 1 and 200`),
    foreignKey({ columns: [t.region, t.versionId], foreignColumns: [managedProbeCredential.region, managedProbeCredential.versionId], name: "managed_probe_activation_grant_credential_fk" }).onDelete("restrict"),
  ],
);

/** One-time enrollment authorization metadata. Only SHA-256 digests of the bearer token and nonce are stored. */
export const managedProbeEnrollmentGrant = pgTable(
  "managed_probe_enrollment_grant",
  {
    id: uuid("id").primaryKey(),
    region: text("region").notNull(),
    versionId: uuid("version_id").notNull(),
    endpointUrl: text("endpoint_url").notNull(),
    tokenDigest: bytea("token_digest").notNull(),
    nonceDigest: bytea("nonce_digest").notNull(),
    /** Public signed grant envelope retained for bounded crash-safe delivery retries. */
    signedEnvelope: jsonb("signed_envelope").$type<unknown>(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    state: text("state").notNull().default("issued"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("managed_probe_enrollment_grant_token_digest_unique").on(t.tokenDigest),
    uniqueIndex("managed_probe_enrollment_grant_one_issued_per_region_unique").on(t.region).where(sql`${t.state} = 'issued'`),
    index("managed_probe_enrollment_grant_expiry_idx").on(t.state, t.expiresAt),
    check("managed_probe_enrollment_grant_digest_chk", sql`octet_length(${t.tokenDigest}) = 32 and octet_length(${t.nonceDigest}) = 32`),
    check("managed_probe_enrollment_grant_endpoint_chk", sql`char_length(${t.endpointUrl}) between 1 and 2048 and ${t.endpointUrl} ~ '^https://'`),
    check("managed_probe_enrollment_grant_state_chk", sql`(${t.state} = 'issued' and ${t.consumedAt} is null) or (${t.state} = 'consumed' and ${t.consumedAt} is not null) or (${t.state} in ('expired','revoked') and ${t.consumedAt} is null)`),
    check("managed_probe_enrollment_grant_created_by_chk", sql`char_length(${t.createdBy}) between 1 and 200`),
    foreignKey({ columns: [t.region, t.versionId], foreignColumns: [managedProbeCredential.region, managedProbeCredential.versionId], name: "managed_probe_enrollment_grant_credential_fk" }).onDelete("restrict"),
  ],
);

/** Secret-free, append-only events for one-time enrollment authorization. */
export const managedProbeEnrollmentGrantEvent = pgTable(
  "managed_probe_enrollment_grant_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    grantId: uuid("grant_id").notNull(),
    region: text("region").notNull(),
    versionId: uuid("version_id").notNull(),
    action: text("action").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("managed_probe_enrollment_grant_event_region_id_idx").on(t.region, t.id),
    check("managed_probe_enrollment_grant_event_region_chk", sql`char_length(${t.region}) between 2 and 24`),
    check("managed_probe_enrollment_grant_event_action_chk", sql`${t.action} in ('issue','consume','expire','revoke')`),
    check("managed_probe_enrollment_grant_event_actor_chk", sql`char_length(${t.actorId}) between 1 and 200`),
  ],
);

export const monitorRelations = relations(monitor, ({ many }) => ({
  results: many(checkResult),
  incidents: many(incident),
}));
export const checkResultRelations = relations(checkResult, ({ one }) => ({
  monitor: one(monitor, { fields: [checkResult.monitorId], references: [monitor.id] }),
}));
export const incidentRelations = relations(incident, ({ one, many }) => ({
  monitor: one(monitor, { fields: [incident.monitorId], references: [monitor.id] }),
  updates: many(incidentUpdate),
}));
export const incidentUpdateRelations = relations(incidentUpdate, ({ one }) => ({
  incident: one(incident, { fields: [incidentUpdate.incidentId], references: [incident.id] }),
}));
export const statusPageRelations = relations(statusPage, ({ many }) => ({ components: many(statusPageComponent) }));
export const statusPageComponentRelations = relations(statusPageComponent, ({ one }) => ({
  page: one(statusPage, { fields: [statusPageComponent.statusPageId], references: [statusPage.id] }),
  monitor: one(monitor, { fields: [statusPageComponent.monitorId], references: [monitor.id] }),
}));
