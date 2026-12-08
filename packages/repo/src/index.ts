/**
 * Storage contract of Montral. `apps/api` talks to the database only through `Repo`; a backend
 * (`packages/db-pg` today) implements it and owns its schema, migrations and SQL dialect.
 * Entities are plain data: timestamps are `Date`, no ORM types leak through.
 */

export const DEFAULT_CHECK_RETENTION_DAYS = 90;
/** Hourly rollups are tiny (one row per monitor-hour) so they outlive the raw rows. */
export const ROLLUP_RETENTION_DAYS = 400;
/** Push devices not re-registered for this long are dropped by housekeeping. */
export const PUSH_DEVICE_STALE_DAYS = 180;
export const DEFAULT_ALERT_LOG_DAYS = 30;
export const DEFAULT_INCIDENT_RETENTION_DAYS = 365;
/** Audit retention deletes at most this many rows per statement, and at most AUDIT_PRUNE_MAX_BATCHES statements per run. */
export const AUDIT_PRUNE_BATCH = 5000;
export const AUDIT_PRUNE_MAX_BATCHES = 20;

export type MonitorType = "http" | "tcp" | "dns" | "heartbeat" | "postgres" | "mysql" | "redis" | "websocket" | "domain" | "certificate" | "ping" | "browser" | "grpc" | "http_chain";
export type AssertionSource = "status" | "header" | "body" | "json" | "latency";
export type AssertionOp = "equals" | "contains" | "exists" | "regex" | "gt" | "lt" | "gte" | "lte";
export interface MonitorAssertion {
  source: AssertionSource;
  path?: string;
  op: AssertionOp;
  expected?: string | number | null;
}
export interface HttpChainExtract {
  from: "json" | "header";
  path: string;
  as: string;
}
export interface HttpChainStep {
  name?: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
  expectedStatus?: number;
  maxRedirects?: number | null;
  assertions?: MonitorAssertion[];
  extract?: HttpChainExtract[];
}
export interface HttpChainConfig {
  steps: HttpChainStep[];
  timeoutMs?: number;
}
export type ProbeCredentialKind = "oauth2_client_credentials" | "mtls_client_cert";
export interface ProbeCredential {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  kind: ProbeCredentialKind;
  configPublic: Record<string, unknown>;
  secretVersion: number;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}
export interface ProbeCredentialStored extends ProbeCredential {
  secretEnc: string;
}
export type NewProbeCredential = {
  id?: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  kind: ProbeCredentialKind;
  configPublic: Record<string, unknown>;
  secretEnc: string;
  secretVersion?: number;
  createdBy?: string | null;
};
export type ProbeCredentialPatch = Partial<Pick<ProbeCredentialStored, "name" | "configPublic" | "secretEnc" | "secretVersion">>;
export type MonitorDependencyGraph = {
  nodes: { id: string; status: MonitorStatus; type: MonitorType; paused: boolean; dependencyMode: "any" | "all" }[];
  edges: { childMonitorId: string; parentMonitorId: string }[];
};
export type MonitorStatus = "pending" | "up" | "degraded" | "down" | "paused";
export type IncidentStatus = "investigating" | "identified" | "monitoring" | "resolved";
export type IncidentSeverity = "minor" | "major";
export type IncidentKind = "outage" | "latency" | "slo_burn_fast" | "slo_burn_slow" | "manual";
/** "internal" incident updates are for the team only and never reach status pages, feeds or subscribers. */
export type UpdateVisibility = "public" | "internal";
export type ChannelType = "email" | "slack" | "telegram" | "webhook" | "pagerduty" | "lark" | "push" | "discord" | "teams" | "ntfy" | "googlechat" | "mattermost" | "gotify" | "pushover";

/** Project ids a limited API key may touch; `null` = no limit (sessions and unrestricted keys). */
export type Scope = string[] | null;

export interface Project {
  id: string;
  organizationId: string;
  name: string;
  createdAt: Date;
  reminderIntervalMin: number | null;
  reminderEmail: boolean;
  escalation: EscalationStep[];
}
/**
 * One escalation level of a project: these channels, people and on-call schedules are notified when the incident is still
 * unacknowledged `escalateAfterMin` minutes after it started. Levels saved before people and schedules existed carry
 * channel ids only; the missing lists read as empty.
 */
export interface EscalationStep {
  channelIds: string[];
  escalateAfterMin: number;
  userIds?: string[];
  scheduleIds?: string[];
}
/** Who one step notifies. */
export type EscalationTargets = { channelIds: string[]; userIds?: string[]; scheduleIds?: string[] };
export type ProjectAlerting = Pick<Project, "reminderIntervalMin" | "reminderEmail" | "escalation">;
/** Repeats stop after this many, whatever the interval. */
export const MAX_REMINDERS = 10;
export const REMINDER_INTERVALS = [5, 10, 15, 30, 60] as const;

export type DomainExpiry = { state: "valid" | "expiring" | "expired" | "unknown"; expiresAt: string | null; checkedAt: string; cacheUntil: string; source: string | null; error: string | null };
export type RdapCacheEntry = { value: unknown; expiresAt: Date };
export interface Monitor {
  /** Immutable import provenance; scoped to this organization and project. */
  importSource?: string | null;
  importSourceId?: string | null;
  /** Expiry warning window in days for domain and certificate monitors (the name predates certificate checks). */
  domainExpiryWarnDays?: number;
  domainExpiry?: DomainExpiry | null;
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  type: MonitorType;
  target: string;
  method: string;
  /** HTTP payload; may contain secrets, visible only to managers. */
  requestBody?: string | null;
  expectedStatus: number;
  intervalSec: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold?: number;
  consecutiveSuccesses?: number;
  regions: string[];
  status: MonitorStatus;
  consecutiveFailures: number;
  lastCheckedAt: Date | null;
  nextCheckAt: Date;
  /** Internal sequence assigned atomically when a scheduled run is claimed. */
  runGeneration?: number;
  /** Changes whenever configuration is edited; fences observations from old in-flight checks. */
  coverageRevision?: number;
  /** Successful-ping fence committed with coverage, independently of alert-state updates. */
  coverageHeartbeatVersion?: number;
  paused: boolean;
  heartbeatToken: string | null;
  keyword: string | null;
  keywordMode: string;
  /** http: path of one value in a JSON response body; null = no JSON assertion (see apps/api/src/json-assertion.ts) */
  jsonPath?: string | null;
  /** http: text the value must equal or contain; ignored by jsonMatch "exists" */
  jsonExpected?: string | null;
  jsonMatch?: "equals" | "contains" | "exists";
  expectedLocation: string | null;
  headers: Record<string, string>;
  /** websocket: text sent once the connection is open; null = only the handshake (and a greeting, with a keyword) */
  wsMessage: string | null;
  /** browser: the declarative journey ({ steps, timeoutMs, screenshot }, see apps/api/src/browser-steps.ts); null for other types */
  browser?: BrowserJourney | null;
  /** browser: secret name -> AES-GCM ciphertext (apps/api/src/browser-secrets.ts). Never returned by the API. */
  browserSecrets?: Record<string, string>;
  /** browser: since when its checks have not been running (runtime errors or capacity); null while they run */
  uncheckedSince?: Date | null;
  uncheckedNotifiedAt?: Date | null;
  /** browser: bumped whenever the secrets change (screenshots of runs started on an older version are dropped) */
  browserSecretsVersion?: number;
  /** browser: start of the current capacity-deferral streak; null while checks run */
  deferredSince?: Date | null;
  lastDeferredRunAt?: Date | null;
  dnsRecordType?: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS";
  dnsExpectedValue?: string | null;
  dnsMatchMode?: "exact" | "contains";
  graceSec: number;
  channelIds: string[];
  tags: string[];
  slowThresholdMs: number;
  slowAlertAfter: number;
  consecutiveSlow: number;
  /** while that monitor is down, this one opens no incidents and sends no alerts */
  dependsOnMonitorId: string | null;
  /** several regions: how many must fail before the monitor goes down; 0 = a majority of those that answered */
  minRegionsFailing: number;
  /** a workspace escalation policy that replaces the project's escalation levels for this monitor; null = the project's */
  escalationPolicyId?: string | null;
  /** optional availability SLO objective percentage (50-99.999) evaluated over sloWindowDays */
  sloTargetPct?: number | null;
  /** rolling SLO evaluation window in days (7, 30, or 90) */
  sloWindowDays?: number | null;
  /** http: optional expected response header name (case-insensitive) */
  expectedHeaderName?: string | null;
  /** http: optional expected trimmed header value; null requires header presence only */
  expectedHeaderValue?: string | null;
  /** http: optional redirect hop cap (0-10); null uses deployment default */
  maxRedirects?: number | null;
  /** http/http_chain: ordered list of structured assertions (up to 16) */
  assertions?: MonitorAssertion[] | null;
  /** http_chain: declarative 1-5 step chained HTTP journey */
  httpChain?: HttpChainConfig | null;
  /** grpc: gRPC service name passed to grpc.health.v1.Health/Check (empty = server health) */
  grpcService?: string | null;
  /** grpc: whether gRPC health checks connect over TLS + ALPN h2 (default true) */
  grpcTls?: boolean;
  /** optional encrypted OAuth2 or mTLS credential bound from the workspace probe credential vault */
  probeCredentialId?: string | null;
  /** multi-parent DAG dependencies in the same project */
  parentMonitorIds?: string[];
  /** suppression mode across parents: "any" (default) or "all" */
  dependencyMode?: "any" | "all";
  /** active dual-window SLO burn-rate alerting toggle */
  sloBurnAlertsEnabled?: boolean;
  /** optional override for fast 1h+5m burn-rate threshold */
  sloFastBurnThreshold?: number | null;
  /** optional override for slow 6h+30m burn-rate threshold */
  sloSlowBurnThreshold?: number | null;
  createdAt: Date;
}

/** Fields a user can set when creating a monitor. */
export type MonitorInput = Pick<
  Monitor,
  | "name" | "type" | "target" | "method" | "requestBody" | "domainExpiryWarnDays" | "expectedStatus" | "intervalSec" | "timeoutMs" | "failureThreshold" | "recoveryThreshold" | "regions"
  | "dnsRecordType" | "dnsExpectedValue" | "dnsMatchMode" | "keyword" | "keywordMode" | "jsonPath" | "jsonExpected" | "jsonMatch" | "expectedLocation" | "headers" | "wsMessage" | "browser" | "browserSecrets" | "graceSec" | "channelIds" | "tags" | "slowThresholdMs" | "slowAlertAfter"
  | "dependsOnMonitorId" | "minRegionsFailing" | "escalationPolicyId" | "sloTargetPct" | "sloWindowDays" | "expectedHeaderName" | "expectedHeaderValue" | "maxRedirects"
  | "assertions" | "httpChain" | "grpcService" | "grpcTls" | "probeCredentialId" | "parentMonitorIds" | "dependencyMode" | "sloBurnAlertsEnabled" | "sloFastBurnThreshold" | "sloSlowBurnThreshold"
>;
export type ImportMonitor = { source: string; sourceId: string; input: NewMonitor };
export type ImportResult = { source: string; sourceId: string; status: "ready" | "created" | "duplicate"; monitorId: string | null; /** For a duplicate: what already holds this identity. */ existing?: { name: string; target: string } };
export type ImportBatch = { rows: ImportResult[]; limit: { active: number; max: number; requested: number } | null };
export type NewMonitor = MonitorInput & { heartbeatToken?: string | null; nextCheckAt?: Date; /** chosen by the caller when something (browser secrets) must be bound to the id before insert */ id?: string };
/** Only named fields change; the type is immutable. */
export type MonitorPatch = Partial<Omit<MonitorInput, "type">> & { paused?: boolean; status?: MonitorStatus; nextCheckAt?: Date };
/** Bookkeeping written by the checker and the heartbeat endpoint. */
export type MonitorState = Partial<Pick<Monitor, "status" | "consecutiveFailures" | "consecutiveSuccesses" | "consecutiveSlow" | "lastCheckedAt" | "nextCheckAt" | "domainExpiry">>;

export type ProjectOverview = { id: string; name: string; monitors: number; down: number; openIncidents: number };

export interface MonitorListItem extends Monitor {
  uptime24h: number | null;
  avgLatency24h: number | null;
  /** last latency samples, oldest first */
  spark: (number | null)[];
}

export interface MonitorListPageOptions {
  limit: number;
  cursor?: string | null;
  q?: string | null;
  status?: MonitorStatus | null;
  tag?: string | null;
  includeSpark?: boolean;
}

export interface MonitorListPage {
  items: MonitorListItem[];
  nextCursor: string | null;
  total: number;
}

const MONITOR_PAGE_CURSOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeMonitorPageCursor(nameLower: string, id: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify([nameLower, id]));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeMonitorPageCursor(raw: string): { nameLower: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(raw)) return null;
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [nameLower, id] = parsed;
    if (typeof nameLower !== "string" || nameLower.length > 255 || nameLower.includes("\u0000") || typeof id !== "string" || !MONITOR_PAGE_CURSOR_UUID.test(id)) {
      return null;
    }
    return { nameLower, id };
  } catch {
    return null;
  }
}

export interface CheckResult {
  id: string;
  monitorId: string;
  region: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  dnsMs?: number | null;
  connectMs?: number | null;
  tlsMs?: number | null;
  ttfbMs?: number | null;
  error: string | null;
  checkedAt: Date;
}
/** `region` is where the check ran from (default `auto`: the scheduler's own location). */
/** A browser journey as stored; validated by the API (browser-steps.ts), opaque here. */
export type BrowserJourney = { steps: Record<string, unknown>[]; timeoutMs: number; screenshot: "never" | "on_failure" };
/** One run of a browser check: step timings and the failing step, never page content. */
export type BrowserRun = {
  id: string; monitorId: string; createdAt: Date; ok: boolean; failedStep: number | null; error: string | null; durationMs: number;
  steps: { action: string; ms: number; ok: boolean }[]; blockedRequests: number; peakRssMb: number | null; cpuMs: number | null; hasScreenshot: boolean;
  /** run: the journey ran; deferred: capacity was full; error: the browser runtime failed (the check did not happen) */
  kind: "run" | "deferred" | "error";
  /** the journey typed stored secrets (its screenshot is for owners and admins only) */
  usedSecrets: boolean;
};
export type NewBrowserRun = Omit<BrowserRun, "id" | "createdAt" | "hasScreenshot" | "kind" | "usedSecrets"> & { screenshot?: Uint8Array | null; kind?: BrowserRun["kind"]; usedSecrets?: boolean; /** the monitor's browserSecretsVersion when the run started */ secretsVersion?: number };
/** Monitors of one workspace that went unchecked and are not yet in a digest to its owners and admins. */
export type UncheckedDigest = { organizationId: string; monitors: { id: string; name: string; projectId: string | null; reason: string | null; type?: MonitorType }[] };
export type NewCheck = { monitorId: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; dnsMs?: number | null; connectMs?: number | null; tlsMs?: number | null; ttfbMs?: number | null; error?: string | null; region?: string };
/** One region's result of a run that was checked from several. */
export type RegionResult = { region: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; dnsMs?: number | null; connectMs?: number | null; tlsMs?: number | null; ttfbMs?: number | null; error?: string | null };

/** What the platform stores about one probe region (operator view): its drain flag and last-seen health. */
export interface ProbeRegionState {
  region: string;
  /** Operator lifecycle flag. Missing state is treated as enabled for compatibility with existing deployments. */
  enabled?: boolean;
  drained: boolean;
  drainedAt: Date | null;
  drainedBy: string | null;
  drainNote: string | null;
  /** Most recent operator who lifted a drain; audit history retains all earlier actions. */
  lastUndrainedAt?: Date | null;
  lastUndrainedBy?: string | null;
  /** The last time the probe answered a check (whatever the target's result). */
  lastAnswerAt: Date | null;
  lastUnreachableAt: Date | null;
  lastUnreachableReason: string | null;
  /** Since when every attempt to ask the probe failed; null once it answers again. */
  unreachableSince: Date | null;
}

/** A platform-operator probe action; accessible to MFA-verified operators only. */
export interface ProbeRegionDrainEvent {
  id: number;
  region: string;
  action: "drain" | "undrain";
  operatorId: string;
  note: string | null;
  createdAt: Date;
}

/** Secret-free result of an operator's challenge-response validation attempt. */
export interface ProbeRegionValidationEvent {
  id: number;
  region: string;
  outcome: "validated" | "identity_mismatch" | "credential_mismatch" | "unavailable";
  operatorId: string;
  createdAt: Date;
}

/** Secret-free operator action for a configured region's persistent lifecycle state. */
export interface ProbeRegionLifecycleEvent {
  id: number;
  region: string;
  action: "activate" | "deactivate";
  operatorId: string;
  createdAt: Date;
}

/** Non-secret registration metadata. A registered managed probe is never an execution target by itself. */
export type ManagedProbeRegistrationState = "registered" | "suspended" | "revoked";
export interface ManagedProbeRegistration {
  region: string;
  displayName: string;
  endpointUrl: string;
  state: ManagedProbeRegistrationState;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}
/** Append-only, non-secret lifecycle audit for managed probe registration metadata. */
export interface ManagedProbeRegistrationEvent {
  id: number;
  region: string;
  action: "register" | "suspend" | "restore" | "revoke";
  operatorId: string;
  createdAt: Date;
}

export type ManagedProbeCredentialState = "prepared" | "verified" | "active" | "retiring" | "revoked";

export interface ManagedProbeCredentialEvent {
  id: number;
  region: string;
  versionId: string;
  action: "prepare" | "verify" | "activate" | "retire" | "revoke" | "revoke_ack" | "expire" | "rewrap";
  operatorId: string;
  createdAt: Date;
}

export interface ActiveManagedProbeRegion {
  id: string;
  name: string;
  expiresAt: Date | null;
}

export interface ManagedProbeCredentialRewrapRow {
  region: string;
  versionId: string;
  state: "prepared" | "verified" | "active" | "retiring";
  formatVersion: 1;
  algorithm: "A256GCM";
  keyVersion: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/** Pending or acknowledged remote revocation delivery item stored atomically with credential revocation. */
export interface ManagedProbeRevocationOutboxEntry {
  id: string;
  region: string;
  versionId: string | null;
  endpointUrl: string;
  state: "pending" | "acked";
  createdBy: string;
  createdAt: Date;
  attempts: number;
}

/** Secret-free lifecycle event for a short-lived, single-use enrollment authorization. */
export interface ManagedProbeEnrollmentGrantEvent {
  id: number;
  grantId: string;
  region: string;
  versionId: string;
  action: "issue" | "consume" | "expire" | "revoke";
  actorId: string;
  createdAt: Date;
}

/** Public signed bootstrap envelope and its immutable binding, retained so replicas can retry after a restart. */
export interface ManagedProbeEnrollmentGrantDelivery {
  id: string; region: string; versionId: string; endpointUrl: string; signedEnvelope: unknown;
  expiresAt: Date; state: "issued" | "consumed" | "expired" | "revoked";
}

/** Persisted signed activation command allowing crash-safe byte-identical `/activate` retries. */
export interface ManagedProbeActivationGrantDelivery {
  id: string;
  region: string;
  versionId: string;
  endpointUrl: string;
  retirePreviousVersionId: string | null;
  overlapMs: number;
  credentialExpiresAt: Date | null;
  signedEnvelope: unknown;
  expiresAt: Date;
  state: "issued" | "consumed" | "expired" | "revoked";
}

/** Encrypted credential bytes for one prepared version. Never expose this shape from a public API or event listing. */
export interface PreparedManagedProbeCredentialEnvelope {
  region: string;
  versionId: string;
  formatVersion: 1;
  algorithm: "A256GCM";
  keyVersion: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/** Active runtime credential envelope returned only while registration is active and credential is unrevoked/unexpired. */
export interface ActiveManagedProbeCredentialEnvelope extends PreparedManagedProbeCredentialEnvelope {
  endpointUrl: string;
  expiresAt: Date | null;
}

/** A monitor's last day from one region, for the regions it has been checked from. */
export interface RegionStat {
  region: string;
  checks24h: number;
  uptime24h: number | null;
  avgLatency24h: number | null;
  /** the most recent result from this region */
  last: Pick<CheckResult, "ok" | "statusCode" | "latencyMs" | "error" | "checkedAt"> | null;
}

export interface MonitorSloReport {
  monitorId: string;
  monitorName: string;
  targetPct: number | null;
  windowDays: number;
  totalChecks: number;
  successfulChecks: number;
  failedChecks: number;
  achievedPct: number | null;
  errorBudgetAllowedFailures: number | null;
  errorBudgetUsedPct: number | null;
  errorBudgetRemainingPct: number | null;
  burnRate1h: number | null;
  burnRate6h: number | null;
  burnRate5m?: number | null;
  burnRate30m?: number | null;
  remainingBudgetHours?: number | null;
  hoursToExhaustion?: number | null;
  projectedExhaustionAt?: Date | null;
  budgetVelocityPctPerDay?: number | null;
  status: "unconfigured" | "insufficient_data" | "healthy" | "warning" | "exhausted";
  generatedAt: Date;
}

export interface MonitorDetail {
  results: CheckResult[];
  incidents: Incident[];
  stats: { uptime24h: number | null; uptime7d: number | null; avg24h: number | null; p50: number | null; p95: number | null; p99: number | null; p95_7d: number | null };
  slo?: MonitorSloReport | null;
  /** per-region view of the last day; empty until a result exists */
  regionStats: RegionStat[];
}

export interface Incident {
  id: string;
  organizationId: string;
  monitorId: string | null;
  projectId: string | null;
  /** sequential inside the project, shown as INC-<number> */
  number: number | null;
  title: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  kind?: IncidentKind;
  auto: boolean;
  assigneeId: string | null;
  startedAt: Date;
  acknowledgedAt: Date | null;
  resolvedAt: Date | null;
  /** why an automatic incident opened or was reopened, in a few words */
  evaluationNote: string | null;
  nextReminderAt: Date | null;
  reminderCount: number;
  escalationLevel: number;
  nextEscalationAt: Date | null;
  rootCause: string | null;
  postmortem: string | null;
  /** When a person published the root cause and postmortem on the status page; null keeps them private. */
  postmortemPublishedAt: Date | null;
  /** Non-persisted transition identifier (`incident_update.id`) for idempotent alert queueing and outbox reconciliation. */
  alertUpdateId?: string;
}
export interface IncidentUpdate {
  id: string;
  incidentId: string;
  status: IncidentStatus;
  body: string;
  visibility: UpdateVisibility;
  authorId: string | null;
  createdAt: Date;
}
export type NewIncident = {
  organizationId: string;
  monitorId?: string | null;
  /** the project that numbers the incident; taken from the monitor when there is one */
  projectId?: string | null;
  title: string;
  severity?: IncidentSeverity;
  kind?: IncidentKind;
  auto?: boolean;
  assigneeId?: string | null;
  evaluationNote?: string | null;
};
export type NewIncidentUpdate = { status: IncidentStatus; body: string; authorId?: string | null; visibility?: UpdateVisibility };
export type IncidentWriteUp = { rootCause?: string | null; postmortem?: string | null; /** true publishes the write-up on the status page (once resolved), false takes it back */ publish?: boolean };
export type IncidentWithMonitor = Incident & { monitorName: string | null };
export type IncidentWithUpdates = Incident & { updates: IncidentUpdate[] };
export interface IncidentDetail {
  incident: Incident;
  updates: IncidentUpdate[];
  monitor: Pick<Monitor, "id" | "name" | "status" | "target" | "type"> | null;
  assignee: { name: string; email: string } | null;
  /** failed checks inside the incident window, newest first */
  checks: Pick<CheckResult, "id" | "ok" | "statusCode" | "latencyMs" | "error" | "checkedAt">[];
}

export interface AlertChannel {
  id: string;
  organizationId: string;
  projectId: string | null;
  type: ChannelType;
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
  /** New monitors of the project start out alerting this channel. */
  autoEnable: boolean;
  createdAt: Date;
}
export type NewChannel = Pick<AlertChannel, "type" | "name" | "config" | "enabled"> & Partial<Pick<AlertChannel, "autoEnable">>;
export type ChannelPatch = Partial<Pick<AlertChannel, "name" | "config" | "enabled" | "autoEnable">>;

export interface AlertDelivery {
  id: string;
  organizationId: string;
  projectId: string | null;
  channelId: string | null;
  channelName: string;
  channelType: string;
  /** incident.opened | incident.resolved | incident.reminder | incident.escalated | incident.muted | test | subscribers */
  kind: string;
  incidentId: string | null;
  monitorName: string | null;
  ok: boolean;
  error: string | null;
  /** null on rows written before delivery states existed; read those through `ok` */
  status: DeliveryStatus | null;
  /** the reason in words, e.g. "failed: HTTP 500", "skipped: channel disabled" */
  statusMessage: string | null;
  claimedAt: Date | null;
  /** Persisted before routed email quota is attempted; interrupted retries must not charge again. */
  emailQuotaAttempted?: boolean;
  /** when the incident was acknowledged after this alert went out */
  acknowledgedAt: Date | null;
  /** how many times delivery was tried (failed incident alerts are retried a few times) */
  attempts: number;
  /** a person notified directly (on call, or named in an escalation step) instead of a channel */
  targetUserId?: string | null;
  /** set while a failed incident alert is waiting for another attempt */
  nextAttemptAt?: Date | null;
  /** set when retries are exhausted and the delivery enters the dead-letter state */
  deadLetteredAt?: Date | null;
  /** original failed/dead-lettered delivery id when manually replayed */
  replayedFromId?: string | null;
  /** idempotency key preventing duplicate queued/reconciled deliveries */
  dedupeKey?: string | null;
  createdAt: Date;
}
export type DeliveryStatus = "pending" | "sending" | "sent" | "failed" | "skipped";
export type NewDelivery = Omit<AlertDelivery, "id" | "createdAt" | "attempts" | "projectId" | "channelId" | "incidentId" | "monitorName" | "error" | "status" | "statusMessage" | "claimedAt" | "acknowledgedAt" | "emailQuotaAttempted" | "targetUserId" | "nextAttemptAt" | "deadLetteredAt" | "replayedFromId" | "dedupeKey"> &
  Partial<Pick<AlertDelivery, "createdAt" | "projectId" | "channelId" | "incidentId" | "monitorName" | "error" | "status" | "statusMessage" | "targetUserId" | "replayedFromId" | "dedupeKey">>;

/** Explicit persistence classification for queuing durable alert deliveries. */
export type QueueDeliveriesOutcome =
  | { status: "acknowledged"; rows: AlertDelivery[] }
  | { status: "ambiguous"; rows: AlertDelivery[] }
  | { status: "rejected"; reason: "constraint_or_invalid" };

const QUEUE_OUTCOME = Symbol.for("@montral/repo/queueOutcome");

/** Attach an explicit queue persistence classification without disturbing array equality checks. */
export function tagQueueOutcome(rows: AlertDelivery[], outcome: QueueDeliveriesOutcome): AlertDelivery[] {
  Object.defineProperty(rows, QUEUE_OUTCOME, { value: outcome, enumerable: false, configurable: true });
  return rows;
}

/** Read the queue outcome attached by a storage backend, inferring acknowledged vs ambiguous for plain mocks. */
export function getQueueOutcome(rows: AlertDelivery[], expectedCount: number): QueueDeliveriesOutcome {
  const tagged = (rows as AlertDelivery[] & { [QUEUE_OUTCOME]?: QueueDeliveriesOutcome })[QUEUE_OUTCOME];
  if (tagged) return tagged;
  return rows.length === expectedCount ? { status: "acknowledged", rows } : { status: "ambiguous", rows };
}

/** An automatic incident transition whose durable delivery rows may not yet be queued. */
export interface UnreconciledIncidentAlert {
  updateId: string;
  updateCreatedAt: Date;
  kind: "incident.opened" | "incident.resolved";
  reopened: boolean;
  slow: boolean;
  body: string;
  incident: Incident;
  monitor: Monitor;
}

/** A repeat alert whose claim this worker won: the incident, its monitor and the project's settings. */
export interface ReminderDue {
  incident: Incident;
  monitor: Monitor;
  project: ProjectAlerting;
  /** which repeat this is, starting at 1 */
  number: number;
}
export interface EscalationDue {
  incident: Incident;
  monitor: Monitor;
  step: EscalationTargets;
  /** which level this is, starting at 1 (it keeps counting when a policy repeats) */
  level: number;
  /** the escalation policy that drives this incident; absent for the project's own levels */
  policy?: { id: string; name: string; stepNumber: number; round: number } | null;
}

export interface DeliveryRetry {
  delivery: AlertDelivery;
  incident: Incident;
  monitor: Monitor;
  /** for a person notified directly, a stand-in channel built from their account (email address or push devices) */
  channel: AlertChannel;
}

// ── on-call ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type OncallRotationType = "daily" | "weekly" | "custom";
/** `days`: 0 = Sunday ... 6 = Saturday; `start`/`end` "HH:MM" in the schedule's zone; an end at or before the start crosses midnight. */
export type OncallRestriction = { days: number[]; start: string; end: string };
export interface OncallLayer {
  id: string;
  /** precedence: a higher position covers the lower ones wherever it has someone on call */
  position: number;
  name: string;
  userIds: string[];
  rotationType: OncallRotationType;
  shiftLengthHours: number | null;
  handoffTime: string;
  handoffWeekday: number | null;
  startDate: string;
  restrictions: OncallRestriction[];
}
/** A layer as written by a client: an `id` keeps an existing layer (and its id), none creates one. Position is the list order. */
export type OncallLayerInput = Omit<OncallLayer, "id" | "position"> & { id?: string };
export interface OncallSchedule {
  id: string;
  organizationId: string;
  /** null = workspace-wide */
  projectId: string | null;
  name: string;
  timeZone: string;
  /** bumped by every change to the schedule or its layers (optimistic concurrency) */
  version: number;
  layers: OncallLayer[];
  createdAt: Date;
  updatedAt: Date;
}
export type NewOncallSchedule = { projectId: string | null; name: string; timeZone: string; layers: OncallLayerInput[] };
export type OncallSchedulePatch = { name?: string; timeZone?: string; layers?: OncallLayerInput[] };
export interface OncallOverride {
  id: string;
  scheduleId: string;
  userId: string;
  startsAt: Date;
  endsAt: Date;
  createdBy: string | null;
  createdAt: Date;
}
/** One step of an escalation policy: notify these, then wait `timeoutMin` minutes for an acknowledgement. */
export interface PolicyStep {
  timeoutMin: number;
  channelIds: string[];
  userIds: string[];
  scheduleIds: string[];
}
export interface EscalationPolicy {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  steps: PolicyStep[];
  /** how many more times the steps run after the last one (0 = once) */
  repeatCount: number;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export type NewEscalationPolicy = { projectId: string | null; name: string; steps: PolicyStep[]; repeatCount: number };
export type EscalationPolicyPatch = { name?: string; steps?: PolicyStep[]; repeatCount?: number };
export interface WorkspaceMember {
  userId: string;
  name: string;
  email: string;
  role: string;
  locale: string | null;
}
/** What a versioned write answers: the new row, "conflict" when the version was stale, null when there is no such row. */
export type VersionedWrite<T> = T | "conflict" | null;
/** What notifying one escalation step did, for the incident's timeline and the audit log. */
export interface EscalationNotice {
  organizationId: string;
  projectId: string | null;
  incidentId: string;
  level: number;
  /** a team-only line for the incident timeline: who was notified and why */
  body: string;
  /** people notified directly (on call or named), one audit event each */
  userIds: string[];
  channelCount: number;
  policyId?: string | null;
  scheduleIds?: string[];
}

export interface WorkspaceSettings {
  alertLogRetentionDays: number;
  checkRetentionDays: number;
  incidentRetentionDays: number;
  /** email the owners a summary of the previous month */
  monthlyReport: boolean;
}

export type MaintenanceRecurrence = { frequency: "daily" | "weekly"; timeZone: string; until: string };

export interface MaintenanceWindow {
  seriesId?: string | null;
  recurrence?: MaintenanceRecurrence | null;
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  startsAt: Date;
  endsAt: Date;
  /** empty = all monitors in the workspace */
  monitorIds: string[];
  createdAt: Date;
}
export type NewMaintenance = Pick<MaintenanceWindow, "name" | "startsAt" | "endsAt" | "monitorIds" | "recurrence">;

export interface StatusPage {
  id: string;
  organizationId: string;
  projectId: string | null;
  slug: string;
  title: string;
  /** hostname the self-hosted server serves this page on, once verified (see customDomainVerifiedAt) */
  customDomain: string | null;
  /** TXT value expected at `_montral-challenge.<customDomain>` */
  customDomainToken: string | null;
  /** null until the TXT record matched; only verified domains are routed */
  customDomainVerifiedAt: Date | null;
  /** last scheduled re-check of a verified domain's TXT record */
  customDomainCheckedAt: Date | null;
  /** start of the current streak of failed re-checks; null while the record matches */
  customDomainFailingSince: Date | null;
  /** consecutive failed re-checks */
  customDomainFailures: number;
  /** last failed re-check outcome; with customDomainVerifiedAt null it explains a withdrawal */
  customDomainCheckError: "missing" | "mismatch" | "lookup_failed" | null;
  theme: string;
  showLatency: boolean;
  /** optional website the page header links to (http/https) */
  externalUrl: string | null;
  /** the owner asked to leave Montral's name and mark off the page and its mails (only honoured where the plan allows it) */
  hideBranding: boolean;
  /** uptime bars: green at or above `uptimeOkPct`, amber at or above `uptimeWarnPct`, red below (percent) */
  uptimeOkPct: number;
  uptimeWarnPct: number;
  /** the public MCP tools may serve this page */
  mcpEnabled: boolean;
  /** hours before maintenance starts that subscribers are reminded; 0 = never */
  maintenanceReminderHours: number;
  /** "public": anyone; "members": only signed-in members of the page's workspace */
  visibility: "public" | "members" | "password";
  /** PBKDF2 hash of the page password; internal, never sent to clients */
  accessPasswordHash: string | null;
  /** bumped to sign every outside visitor out */
  accessVersion: number;
  createdAt: Date;
}
export type NewStatusPage = { slug: string; title: string; theme?: string; showLatency?: boolean; externalUrl?: string | null; hideBranding?: boolean; visibility?: StatusPage["visibility"]; accessPasswordHash?: string | null };
export type StatusPagePatch = Partial<Pick<StatusPage, "title" | "theme" | "showLatency" | "externalUrl" | "hideBranding" | "uptimeOkPct" | "uptimeWarnPct" | "mcpEnabled" | "maintenanceReminderHours" | "visibility" | "accessPasswordHash">>;
export type PageComponentInput = { monitorId: string; groupName?: string };
export interface Subscriber {
  id: string;
  email: string;
  confirmedAt: Date | null;
  createdAt: Date;
}
export interface SubscriberTarget {
  email: string;
  locale: string | null;
  token: string;
  slug: string;
  title: string;
  /** the page asks to hide Montral's branding; the plan decides whether that is honoured */
  hideBranding: boolean;
  /** components the subscriber chose; empty = everything on the page */
  monitorIds: string[];
}

/** A maintenance window whose subscribers are due a reminder; the reminder was claimed for the caller alone. */
export interface MaintenanceReminder {
  window: MaintenanceWindow;
  page: StatusPage;
  subscribers: SubscriberTarget[];
}

/** One component's month, for the monthly report. */
export interface MonthlyComponent {
  name: string;
  /** percent, null when nothing was checked */
  uptime: number | null;
  downtimeMinutes: number;
  incidents: number;
}
export interface StatusBoard {
  /** granularity of each component's `days` */
  bucket: "hour" | "day";
  components: {
    id: string;
    name: string;
    group: string;
    status: MonitorStatus | "unknown";
    uptime90d: number | null;
    latencyMs?: number | null;
    latencyP95Ms?: number | null;
    days: { day: string; uptime: number }[];
  }[];
  /** unresolved incidents of the page, newest first; `updates` holds the public ones only */
  incidents: IncidentWithUpdates[];
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  createdAt: Date;
  metadata: string | null;
}
export interface UserProfile {
  name: string;
  email: string;
  locale: string | null;
  emailVerified: boolean;
  twoFactorEnabled: boolean | null;
}
export interface OwnedWorkspace {
  id: string;
  name: string;
  /** number of members, owner included */
  members: number;
}
export interface AccountExport {
  user: { id: string; name: string; email: string; emailVerified: boolean; locale: string | null; twoFactorEnabled: boolean | null; createdAt: Date } | null;
  sessions: unknown[];
  workspaces: unknown[];
  /** User-specific setup preferences, exported alongside their own account data. */
  onboardingDismissals: { organizationId: string; dismissedAt: Date }[];
}
export interface PushDevice {
  id: string;
  userId: string;
  token: string;
  platform: string;
  environment: "sandbox" | "production";
  locale: string | null;
  name: string | null;
  /** the person opted in to critical alerts for this device */
  critical: boolean;
  createdAt: Date;
  lastSeenAt: Date;
}
/** `critical` left out keeps the stored value (false for a new device). */
export type NewPushDevice = Pick<PushDevice, "token" | "platform" | "environment"> & { locale?: string | null; name?: string | null; critical?: boolean };

export interface Counts {
  monitors: number;
  incidents: number;
  "status-pages": number;
  alerting: number;
}

/** A workspace write was refused because suspension committed before the mutation acquired its fence. */
export class WorkspaceSuspendedError extends Error {
  constructor() {
    super("workspace_suspended");
    this.name = "WorkspaceSuspendedError";
  }
}

export interface Repo {
  // ── workspaces, users, projects ──────────────────────────────────────────────
  isMember(userId: string, orgId: string): Promise<boolean>;
  /** Has this address been invited to a workspace and not answered yet (case-insensitive)? */
  hasPendingInvitation(email: string): Promise<boolean>;
  /** The member's role in the workspace (owner, admin, member), or null when they are not a member. */
  memberRole(userId: string, orgId: string): Promise<string | null>;
  /** The workspace a user belongs to (first found), for API keys without one. */
  anyWorkspaceOf(userId: string): Promise<string | null>;
  /** True while the user's grant to this OAuth client is on file (deleting it revokes the agent at once). */
  hasOAuthConsent(userId: string, clientId: string): Promise<boolean>;
  /** Registers an OAuth protected resource (identifier = its URL) if it is not there yet. */
  ensureOAuthResource(identifier: string, name: string, scopes: string[]): Promise<void>;
  /** Every workspace a user belongs to (for picking one when authorizing an agent). */
  workspacesOf(userId: string): Promise<{ id: string; name: string }[]>;
  organization(orgId: string): Promise<Organization | null>;
  userProfile(userId: string): Promise<UserProfile | null>;
  setUserLocale(userId: string, locale: string): Promise<void>;
  /** This user's (not the whole team's) dashboard onboarding preference for this workspace. */
  onboardingDismissed(userId: string, orgId: string): Promise<boolean>;
  dismissOnboarding(userId: string, orgId: string): Promise<void>;
  /** Stored language of the account with this e-mail, if any. */
  localeByEmail(email: string): Promise<string | null>;
  /** Language of the workspace owner. */
  ownerLocale(orgId: string): Promise<string | null>;
  exportAccount(userId: string): Promise<AccountExport>;
  counts(orgId: string, projectId: string): Promise<Counts>;
  /** Monitors of the workspace (every project) that are not paused: what a plan's monitor cap counts. */
  activeMonitorCount(orgId: string): Promise<number>;
  cachedRdap(key: string, load: () => Promise<RdapCacheEntry>, refreshAheadMs?: number): Promise<RdapCacheEntry>;

  /** Workspaces this user owns (for the account-deletion guard). */
  ownedWorkspaces(userId: string): Promise<OwnedWorkspace[]>;
  deleteWorkspaces(ids: string[]): Promise<void>;
  /** A personal workspace with its default project. */
  createPersonalWorkspace(w: { id: string; name: string; slug: string; ownerId: string }): Promise<void>;
  /** Workspace to activate on sign-in: the previous session's if still a member, else the most recently joined. */
  preferredWorkspace(userId: string): Promise<string | null>;

  listProjects(orgId: string, scope: Scope): Promise<Pick<Project, "id" | "name" | "createdAt">[]>;
  countProjects(orgId: string): Promise<number>;
  /** Per project (within the key's scope): monitors, monitors that are down and unresolved incidents. */
  projectOverview(orgId: string, scope: Scope): Promise<ProjectOverview[]>;
  createProject(orgId: string, name: string): Promise<Project>;
  renameProject(orgId: string, id: string, name: string): Promise<Project | null>;
  /** False when deletion would violate the workspace's minimum of one project; serialized across replicas. */
  deleteProject(orgId: string, id: string): Promise<boolean>;
  /** The requested project if it belongs to the workspace, else the oldest (created on first use). */
  resolveProject(orgId: string, wanted?: string): Promise<string>;
  ensureDefaultProject(orgId: string): Promise<string>;

  // ── monitors ─────────────────────────────────────────────────────────────────
  /** One project, or several (the "All projects" view: the caller passes the ids it may see). */
  listMonitors(orgId: string, projectId: string | string[]): Promise<MonitorListItem[]>;
  /** Keyset-paginated, filterable monitor directory listing without truncating or overflowing large workspaces. */
  listMonitorsPage?(orgId: string, projectId: string | string[], opts: MonitorListPageOptions): Promise<MonitorListPage>;
  exportMonitors(orgId: string, projectId: string): Promise<Monitor[]>;
  getMonitor(orgId: string, id: string, scope: Scope): Promise<Monitor | null>;
  monitorDetail(monitorId: string): Promise<MonitorDetail>;
  monitorSloReport?(monitorId: string, windowDays?: number): Promise<MonitorSloReport | null>;
  createMonitor(orgId: string, projectId: string, input: NewMonitor): Promise<Monitor>;
  createMonitors(orgId: string, projectId: string, inputs: NewMonitor[]): Promise<void>;
  importMonitors(orgId: string, projectId: string, inputs: ImportMonitor[], options: { preview: boolean; maxActive: number | null }): Promise<ImportBatch>;
  updateMonitor(orgId: string, id: string, scope: Scope, patch: MonitorPatch, options?: { refreshHeartbeatDeadline?: boolean }): Promise<Monitor | null>;
  deleteMonitor(orgId: string, id: string, scope: Scope): Promise<void>;
  /** Which of `ids` belong to the workspace (and the key's projects). */
  ownedMonitorIds(orgId: string, ids: string[], scope: Scope): Promise<string[]>;
  monitorByHeartbeatToken(token: string): Promise<Monitor | null>;
  /** Atomically count a ping and renew its deadline; null if the monitor is paused or gone. */
  recordHeartbeatSuccess(id: string): Promise<Monitor | null>;
  /** Count a completed result against the latest stored streak, not its pre-check snapshot. */
  recordRecoveryProgress(m: Monitor, ok: boolean): Promise<{ successes: number; ready: boolean } | null>;
  /** Lock and verify the latest recovery streak, then resolve outage incidents and change state atomically. */
  completeRecovery(m: Monitor, status: "up" | "degraded", consecutiveSlow: number): Promise<Incident[] | null>;

  // ── checking ─────────────────────────────────────────────────────────────────
  /**
   * Atomically lease due monitors; concurrent callers never get the same monitor. The next due time moves one interval past
   * the previous *scheduled* time (not the time the check finished), so a fixed cron tick never skips a whole interval.
   */
  claimDue(limit: number): Promise<Monitor[]>;
  /** Load queued monitors, omitting workspaces suspended since they were leased. */
  monitorsByIds(ids: string[]): Promise<Monitor[]>;
  /**
   * Mark claimed runs as started by their monotonic generation. A suspended workspace may not start a queued run. Older generations are discarded, even after a newer
   * run; `token` is the leased deadline, retained for old messages and heartbeat validation.
   *
   * Stale runs are coalesced: a generation-based run is also not started (superseded: never checked or billed) when a
   * result for the monitor was recorded after the run was claimed, or while an earlier run that started within its
   * timeout plus a short margin has not recorded its result yet. A backlog of queued runs for one monitor thus ends
   * in one check, while a run claimed after the latest result always starts.
   */
  beginRuns(runs: { id: string; token: Date; generation?: number }[]): Promise<string[]>;
  /** Hand claimed monitors back, due right now, when their work could not be queued. Monitors that moved on since are left alone. */
  releaseClaims(runs: { id: string; token: Date }[]): Promise<void>;
  /** Atomically accept a ping using current configuration and renew its deadline; null if paused or deleted. */
  recordHeartbeatObservation(m: Monitor): Promise<Monitor | null>;
  /** Run `work` inside one PostgreSQL transaction holding `FOR KEY SHARE` on `organization` and refusing if suspended. */
  withUnsuspendedWorkspace?<T>(orgId: string, work: () => Promise<T>): Promise<{ suspended: true } | { suspended: false; value: T }>;
  /** Persist a bounded observation independently of mutable alert/incident state. False rejects a stale or duplicate run. */
  recordObservation(m: Monitor, result: { ok: boolean; latencyMs?: number | null }, options?: { generation?: number; heartbeatPing?: boolean }): Promise<boolean>;
  /** All durations are milliseconds; unknown is never implicitly counted as healthy. */
  timeCoverage(orgId: string, monitorId: string, scope: Scope, days: 7 | 30, now?: Date): Promise<TimeCoverage | null>;
  /** Store a raw result and fold it into its hourly rollup. */
  recordCheck(r: NewCheck): Promise<void>;
  /**
   * Store one raw result per region of a run checked from several, and fold the run into the hourly rollup once, as
   * `summary` (the verdict across regions), so uptime counts runs and not regions.
   */
  recordRegionResults(monitorId: string, results: RegionResult[], summary: { ok: boolean; latencyMs?: number | null }): Promise<void>;
  acceptDomainExpiry(snapshot: Monitor, expiry: DomainExpiry): Promise<boolean>;
  setMonitorState(id: string, state: MonitorState): Promise<void>;
  /** Is a maintenance window of the monitor's project (or a workspace-wide one) covering it right now? */
  underMaintenance(m: Pick<Monitor, "id" | "organizationId" | "projectId">): Promise<boolean>;
  /** Delete raw results and alert history past each workspace's retention, and old rollups. */
  purgeExpired(): Promise<void>;
  /**
   * Delete workspace audit events older than `olderThanDays` (at least 30) through the database's retention function,
   * the only deletion the append-only audit table allows. Returns how many were removed. Optional for test backends.
   */
  pruneAuditEvents?(olderThanDays: number, options?: { batch?: number; maxBatches?: number }): Promise<number>;
  /** Store one browser-check run (bounded per monitor: older runs and screenshots are dropped). Optional for test backends. */
  recordBrowserRun?(r: NewBrowserRun): Promise<void>;
  /** The latest browser-check runs of a monitor, newest first, without screenshot bytes. */
  listBrowserRuns?(monitorId: string, limit: number): Promise<BrowserRun[]>;
  /** The PNG of one run of that monitor and whether that run used secrets, or null. */
  browserRunScreenshot?(monitorId: string, runId: string): Promise<{ png: Uint8Array; usedSecrets: boolean } | null>;
  /** The kinds and times of the monitor's latest browser runs, newest first. */
  recentBrowserRunKinds?(monitorId: string, limit: number): Promise<{ kind: BrowserRun["kind"]; createdAt: Date }[]>;
  /** Unchecked browser monitors not yet covered by a digest, grouped by workspace. */
  pendingUncheckedDigests?(): Promise<UncheckedDigest[]>;
  /**
   * A capacity deferral of a browser monitor: starts (or continues) its deferral streak and stores a 'deferred' run at
   * most once per interval. Returns when the streak started.
   */
  noteBrowserDeferral?(monitorId: string, intervalSec: number, reason: string): Promise<{ deferredSince: Date }>;
  /** A non-browser check that did not run (its metered plan could not be read): starts or continues the deferral streak, no run row. */
  noteCheckDeferral?(monitorId: string): Promise<{ deferredSince: Date }>;
  /** The check happened (ran, or failed in the runtime): the deferral streak is over. */
  clearBrowserDeferral?(monitorId: string): Promise<void>;
  /** Record that a digest covered these monitors' current unchecked streak. */
  markUncheckedNotified?(monitorIds: string[]): Promise<void>;
  /** Drop the screenshots of the monitor's runs that used secrets (its secrets changed). */
  purgeSecretScreenshots?(monitorId: string): Promise<void>;
  /** Mark the monitor unchecked now; true only for the call that started the streak. */
  markUnchecked?(monitorId: string): Promise<boolean>;
  // ── probe regions (operator) ─────────────────────────────────────────────────
  /** What is stored about each probe region: drain flag and last-seen health. Optional for test backends. */
  probeRegionStates?(): Promise<ProbeRegionState[]>;
  /**
   * A probe answered (`answered`), or could not be asked (`reason` is one of the fixed, secret-free strings of
   * probes.ts). Updates last-seen health; a region that answers ends its unreachable streak.
   */
  noteProbeHealth?(region: string, answered: boolean, reason?: string): Promise<void>;
  /** Drain or undrain a region: a drained region is not asked, and its monitors confirm from elsewhere. */
  setProbeRegionDrain?(region: string, drain: { drained: boolean; by: string | null; note: string | null }): Promise<void>;
  /** Persistently deactivate/activate a configured probe; activation requires successful proof within five minutes. */
  setProbeRegionEnabled?(region: string, enabled: boolean, operatorId: string, configurationFingerprint: string | null): Promise<{ changed: boolean; enabled: boolean; validationRequired: boolean }>;
  /** Latest operator actions for a probe, newest first; never exposed to workspace members. */
  probeRegionDrainEvents?(region: string, limit: number): Promise<ProbeRegionDrainEvent[]>;
  /** Persist the fixed outcome class of an operator validation attempt; no probe response or credential material. */
  recordProbeRegionValidation?(region: string, outcome: ProbeRegionValidationEvent["outcome"], operatorId: string, configurationFingerprint: string | null): Promise<void>;
  /** Latest secret-free operator validation outcomes, newest first. */
  probeRegionValidationEvents?(region: string, limit: number): Promise<ProbeRegionValidationEvent[]>;
  /** Latest lifecycle actions for a probe, newest first; never exposed to workspace members. */
  probeRegionLifecycleEvents?(region: string, limit: number): Promise<ProbeRegionLifecycleEvent[]>;
  /** List non-secret managed registration records; they are not probe execution targets. */
  listManagedProbeRegistrations?(limit: number, afterRegion?: string): Promise<{ registrations: ManagedProbeRegistration[]; nextCursor: string | null }>;
  /** Create a registration and append its audit record in one transaction. */
  createManagedProbeRegistration?(input: Pick<ManagedProbeRegistration, "region" | "displayName" | "endpointUrl" | "createdBy">): Promise<
    | { created: true; registration: ManagedProbeRegistration }
    | { created: false; conflict: "region" | "endpoint" }
  >;
  /** Apply a valid registration-state transition and audit it atomically. */
  transitionManagedProbeRegistration?(region: string, state: ManagedProbeRegistrationState, operatorId: string): Promise<
    | { outcome: "missing" }
    | { outcome: "invalid_transition"; current: ManagedProbeRegistrationState }
    | { outcome: "unchanged" | "changed"; registration: ManagedProbeRegistration }
  >;
  /** List a bounded, non-secret registration audit history. */
  managedProbeRegistrationEvents?(region: string, limit: number): Promise<ManagedProbeRegistrationEvent[]>;
  /** Persist an already encrypted envelope as inactive material and append its audit event atomically. */
  prepareManagedProbeCredential?(input: {
    region: string; versionId: string; formatVersion: 1; algorithm: "A256GCM"; keyVersion: number;
    nonce: Uint8Array; ciphertext: Uint8Array; operatorId: string;
  }): Promise<"prepared" | "missing_registration" | "registration_inactive" | "credential_exists" | "prepared_credential_exists">;
  /** Read exactly one encrypted, prepared envelope for a registered region. No decryption or execution occurs here. */
  preparedManagedProbeCredentialEnvelope?(region: string, versionId: string): Promise<PreparedManagedProbeCredentialEnvelope | null>;
  /** Read exactly one encrypted, verified envelope for a registered region prior to activation proof verification. */
  verifiedManagedProbeCredentialEnvelope?(region: string, versionId: string): Promise<PreparedManagedProbeCredentialEnvelope | null>;
  /** Revoke inactive credential material and append its audit event atomically. */
  revokeManagedProbeCredential?(region: string, versionId: string, operatorId: string): Promise<"revoked" | "missing" | "already_revoked">;
  /** Secret-free credential lifecycle events, newest first, with a bounded limit. */
  managedProbeCredentialEvents?(region: string, limit: number): Promise<ManagedProbeCredentialEvent[]>;
  /** Persist the token digest and public signed envelope; revalidate registration, endpoint, and prepared credential transactionally. */
  issueManagedProbeEnrollmentGrant?(input: {
    id: string; region: string; versionId: string; endpointUrl: string; tokenDigest: Uint8Array; nonceDigest: Uint8Array;
    signedEnvelope: unknown; expiresAt: Date; operatorId: string;
  }): Promise<"issued" | "missing_registration" | "registration_inactive" | "endpoint_mismatch" | "credential_unavailable" | "pending_grant_exists" | "invalid_expiry">;
  /** Load one still-live, immutable grant envelope for retry; callers must revalidate it cryptographically. */
  managedProbeEnrollmentGrantForDelivery?(id: string, region: string): Promise<ManagedProbeEnrollmentGrantDelivery | null>;
  /** Find the current still-live grant for a region so an operator retry reuses it after a replica restart. */
  managedProbeIssuedEnrollmentGrantForDelivery?(region: string): Promise<ManagedProbeEnrollmentGrantDelivery | null>;
  /** Read the exact endpoint only while the persistent registration is eligible for enrollment. */
  managedProbeRegistrationForEnrollment?(region: string): Promise<{ region: string; endpointUrl: string } | null>;
  /** Read only non-secret lifecycle state after a proof settlement or restart. */
  managedProbeCredentialState?(region: string, versionId: string): Promise<ManagedProbeCredentialState | null>;
  /** Current staging credential version (`prepared` or `verified`) for operator enrollment or rotation. */
  managedProbeEnrollmentCredentialVersion?(region: string): Promise<{ versionId: string; state: "prepared" | "verified" } | null>;
  /** Current active runtime credential version metadata for a registered region; no ciphertext or secret. */
  managedProbeActiveCredentialVersion?(region: string): Promise<{
    versionId: string;
    state: "active" | "retiring";
    activatedAt: Date;
    retiringUntil: Date | null;
    expiresAt: Date | null;
  } | null>;
  /** Persist or reuse an unexpired signed activation command envelope so crash/DB retries replay the exact `commandId`. */
  issueOrReuseManagedProbeActivationGrant?(input: {
    id: string;
    region: string;
    versionId: string;
    endpointUrl: string;
    retirePreviousVersionId: string | null;
    overlapMs: number;
    credentialExpiresAt: Date | null;
    signedEnvelope: unknown;
    expiresAt: Date;
    operatorId: string;
  }): Promise<
    | { status: "issued" | "reused"; grant: ManagedProbeActivationGrantDelivery }
    | { status: "already_active"; activatedAt: Date; expiresAt: Date | null }
    | { status: "unavailable" | "invalid_overlap" | "invalid_expiry" }
  >;
  /** Promote a verified credential to active and bound-retire any prior active credential (<= 15 min overlap). */
  activateManagedProbeCredential?(input: {
    region: string;
    versionId: string;
    operatorId: string;
    overlapMs?: number;
    expiresAt?: Date | null;
    commandId?: string;
  }): Promise<
    | {
        outcome: "activated";
        previousVersionId: string | null;
        previousState: "retiring" | "revoked" | null;
        previousRetiringUntil: Date | null;
        activatedAt: Date;
        expiresAt: Date | null;
      }
    | { outcome: "already_active"; activatedAt: Date; expiresAt: Date | null }
    | { outcome: "unavailable" | "invalid_overlap" | "invalid_expiry" }
  >;
  /** Read the current active runtime credential envelope only while registration is registered and unexpired. */
  activeManagedProbeCredentialEnvelope?(region: string): Promise<ActiveManagedProbeCredentialEnvelope | null>;
  /** List managed probe regions that currently have a live registered registration and non-expired active credential. */
  activeManagedProbeRegions?(): Promise<ActiveManagedProbeRegion[]>;
  /** Sweep expired active or retiring managed probe credentials to `revoked` with `expire` audit events. */
  expireManagedProbeCredentials?(actorId?: string): Promise<number>;
  /** List non-revoked managed probe credential envelopes sealed under an older KEK version. */
  listManagedProbeCredentialsForRewrap?(
    belowKeyVersion: number,
    limit?: number,
    after?: { keyVersion: number; region: string; versionId: string },
    regions?: string[],
  ): Promise<ManagedProbeCredentialRewrapRow[]>;
  /** Atomically replace ciphertext and increment keyVersion under a strictly monotonic KEK rewrap. */
  rewrapManagedProbeCredentialEnvelope?(input: {
    region: string;
    versionId: string;
    fromKeyVersion: number;
    toKeyVersion: number;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
    operatorId: string;
  }): Promise<"rewrapped" | "missing" | "stale">;
  /** List pending remote probe revocation deliveries, oldest first. */
  pendingManagedProbeRevocations?(region?: string, limit?: number): Promise<ManagedProbeRevocationOutboxEntry[]>;
  /** Record a remote revocation delivery attempt without losing pending outbox state. */
  recordManagedProbeRevocationAttempt?(outboxId: string): Promise<void>;
  /** Mark a remote probe revocation delivery acknowledged after signed probe confirmation. */
  ackManagedProbeRevocation?(input: {
    outboxId: string;
    region: string;
    versionId: string | null;
    actorId: string;
  }): Promise<"acked" | "unavailable">;
  /** Consume a grant after proof verification, bound to the persisted nonce digest and current registration state. */
  consumeManagedProbeEnrollmentGrantById?(input: {
    id: string; nonceDigest: Uint8Array; region: string; versionId: string; endpointUrl: string; actorId: string;
  }): Promise<"consumed" | "unavailable">;
  /** Atomically consume a grant only when token, nonce, region, exact endpoint, credential version, and live state match. */
  consumeManagedProbeEnrollmentGrant?(input: {
    tokenDigest: Uint8Array; nonceDigest: Uint8Array; region: string; versionId: string; endpointUrl: string; actorId: string;
  }): Promise<"consumed" | "unavailable">;
  /** Secret-free enrollment audit, newest first and bounded. */
  managedProbeEnrollmentGrantEvents?(region: string, limit: number): Promise<ManagedProbeEnrollmentGrantEvent[]>;
  /** How many unpaused monitors list each region id. */
  monitorsPerRegion?(): Promise<Record<string, number>>;
  /** A run happened: the monitor is checked again (a conditional UPDATE in the database, never based on a stale read). */
  clearUnchecked?(monitorId: string): Promise<void>;
  /** E-mail addresses of the workspace's owners and admins. */
  managerEmails?(orgId: string): Promise<string[]>;
  /** Fixed-window counter shared across isolates; true while within `limit`. */
  withinLimit(key: string, limit: number, windowSec: number): Promise<boolean>;

  // ── incidents ────────────────────────────────────────────────────────────────
  /** One project, or several (the "All projects" view); newest first, at most 100. */
  listIncidents(orgId: string, projectId: string | string[]): Promise<IncidentWithMonitor[]>;
  /** Is the incident on one of the key's projects (or not tied to a monitor)? */
  incidentVisible(orgId: string, id: string, scope: Scope): Promise<boolean>;
  incidentDetail(orgId: string, id: string): Promise<IncidentDetail | null>;
  createIncident(inc: NewIncident, firstUpdate?: NewIncidentUpdate): Promise<Incident>;
  /**
   * Opens an automatic incident unless the monitor already has an open one of that kind (outage or latency): then
   * nothing is written and null comes back, so only the check that really opened it sends the alert.
   */
  openAutoIncident(inc: NewIncident, firstUpdate: NewIncidentUpdate): Promise<Incident | null>;
  /** Set the status (stamping `resolvedAt` when resolved) and append an update. */
  postIncidentUpdate(orgId: string, id: string, u: NewIncidentUpdate): Promise<{ incident: Incident; update: IncidentUpdate } | null>;
  acknowledgeIncident(orgId: string, id: string, userId: string): Promise<Incident | null>;
  /** Sets or clears the root cause and postmortem; fields left out stay as they are. */
  updateIncidentWriteUp(orgId: string, id: string, w: IncidentWriteUp): Promise<Incident | null>;
  /** An unresolved incident of the monitor: an automatic latency one with `slow`, otherwise any other (outage or manual) one. */
  hasOpenIncident(monitorId: string, slow: boolean): Promise<boolean>;
  hadIncidentSince(monitorId: string, since: Date): Promise<boolean>;
  /**
   * Reopens the monitor's automatic outage incident that was resolved at or after `since` (the latest one), appending
   * `body` as an update and replacing its evaluation note; acknowledgement, reminders and escalation start over. Incidents a
   * person resolved are left alone. Null when there is none, or when another check reopened it first.
   */
  reopenIncident(monitorId: string, since: Date, body: string, evaluationNote: string): Promise<Incident | null>;
  /** Did a person resolve one of the monitor's outage incidents during its current failing streak (since the last passing check)? */
  outageHandledByPerson(monitorId: string): Promise<boolean>;
  /** Unresolved incidents of the monitor: its outage ones, or with `slow` only the automatic latency ones. */
  openIncidents(monitorId: string, slow: boolean): Promise<Incident[]>;
  /** Resolves an open incident; false when it was already resolved (another check got there first). */
  resolveIncident(id: string, body: string): Promise<boolean>;
  /** Resolves an open incident atomically with its update row and returns the transition identifier. */
  resolveIncidentWithUpdate?(id: string, body: string): Promise<{ resolved: boolean; updateId?: string; resolvedAt?: Date }>;
  /** Was this incident's alert suppressed (flapping)? */
  incidentMuted(id: string): Promise<boolean>;

  // ── alerting ─────────────────────────────────────────────────────────────────
  listChannels(orgId: string, projectId: string): Promise<AlertChannel[]>;
  getChannel(orgId: string, id: string, scope: Scope): Promise<AlertChannel | null>;
  /** `projectId` null = a workspace-wide channel, shared by every project. */
  createChannel(orgId: string, projectId: string | null, c: NewChannel): Promise<AlertChannel>;
  updateChannel(orgId: string, id: string, scope: Scope, patch: ChannelPatch): Promise<AlertChannel | null>;
  deleteChannel(orgId: string, id: string, scope: Scope): Promise<void>;
  /** Enabled channels (the project's own and the workspace-wide ones) that new monitors of the project start out with. */
  autoEnabledChannelIds(orgId: string, projectId: string): Promise<string[]>;
  /** Monitors that list the channel explicitly (a monitor with no list alerts every channel, so it does not count). */
  monitorsUsingChannel(orgId: string, channelId: string): Promise<{ id: string; name: string; projectId: string | null }[]>;
  /** Enabled channels to alert: the listed ones, or (no list) the project's own plus workspace-wide ones. */
  /** Registers a device for the user; a token that belonged to someone else moves to this user. */
  upsertPushDevice(userId: string, d: NewPushDevice): Promise<PushDevice>;
  listPushDevices(userId: string): Promise<PushDevice[]>;
  /** Legacy iOS removal by APNs token; retained for existing mobile clients. */
  deletePushDevice(userId: string, token: string): Promise<boolean>;
  /** Web-console removal by public row ID, scoped to the signed-in owner; APNs tokens never enter URL paths. */
  deletePushDeviceById(userId: string, id: string): Promise<boolean>;
  /** Devices of every member of the workspace. */
  pushDevicesForOrganization(orgId: string): Promise<PushDevice[]>;
  /** APNs said the token is dead: forget it, whoever owns it. */
  deletePushDeviceByToken(token: string): Promise<void>;
  /** Workspaces where the user is owner or admin and that have no push channel yet. */
  managedOrgsWithoutPushChannel(userId: string): Promise<string[]>;
  /** Channels to alert; with `withDisabled` the switched-off ones are listed too, so the skip can be recorded. */
  channelsToAlert(orgId: string, o: { channelIds: string[]; projectId?: string | null; withDisabled?: boolean }): Promise<AlertChannel[]>;
  /** Write rows that are already final (skipped, muted, test). Best effort. */
  logDeliveries(rows: NewDelivery[]): Promise<void>;
  /** Write rows as `pending`, ready to be claimed; returns the rows that were stored (none when the log is unavailable). */
  queueDeliveries(rows: NewDelivery[]): Promise<AlertDelivery[]>;
  /** Write rows as `pending` with explicit persistence outcome classification and dedupe-key recovery. */
  queueAlertDeliveries?(rows: NewDelivery[]): Promise<QueueDeliveriesOutcome>;
  /** Discover automatic incident transitions whose durable delivery rows were not committed. */
  unreconciledIncidentAlerts?(o: { minAgeSec: number; maxAgeSec: number; limit: number }): Promise<UnreconciledIncidentAlert[]>;
  /** Check whether an alert_delivery row with this dedupeKey already exists. */
  hasDeliveryDedupeKey?(dedupeKey: string): Promise<boolean>;
  /** One conditional UPDATE: pending -> sending. Null when another worker holds the row or it is not due. */
  claimDelivery(id: string): Promise<AlertDelivery | null>;
  /** Read the live operator suspension state immediately before an external alert send. */
  organizationSuspended?(orgId: string): Promise<boolean>;
  /** Checkpoint only the current sending attempt; false means this worker no longer owns the claim. */
  markDeliveryEmailQuotaAttempt(id: string, attempts: number): Promise<boolean>;
  /**
   * Close a claimed row. `retryInSec` puts a failed row back to pending for another attempt; null leaves it failed.
   * Only a row still in `sending` is touched, so a late finisher cannot overwrite a sweep's decision.
   */
  finishDelivery(id: string, r: { status: "sent" | "failed" | "skipped"; error: string | null; message: string | null; retryInSec?: number | null; /** the attempt did not reach the provider (routing policy unavailable): do not use up the attempt budget */ keepAttempts?: boolean }): Promise<void>;
  /** Claim failed incident alerts that are due a retry (a few attempts, with backoff). */
  claimRetries(limit: number): Promise<DeliveryRetry[]>;
  /** Housekeeping: hand rows stuck in `sending` back to pending, or fail them after `maxAttempts`. Returns how many moved. */
  sweepStuckDeliveries(o: { stuckSec: number; maxAttempts: number }): Promise<number>;
  /** All alerts of one incident, oldest first. */
  incidentDeliveries(orgId: string, incidentId: string): Promise<AlertDelivery[]>;
  channelsByIds(orgId: string, ids: string[]): Promise<AlertChannel[]>;
  /** Start the incident's repeat and escalation clocks from the project's settings. */
  scheduleFollowUps(incident: Pick<Incident, "id" | "startedAt">, projectId: string | null): Promise<void>;
  /** Claim up to `limit` repeats that are due; each is returned to exactly one caller, and only the latest missed one is sent. Monitors for which `skip` answers true are left unclaimed (and uncounted). */
  claimReminders(limit: number, skip?: (monitor: Monitor) => Promise<boolean>): Promise<ReminderDue[]>;
  /**
   * Claim up to `limit` escalation steps that are due. Each step is handed to exactly one caller (a conditional UPDATE on
   * the level that was read), however many servers run this at once. A monitor with an escalation policy follows the
   * policy (step timeouts, repeats); otherwise the project's levels apply.
   */
  claimEscalations(limit: number): Promise<EscalationDue[]>;
  /** The incident's acknowledgement and resolution as stored right now; re-read just before a repeat or escalation is sent. Optional for test backends. */
  incidentFollowUpState?(incidentId: string): Promise<{ acknowledgedAt: Date | null; resolvedAt: Date | null } | null>;
  /** Writes the step's team-only timeline entry and one system audit event per person notified. Optional for test backends. */
  recordEscalationNotice?(n: EscalationNotice): Promise<void>;
  getProjectAlerting(orgId: string, projectId: string): Promise<ProjectAlerting | null>;
  saveProjectAlerting(orgId: string, projectId: string, v: ProjectAlerting): Promise<ProjectAlerting | null>;
  /** Deliveries of the project (and workspace-wide ones), newest first. */
  listDeliveries(orgId: string, projectId: string, o: { limit: number; before?: Date; beforeId?: string }): Promise<AlertDelivery[]>;
  /** Single delivery in the workspace + project (or workspace-wide) scope. */
  getDelivery?(orgId: string, projectId: string, id: string): Promise<AlertDelivery | null>;
  /** Load incident, monitor, and channel context needed to manually replay a failed delivery. */
  getDeliveryContext?(orgId: string, id: string): Promise<{ delivery: AlertDelivery; incident: Incident | null; monitor: Monitor | null; channel: AlertChannel | null } | null>;
  /**
   * Confirmed subscribers of the pages showing this monitor. For an incident without a monitor (`monitorId` null) they are
   * those of the pages of `projectId` (a page without a project counts as the workspace's oldest project's).
   */
  subscribersFor(orgId: string, monitorId: string | null | undefined, projectId?: string | null): Promise<SubscriberTarget[]>;
  getSettings(orgId: string): Promise<WorkspaceSettings>;
  saveSettings(orgId: string, patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings>;
  exportWorkspace?(orgId: string): Promise<Record<string, unknown>>;

  listMaintenance(orgId: string, projectId: string): Promise<MaintenanceWindow[]>;
  /** One window by id, whatever its age (the list is capped); null when it is not in this workspace or outside `scope`. */
  getMaintenance(orgId: string, id: string, scope: Scope): Promise<MaintenanceWindow | null>;
  createMaintenance(orgId: string, projectId: string, w: NewMaintenance): Promise<MaintenanceWindow>;
  /** Each returns the windows it actually changed (empty when nothing matched). */
  deleteMaintenance(orgId: string, id: string, scope: Scope): Promise<MaintenanceChange[]>;
  endMaintenance(orgId: string, id: string, scope: Scope): Promise<MaintenanceChange[]>;
  cancelMaintenanceSeries(orgId: string, seriesId: string, scope: Scope): Promise<MaintenanceChange[]>;

  // ── on-call ──────────────────────────────────────────────────────────────────
  /** Current members of the workspace with their account address and language. */
  listMembers(orgId: string): Promise<WorkspaceMember[]>;
  /** Schedules with their layers; a project-limited key sees its projects' and the workspace-wide ones. */
  listOncallSchedules(orgId: string, scope: Scope): Promise<OncallSchedule[]>;
  getOncallSchedule(orgId: string, id: string, scope: Scope): Promise<OncallSchedule | null>;
  /** Several schedules of the workspace by id (unknown ids are left out). */
  oncallSchedulesByIds(orgId: string, ids: string[]): Promise<OncallSchedule[]>;
  createOncallSchedule(orgId: string, s: NewOncallSchedule): Promise<OncallSchedule>;
  /** Applies the patch only when the stored version is still `version`, then bumps it; layers are replaced in the same transaction. */
  updateOncallSchedule(orgId: string, id: string, scope: Scope, version: number, patch: OncallSchedulePatch): Promise<VersionedWrite<OncallSchedule>>;
  /** "in_use" (with the names of what uses it) when an escalation policy or a project's levels still name the schedule. */
  /** `usedBy` names only what `scope` may read; the rest is counted ("N in other projects"). `projectId` of a deleted row is for the audit log. */
  deleteOncallSchedule(orgId: string, id: string, scope: Scope, version?: number): Promise<{ status: "deleted" | "conflict" | "in_use" | "not_found"; usedBy?: string[]; projectId?: string | null }>;
  /** Overrides of these schedules (of the workspace) that overlap [from, to). */
  listOncallOverrides(orgId: string, scheduleIds: string[], from: Date, to: Date): Promise<OncallOverride[]>;
  /**
   * Adds an override unless the schedule already has `limits.perSchedule` overrides that have not ended, or the person
   * already has `limits.perUser` on it (counted under a per-schedule lock, so concurrent requests cannot exceed them).
   */
  createOncallOverride(orgId: string, scheduleId: string, o: { userId: string; startsAt: Date; endsAt: Date; createdBy: string | null }, limits?: { perSchedule: number; perUser: number }): Promise<OncallOverride | "limit_schedule" | "limit_user" | null>;
  getOncallOverride(orgId: string, scheduleId: string, id: string): Promise<OncallOverride | null>;
  deleteOncallOverride(orgId: string, scheduleId: string, id: string): Promise<OncallOverride | null>;
  listEscalationPolicies(orgId: string, scope: Scope): Promise<EscalationPolicy[]>;
  getEscalationPolicy(orgId: string, id: string, scope: Scope): Promise<EscalationPolicy | null>;
  createEscalationPolicy(orgId: string, p: NewEscalationPolicy): Promise<EscalationPolicy>;
  updateEscalationPolicy(orgId: string, id: string, scope: Scope, version: number, patch: EscalationPolicyPatch): Promise<VersionedWrite<EscalationPolicy>>;
  /** Monitors that used the policy fall back to their project's levels. */
  deleteEscalationPolicy(orgId: string, id: string, scope: Scope, version?: number): Promise<{ status: "deleted" | "conflict" | "not_found"; monitors?: number; projectId?: string | null }>;
  /** Monitors of the workspace that use the policy. */
  /** Monitors using the policy that `scope` may read (a project-limited key never learns other projects' monitor names). */
  monitorsUsingPolicy(orgId: string, policyId: string, scope?: Scope): Promise<{ id: string; name: string }[]>;
  /** Stores a new calendar feed token hash for the person, revoking their previous ones in this workspace. */
  createOncallCalendarToken(orgId: string, userId: string, tokenHash: string): Promise<{ id: string; createdAt: Date }>;
  /** Revokes the person's feed tokens in this workspace; returns how many were active. */
  revokeOncallCalendarTokens(orgId: string, userId: string): Promise<number>;
  /** The workspace and person of an active token whose owner is still a member; null otherwise. Marks the token used. */
  oncallCalendarByToken(tokenHash: string): Promise<{ organizationId: string; userId: string } | null>;
  /** Whether the person has an active feed token in this workspace, and since when. */
  oncallCalendarStatus(orgId: string, userId: string): Promise<{ createdAt: Date; lastUsedAt: Date | null } | null>;

  // ── status pages ─────────────────────────────────────────────────────────────
  listStatusPages(orgId: string, projectId: string): Promise<StatusPage[]>;
  getStatusPage(orgId: string, id: string, scope: Scope): Promise<StatusPage | null>;
  slugTaken(slug: string): Promise<boolean>;
  createStatusPage(orgId: string, projectId: string, p: NewStatusPage, components?: PageComponentInput[], scope?: Scope): Promise<StatusPage>;
  /** Atomically enforce a workspace-wide page cap even with concurrent requests across projects/replicas. */
  createStatusPageWithinLimit(orgId: string, projectId: string, p: NewStatusPage, maxPages: number, components?: PageComponentInput[], scope?: Scope): Promise<StatusPage | null>;
  /** Password replacements, visibility transitions and explicit revocation advance access atomically. */
  updateStatusPage(id: string, patch: StatusPagePatch, options?: { revokeAccess?: true; components?: { orgId: string; values: PageComponentInput[]; scope: Scope } }): Promise<void>;
  deleteStatusPage(id: string): Promise<void>;
  pageComponents(pageId: string): Promise<{ monitorId: string; groupName: string }[]>;
  /** Replace the page's components; monitors not in the workspace (or the key's projects) are dropped. */
  setPageComponents(pageId: string, orgId: string, comps: PageComponentInput[], scope: Scope): Promise<void>;
  listSubscribers(pageId: string): Promise<Subscriber[]>;
  deleteSubscriber(orgId: string, pageId: string, subscriberId: string): Promise<void>;

  // public read model + subscriptions (no workspace context)
  statusPageBySlug(slug: string): Promise<StatusPage | null>;
  statusBoard(page: StatusPage): Promise<StatusBoard>;
  /** Incidents shown on a page (its monitors' plus workspace-level ones), newest first. */
  pageIncidents(page: StatusPage, o: { limit: number; before?: Date }): Promise<IncidentWithUpdates[]>;
  subscriberCount(pageId: string): Promise<number>;
  /**
   * Adds the address, or finds the row it already has. `token` is the stored one (the given token only for a new row).
   * A pending row takes the newest locale and component choice; a confirmed row is never changed, whoever asks again.
   */
  addSubscriber(s: { pageId: string; email: string; token: string; locale: string; monitorIds?: string[]; accessVersion?: number }): Promise<{ locale: string | null; token: string; confirmed: boolean; created: boolean } | null>;
  /** Maintenance windows touching the page (its monitors', plus workspace-wide ones) that end after `since`, active/upcoming first, closest to now first. */
  pageMaintenance(page: StatusPage, o: { since?: Date; limit: number }): Promise<MaintenanceWindow[]>;
  /** Windows that start within their page's reminder lead time, each claimed once per page; claimed rows come back with their subscribers. */
  claimMaintenanceReminders(limit: number): Promise<MaintenanceReminder[]>;
  /** Gives a claim back, so the next tick sends the reminder again (nothing could be sent). */
  releaseMaintenanceReminder(maintenanceId: string, statusPageId: string): Promise<void>;
  /** Workspaces that want a report for `month` (YYYY-MM) and had none yet; each is claimed once. */
  claimMonthlyReports(month: string, limit: number): Promise<string[]>;
  /** STAGED ONLY: atomically claim fresh workspace-months AND persist their current
   * owner recipient snapshots in the same PostgreSQL transaction. A worker crash
   * before commit leaves neither claim nor recipients; after commit recipients
   * are recoverable. Excludes legacy claimed months and months with any prior
   * outbox records to prevent replay. Does NOT send any mail. */
  claimMonthlyReportsWithRecipients(month: string, limit: number): Promise<string[]>;
  /** STAGED ONLY: read the *same* once-frozen workspace/month report on any
   * restart. Data contains confidential workspace and monitor names; never
   * expose it through public/owner HTTP or logs. */
  monthlyReportFrozenContent(orgId: string, month: string): Promise<{
    workspaceName: string; components: MonthlyComponent[];
  } | null>;
  /** STAGED ONLY: atomically insert a frozen report before the first provider
   * attempt, if an actual prepared outbox/claim exists and none of its rows
   * have been attempted. Return previously frozen content on a concurrent win.
   * NEVER replace a frozen version or backfill after any attempt. */
  freezeMonthlyReportContent(orgId: string, month: string, content: {
    workspaceName: string; components: MonthlyComponent[];
  }): Promise<{ workspaceName: string; components: MonthlyComponent[] } | null>;
  /** STAGED ONLY: discover already committed, still-prepared recipient work
   * from an existing opted-in outbox. Never infer work from legacy org-only
   * claims with no outbox rows; no recipient addresses leave this method. */
  recoverPreparedMonthlyReportWorkspaces(month: string, limit: number): Promise<string[]>;
  /** Reopen a monthly claim only if its month still matches, before any delivery is attempted. */
  releaseMonthlyReportClaim(orgId: string, month: string): Promise<void>;
  /** Reserve one owner/month outbox record, only for a claimed opted-in workspace-month.
   * Transactional/idempotent: returns newly inserted rows only; no sender or quota consumption occurs.
   * STAGED ONLY: calling these APIs does not enable automatic email dispatch. */
  reserveMonthlyReportRecipients(orgId: string, month: string, owners: { userId: string; email: string; locale: string | null }[]): Promise<number>;
  /** Transition a prepared owner to attempted (exactly one claimant), before any SMTP call. */
  attemptMonthlyReportRecipient(orgId: string, month: string, userId: string): Promise<boolean>;
  /** Record an explicit outcome for an already-attempted owner; never requeue uncertain sends. */
  finishMonthlyReportRecipient(orgId: string, month: string, userId: string, outcome: "accepted" | "uncertain"): Promise<boolean>;
  /** Staged internal dispatcher only: prepared monthly owner snapshot, scoped to workspace+month.
   * Never expose recipient addresses from this method via a public API. */
  preparedMonthlyReportRecipients(orgId: string, month: string): Promise<{ userId: string; email: string; locale: string | null }[]>;
  /** STAGED INTERNAL ONLY. Caller MUST provide a previously authenticated actor.
   * Verifies current owner role in PostgreSQL; does NOT send or retry mail.
   * Reviews only an old attempted/uncertain record; stores evidence SHA-256,
   * never the provider reference. Exactly one decision per recipient/month. */
  reconcileMonthlyReportRecipient(
    orgId: string, month: string, recipientUserId: string, actorUserId: string,
    decision: "provider_accepted" | "unresolved", evidenceRef: string,
  ): Promise<boolean>;
  /** STAGED INTERNAL ONLY. At most 50 mature unreviewed ambiguous attempts.
   * Only opaque user IDs, state and attempt timestamp; no recipient emails,
   * raw provider references, or evidence digests leave the database. */
  pendingMonthlyReportReconciliations(orgId: string, month: string, actorUserId: string): Promise<{
    recipientUserId: string; state: "attempted" | "uncertain"; attemptedAt: Date;
  }[]>;
  /** Current owner-only review summary, with no recipient addresses or raw evidence. */
  monthlyReportReconciliationSummary(orgId: string, month: string, actorUserId: string): Promise<{
    pending: number; unresolved: number; confirmed: number;
  }>;
  /** Workspace-scoped outbox aggregate, without exposing recipient addresses. */
  monthlyReportRecipientCounts(orgId: string, month: string): Promise<Record<"prepared" | "attempted" | "accepted" | "uncertain" | "skipped", number>>;
  /** Per-component uptime, downtime and incident count between the two instants. */
  monthlyReport(orgId: string, from: Date, to: Date): Promise<MonthlyComponent[]>;
  /** Emails and locales of the workspace owners. */
  ownerContacts(orgId: string): Promise<{ email: string; locale: string | null }[]>;
  /** Marks the token confirmed; returns the page slug it belongs to (null for unknown tokens). */
  confirmSubscriber(token: string): Promise<string | null>;
  removeSubscriber(token: string): Promise<string | null>;
  // ── probe credentials, DAG dependencies & SLO burn alerts (Wave 10) ──────────
  listProbeCredentials?(orgId: string, projectId?: string | string[] | null): Promise<ProbeCredential[]>;
  getProbeCredential?(orgId: string, id: string, scope: Scope): Promise<ProbeCredentialStored | null>;
  createProbeCredential?(input: NewProbeCredential): Promise<ProbeCredential>;
  updateProbeCredential?(orgId: string, id: string, scope: Scope, patch: ProbeCredentialPatch): Promise<ProbeCredential | null>;
  deleteProbeCredential?(orgId: string, id: string, scope: Scope): Promise<{ deleted: boolean; inUse?: boolean }>;
  monitorDependencySubgraph?(orgId: string, monitorId: string, maxDepth?: number): Promise<MonitorDependencyGraph>;
  monitorsEnabledForSloBurnAlerts?(): Promise<Monitor[]>;
  sloBurnMetricsForMonitor?(monitorId: string, targetPct: number, windowDays: number): Promise<{
    n5m: number; fail5m: number; n30m: number; fail30m: number; n1h: number; fail1h: number; n6h: number; fail6h: number;
    burnRate5m: number | null; burnRate30m: number | null; burnRate1h: number | null; burnRate6h: number | null;
  }>;
  openBurnIncidentsForMonitor?(monitorId: string): Promise<Incident[]>;
}

/** A maintenance window a delete, end or cancel touched. */
export type MaintenanceChange = { id: string; projectId: string | null };

/** An open database: the repo plus the pieces that are tied to a specific backend. */
export interface Database {
  repo: Repo;
  /** The `database` option of Better Auth, built for this backend. */
  authDatabase: unknown;
  /** Apply the embedded schema migrations; returns the tags applied. */
  migrate(): Promise<string[]>;
  /**
   * Run edition-specific SQL migrations within a single, advisory-locked
   * database transaction. Optional for test/in-memory backends.
   * The scoped Database exposes a transaction-bound query function.
   */
  migrateEdition?<T>(apply: (db: Database) => Promise<T>): Promise<T>;
  /**
   * Run a parameterised SQL statement ($1, $2, …) and return its rows. For editions that keep their own tables next to
   * ours (the hosted edition's subscriptions and usage) so they need neither a second connection nor changes to `Repo`.
   */
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /**
   * Run `work` in one PostgreSQL transaction: every query of the scoped database commits together or not at all.
   * Optional for test/in-memory backends.
   */
  transaction?<T>(work: (scoped: Database) => Promise<T>): Promise<T>;
  close(timeoutSec?: number): Promise<void>;
}
export type OpenDatabase = (connectionString: string, opts?: { max?: number }) => Database;

/** Time inferred from bounded observations, not exact outage duration or a contractual SLA. */
export interface TimeCoverage {
  from: string;
  to: string;
  totalMs: number;
  states: { up: number; down: number; degraded: number; paused: number; unknown: number };
  observedMaintenanceMs: number;
  policy: "bounded-observation-v1";
}

/**
 * The stand-in channel for a person notified directly by an escalation step: their account's email address, or the push
 * devices they registered. It goes through the same delivery rows, claims, retries and routing as a real channel; the
 * delivery row keeps the person's id (`targetUserId`) instead of a channel id.
 */
export function personalChannel(organizationId: string, person: { userId: string; name: string; email: string }, type: "email" | "push"): AlertChannel {
  return {
    id: `personal:${type}:${person.userId}`,
    organizationId,
    projectId: null,
    type,
    name: person.name?.trim() || person.email,
    config: type === "email" ? { to: person.email, personal: true, userId: person.userId } : { personal: true, userId: person.userId },
    enabled: true,
    autoEnable: false,
    createdAt: new Date(0),
  };
}
