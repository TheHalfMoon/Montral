import { zValidator } from "../bounded-validator";
import { MANUAL_CHECK_WINDOW_SEC, MANUAL_CHECKS_PER_WINDOW, manualChecks } from "../manual-check-gate";
import { decodeMonitorPageCursor, type MonitorStatus, type Repo } from "@montral/repo";
import { WorkspaceSuspendedError } from "@montral/repo";
import { Hono, type Context } from "hono";
import { limitedJsonBody } from "../json-body-budget";
import { z } from "zod";
import type { AppEnv } from "../env";
import { audit, auditChanges, csvRow } from "../audit";
import { ALL_PROJECTS, cookieValue, isManager, listedProjects, requireManager, uuidParams } from "../middleware";
import { allowanceResetsAt, creditCost } from "../entitlements";
import { runUnsuspendedTransaction, suspendedResponse, workspaceSuspended } from "../suspension";
import { isWorkers, targetProblem } from "../netguard";
import { WORKERS_UNSUPPORTED } from "../certificate";
import { PING_WORKERS_UNSUPPORTED } from "../ping";
import { BROWSER_MIN_INTERVAL_SEC, browserCreationProblem, browserRuntimeHealth, browserUrlProblem } from "../browser-check";
import { browserConfigSchema, browserSecretsSchema, missingSecretProblem, secretRefs, type BrowserConfig } from "../browser-steps";
import { applySecretUpdate, maskedSecrets } from "../browser-secrets";
import { MASK, maskHeaders, restoreHeaders, sameJson } from "../secrets";
import { checkOne, nextAfter, refundBrowserSeconds, refundCredits, refundRegionCredits, reserveBrowserSeconds, spendAllOrNothing, unusedBrowserSeconds, unusedRegionCredits } from "../scheduler";
import { DEACTIVATED, DRAINED, deactivatedRegions, drainedRegions, isRegionAvailable, runInRegion } from "../probes";
import { AUTO, effectiveRegions, PROBE_TYPES, REGION_ID, withinPlanRegions } from "../regions";

import { HTTP_METHODS, MAX_REQUEST_BODY_BYTES, methodAllowsBody, requestBodyProblem } from "../http-request";
import { GRPC_WORKERS_UNSUPPORTED } from "../grpc";
import { httpChainProblem, MAX_CHAIN_EXTRACTIONS_PER_STEP, MAX_CHAIN_STEPS, VAR_NAME_RE } from "../http-chain";
import {
  ASSERTION_OPS,
  ASSERTION_SOURCES,
  JSON_MATCH_MODES,
  MAX_ASSERTIONS,
  MAX_JSON_EXPECTED_LENGTH,
  MAX_JSON_PATH_LENGTH,
  assertionsProblem,
  jsonPathProblem,
} from "../json-assertion";

const assertionSchema = z.object({
  source: z.enum(ASSERTION_SOURCES as [string, ...string[]]) as z.ZodType<"status" | "header" | "body" | "json" | "latency">,
  path: z.string().max(200).optional(),
  op: z.enum(ASSERTION_OPS as [string, ...string[]]) as z.ZodType<"equals" | "contains" | "exists" | "regex" | "gt" | "lt" | "gte" | "lte">,
  expected: z.union([z.string().max(500), z.number().finite(), z.null()]).optional(),
});

const httpChainStepSchema = z.object({
  name: z.string().trim().max(80).optional(),
  method: z.enum(HTTP_METHODS).default("GET"),
  url: z.string().min(1).max(2048),
  headers: z.record(z.string().max(100), z.string().max(2000)).optional(),
  body: z.string().max(MAX_REQUEST_BODY_BYTES).nullable().optional(),
  expectedStatus: z.number().int().min(100).max(599).optional(),
  maxRedirects: z.number().int().min(0).max(10).nullable().optional(),
  assertions: z.array(assertionSchema).max(MAX_ASSERTIONS).optional(),
  extract: z.array(z.object({
    from: z.enum(["json", "header"]),
    path: z.string().min(1).max(200),
    as: z.string().regex(VAR_NAME_RE),
  })).max(MAX_CHAIN_EXTRACTIONS_PER_STEP).optional(),
});

const httpChainSchema = z.object({
  steps: z.array(httpChainStepSchema).min(1).max(MAX_CHAIN_STEPS),
  timeoutMs: z.number().int().min(1000).max(30000).optional(),
});

const fields = {
  name: z.string().min(1).max(120).describe("Display name shown in the dashboard, alerts and status-page components."),
  type: z.enum(["http", "tcp", "dns", "heartbeat", "postgres", "mysql", "redis", "websocket", "domain", "certificate", "ping", "browser", "grpc", "http_chain"]).describe("Check protocol; immutable after creation. Supports http, tcp, dns, heartbeat, postgres, mysql, redis, websocket, domain, certificate, ping, browser, grpc (Node runtime), and http_chain (1-5 step API transaction)."),
  target: z.string().max(2048).describe("HTTP: absolute http(s) URL. WebSocket: ws:// or wss:// URL. TCP: host:port. DNS: hostname. Domain: explicit registered domain, without scheme or path; not a subdomain. Certificate: host or host:port (default port 443). Ping: hostname or IP address, without scheme, port or path. Browser: set from the first goto step (ignored when given). Database/Redis: connection URL for that protocol. Heartbeat: leave empty. Public targets only by default."),
  domainExpiryWarnDays: z.number().int().min(1).max(365).describe("Domain and certificate monitors: fail when the registration or certificate expiration is this many days away or closer; unknown domain dates also fail explicitly."),
  method: z.enum(HTTP_METHODS).describe("HTTP request method; ignored for other monitor types."),
  requestBody: z.string().max(MAX_REQUEST_BODY_BYTES).nullable().describe("HTTP request body, up to 16384 UTF-8 bytes; unavailable with GET or HEAD. Set Content-Type using headers. Null clears it. Masked values preserve stored secrets on update; owners and admins can read bodies."),
  expectedStatus: z.number().int().min(100).max(599).describe("HTTP response status that counts as healthy; an expected 3xx is checked without following the redirect."),
  intervalSec: z.number().int().min(60).max(86400).describe("Seconds between checks, or the expected heartbeat period. Domain and certificate checks are bounded to 3600-86400 seconds; daily domain checks are recommended. Hosted plans may require a longer interval."),
  timeoutMs: z.number().int().min(1000).max(30000).describe("Maximum duration of a check in milliseconds; for domain checks, each IANA/registry request has this timeout and shared cache locks wait at most 3 seconds."),
  failureThreshold: z.number().int().min(1).max(10).describe("Consecutive failed checks required before opening an incident."),
  recoveryThreshold: z.number().int().min(1).max(10).describe("Consecutive successful runs (or heartbeat pings) required to recover from down. Default 1; a multi-region vote counts once. Does not delay latency-only recovery."),
  // no count limit of its own: a region must be configured on the deployment, and only a plan can cap how many one monitor uses
  regions: z.array(z.string().regex(REGION_ID)).min(1).transform((r) => [...new Set(r)]).describe("Region ids from list_regions. auto uses this deployment; explicit regions work for HTTP, TCP and WebSocket only. A supplied list replaces the existing one."),
  keyword: z.string().max(500).nullable().describe("HTTP response-body text, or for WebSocket the first message received, to test; null disables keyword matching."),
  keywordMode: z.enum(["contains", "absent"]).describe("Whether the HTTP response body (or the WebSocket message) must contain keyword or must not contain it."),
  // blank means "no JSON assertion"; the syntax is checked by jsonAssertionProblem, so a bad path gets a plain { error }
  jsonPath: z.string().max(MAX_JSON_PATH_LENGTH).transform((v) => v || null).nullable().describe("HTTP only: path of one value in the JSON response body, such as status, $.data.items[0].state or [\"key with space\"]. Dot keys, [index] and [\"quoted key\"] only, at most 32 segments. Null or empty string disables the JSON assertion; HEAD requests skip it."),
  jsonExpected: z.string().max(MAX_JSON_EXPECTED_LENGTH).nullable().describe("HTTP only: text the value at jsonPath must equal or contain. Strings compare as they are; numbers, booleans, null, objects and arrays compare as compact JSON, so \"true\" matches true and \"42\" matches 42. Required for equals and contains; ignored by exists."),
  jsonMatch: z.enum(JSON_MATCH_MODES).describe("How the value at jsonPath is tested: equals (whole value), contains (substring of its text form) or exists (present, any value including null)."),
  // an absolute http(s) URL or a path; blank means "any destination"
  expectedLocation: z.string().trim().max(2048).refine((v) => v === "" || v.startsWith("/") || /^https?:\/\/\S+$/i.test(v), "Use a full http(s) URL or a path starting with /").transform((v) => v || null).nullable().describe("For an expected HTTP redirect (3xx), require this Location URL or path; null or empty string accepts any destination."),
  headers: z.record(z.string().max(100), z.string().max(2000)).describe("HTTP (or WebSocket handshake) request headers; replaces the header map. An empty object removes all custom headers. Existing masked values preserve stored secrets."),
  // sent as one text message after the handshake; blank means "handshake only"
  wsMessage: z.string().max(2000).transform((v) => v || null).nullable().describe("WebSocket only: text message sent once the connection is open; a message must then come back within the timeout. Not a secret: put credentials in headers. Null or empty string checks the handshake only."),
  browser: browserConfigSchema.nullable().describe("Browser monitors only: { steps, timeoutMs, screenshot }. steps (1-20, the first a goto): goto {url}, click {selector}, fill {selector, value | secretRef}, press {key}, waitFor {selector | text}, assertText {selector?, contains | equals}, assertUrl {pattern; * wildcard, a leading / matches path and query}, assertStatus {code}; each may set timeoutMs (500-30000, default 10000). timeoutMs is the whole journey (5000-60000, default 30000). screenshot: never (default) or on_failure (PNG up to 200 KB, secret fields masked). evaluate {script} runs page JavaScript that must return true (owners and admins only; no secrets in such a journey)."),
  browserSecrets: browserSecretsSchema.describe("Browser monitors only: secrets for fill steps (secretRef), name -> value. Write-only: responses show every name with ••••••••. Send •••••••• to keep a stored value, null to delete it; the map replaces the stored one. Encrypted at rest. Changing the journey while keeping stored secrets requires an owner or admin."),
  dnsRecordType: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]).describe("DNS record type; default A. Queries Cloudflare's public DoH resolver."),
  dnsExpectedValue: z.string().max(2000).transform((v) => v || null).nullable().describe("Optional DNS answer value. At least one answer of the selected type must match. TXT uses quoted DNS presentation; MX includes priority. Empty or null accepts any answer of that type."),
  dnsMatchMode: z.enum(["exact", "contains"]).describe("DNS answer match: exact or case-sensitive substring. Hostnames in CNAME/NS and MX exact matches ignore case and trailing dots."),
  graceSec: z.number().int().min(0).max(86400).describe("Extra seconds allowed after a heartbeat deadline before it counts as missed; used only for heartbeat monitors."),
  channelIds: z.array(z.string().uuid()).max(50).describe("Alert-channel UUIDs from list_channels. Replaces the selected channels; an empty list clears them. Newly created monitors also inherit auto-enabled channels."),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).describe("Dashboard filter labels; a supplied list replaces the existing tags, and an empty list clears them."),
  slowThresholdMs: z.number().int().min(100).max(60000).describe("Latency in milliseconds above which a successful check counts as slow."),
  slowAlertAfter: z.number().int().min(0).max(20).describe("Consecutive slow checks required for a slow-response alert; zero disables these alerts."),
  // another monitor of the same project; while it is down this one opens no incidents and sends no alerts
  dependsOnMonitorId: z.string().uuid().nullable().describe("Parent monitor UUID in the same project; suppresses new incidents and alerts while the parent is down. Null removes the dependency."),
  // several regions: how many must fail before the monitor goes down; 0 = a majority of the regions that answered
  minRegionsFailing: z.number().int().min(0).max(20).describe("Failed regions needed to mark a multi-region monitor down; zero uses a majority of regions that answered."),
  // a workspace escalation policy (GET /escalation-policies) that replaces the project's escalation levels for this monitor
  escalationPolicyId: z.string().uuid().nullable().describe("Escalation policy UUID from the escalation policies API (workspace-wide or this project's). Unacknowledged incidents follow its steps, notifying channels, people and whoever is on call, instead of the project's escalation levels. Null uses the project's levels."),
  sloTargetPct: z.number().min(50).max(99.999).nullable().describe("Optional availability SLO objective percentage (50–99.999) evaluated over sloWindowDays."),
  sloWindowDays: z.number().int().refine((v) => v === 7 || v === 30 || v === 90, "SLO window must be 7, 30, or 90 days").nullable().describe("Rolling SLO evaluation window in days (7, 30, or 90)."),
  expectedHeaderName: z.string().trim().max(100).refine((v) => v === "" || /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/.test(v), "Invalid HTTP header name").transform((v) => v || null).nullable().describe("HTTP only: response header name required (case-insensitive). Null clears it."),
  expectedHeaderValue: z.string().max(500).refine((v) => !/[\r\n]/.test(v), "Header value must not contain newlines").transform((v) => v || null).nullable().describe("HTTP only: exact trimmed header value required when expectedHeaderName is set; null requires presence only."),
  maxRedirects: z.number().int().min(0).max(10).nullable().describe("HTTP only: maximum HTTP redirects to follow (0-10); null uses the deployment default."),
  assertions: z.array(assertionSchema).max(MAX_ASSERTIONS).nullable().describe("HTTP only: ordered structured assertions (status, header, body, json, latency)."),
  httpChain: httpChainSchema.nullable().describe("http_chain only: declarative 1-5 step HTTP journey with variable extraction."),
  grpcService: z.string().trim().max(255).refine((v) => !/[\u0000-\u001f]/.test(v), "Invalid gRPC service name").transform((v) => v || null).nullable().describe("grpc only: gRPC service name for grpc.health.v1.Health/Check (null/empty = server health)."),
  grpcTls: z.boolean().describe("grpc only: connect over TLS + ALPN h2 (default true); false uses cleartext h2c."),
  probeCredentialId: z.string().uuid().nullable().describe("Optional encrypted OAuth2 or mTLS credential UUID (managers only; forces region auto)."),
  parentMonitorIds: z.array(z.string().uuid()).max(10).transform((ids) => [...new Set(ids)]).describe("Parent monitor UUIDs in the same project (DAG up to depth 10)."),
  dependencyMode: z.enum(["any", "all"]).describe("Suppression mode across parents: any (default) suppresses when any parent is down; all requires all parents down."),
  sloBurnAlertsEnabled: z.boolean().describe("Opt-in dual-window active SLO burn-rate alerts (fast 1h+5m and slow 6h+30m)."),
  sloFastBurnThreshold: z.number().positive().max(1000).nullable().describe("Optional fast-window burn-rate override threshold."),
  sloSlowBurnThreshold: z.number().positive().max(1000).nullable().describe("Optional slow-window burn-rate override threshold."),
};

/** Create: omitted fields take defaults. */
const body = z.object({
  ...fields,
  type: fields.type.default("http"),
  target: fields.target.default(""),
  method: fields.method.default("GET"),
  requestBody: fields.requestBody.default(null),
  domainExpiryWarnDays: fields.domainExpiryWarnDays.default(30),
  expectedStatus: fields.expectedStatus.default(200),
  intervalSec: fields.intervalSec.default(60),
  timeoutMs: fields.timeoutMs.default(10000),
  failureThreshold: fields.failureThreshold.default(3),
  recoveryThreshold: fields.recoveryThreshold.default(1),
  regions: fields.regions.default(["auto"]),
  keyword: fields.keyword.default(null),
  keywordMode: fields.keywordMode.default("contains"),
  jsonPath: fields.jsonPath.default(null),
  jsonExpected: fields.jsonExpected.default(null),
  jsonMatch: fields.jsonMatch.default("equals"),
  expectedLocation: fields.expectedLocation.default(null),
  headers: fields.headers.default({}),
  wsMessage: fields.wsMessage.default(null),
  browser: fields.browser.default(null),
  browserSecrets: fields.browserSecrets.default({}),
  dnsRecordType: fields.dnsRecordType.default("A"),
  dnsExpectedValue: fields.dnsExpectedValue.default(null),
  dnsMatchMode: fields.dnsMatchMode.default("exact"),
  graceSec: fields.graceSec.default(0),
  channelIds: fields.channelIds.default([]),
  tags: fields.tags.default([]),
  slowThresholdMs: fields.slowThresholdMs.default(1500),
  slowAlertAfter: fields.slowAlertAfter.default(0),
  dependsOnMonitorId: fields.dependsOnMonitorId.default(null),
  minRegionsFailing: fields.minRegionsFailing.default(0),
  escalationPolicyId: fields.escalationPolicyId.default(null),
  sloTargetPct: fields.sloTargetPct.default(null),
  sloWindowDays: fields.sloWindowDays.default(null),
  expectedHeaderName: fields.expectedHeaderName.default(null),
  expectedHeaderValue: fields.expectedHeaderValue.default(null),
  maxRedirects: fields.maxRedirects.default(null),
  assertions: fields.assertions.default(null),
  httpChain: fields.httpChain.default(null),
  grpcService: fields.grpcService.default(null),
  grpcTls: fields.grpcTls.default(true),
  probeCredentialId: fields.probeCredentialId.default(null),
  parentMonitorIds: fields.parentMonitorIds.default([]),
  dependencyMode: fields.dependencyMode.default("any"),
  sloBurnAlertsEnabled: fields.sloBurnAlertsEnabled.default(false),
  sloFastBurnThreshold: fields.sloFastBurnThreshold.default(null),
  sloSlowBurnThreshold: fields.sloSlowBurnThreshold.default(null),
});

const IMPORT_MAX = 500;
const sourceSchema = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9._:-]+$/);
export const monitorImportSchema = z.object({
  source: sourceSchema.optional().describe("Stable source namespace, such as uptime-kuma:production. Reuse it on retries; defaults to json. Per-row source takes precedence."),
  destination: z.object({ organizationId: z.string(), projectId: z.string().uuid() }).optional().describe("Optional on preview. For import_monitors, pass the destination returned by the preview: the import is then refused if the active workspace or project changed. Without it the monitors go to the active project."),
  monitors: z.array(z.record(z.string(), z.unknown())).min(1).max(IMPORT_MAX).describe("Monitor records. Give each a stable sourceId (or id). Source IDs ignore surrounding whitespace. Missing ids use a hash of type, name and target. Repeated identities are skipped, never overwritten."),
});
const FIELD_KEYS = Object.keys(fields);
/** Never exported: values are write-only, and the export would only carry the mask. */
const NOT_EXPORTED = ["channelIds", "dependsOnMonitorId", "parentMonitorIds", "probeCredentialId", "escalationPolicyId", "browserSecrets"];

/** Accepts our own export plus the common spellings of other tools (UptimeRobot, Uptime Kuma, common monitoring tool style). */
function normaliseImport(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = { ...(raw as Record<string, unknown>) };
  r.name ??= r.friendly_name ?? r.friendlyName ?? r.id;
  r.target ??= r.url ?? r.hostname ?? r.host;
  if (r.target != null && r.port && typeof r.target === "string" && !r.target.includes(":") && r.type === "port") r.target = `${r.target}:${r.port}`;
  r.intervalSec ??= typeof r.interval === "number" ? Math.max(60, r.interval) : undefined;
  if (Array.isArray(r.regions) && r.regions.length === 0) delete r.regions;
  r.keyword ??= r.keyword_value ?? r.expectedKeyword ?? undefined;
  const t = typeof r.type === "string" ? r.type.toLowerCase() : undefined;
  if (t) r.type = ({ https: "http", keyword: "http", port: "tcp", "tcp-port": "tcp", mysql: "mysql", postgres: "postgres", postgresql: "postgres", "websocket-upgrade": "websocket", ws: "websocket" } as Record<string, string>)[t] ?? t;
  const o: Record<string, unknown> = {};
  for (const k of FIELD_KEYS) if (r[k] !== undefined && r[k] !== null) o[k] = r[k];
  if (r.keyword === null) o.keyword = null;
  // a new monitor never carries over ids, so a bad channel, dependency, or credential reference cannot slip in
  delete o.channelIds;
  delete o.dependsOnMonitorId;
  delete o.parentMonitorIds;
  delete o.probeCredentialId;
  delete o.escalationPolicyId;
  // an export taken by a non-manager carries placeholders instead of header values: they are not real values
  if (o.headers && typeof o.headers === "object" && !Array.isArray(o.headers)) {
    o.headers = Object.fromEntries(Object.entries(o.headers as Record<string, unknown>).filter(([, v]) => v !== MASK));
  }
  return o;
}

/** Update: only named fields change (defaults here would silently reset the rest); type is immutable. */
const patchBody = z.object(fields).partial().omit({ type: true }).extend({ paused: z.boolean().optional().describe("True pauses checks and alerts; false resumes checking with pending status. Prefer pause_monitor or resume_monitor for this change alone.") });

/** Exposed for the MCP tool definitions so they cannot drift from the REST validation. */
export const monitorCreateSchema = body;
export const monitorPatchSchema = patchBody;

const DNS_DEFAULTS = { dnsRecordType: "A", dnsExpectedValue: null, dnsMatchMode: "exact" } as const;

/**
 * What is wrong with a monitor's JSON assertion, or null. Only HTTP monitors have one, its path must parse, and equals /
 * contains need something to compare with ("" is a value; null is not).
 */
export function jsonAssertionProblem(v: { type: string; method?: string | null; jsonPath?: string | null; jsonExpected?: string | null; jsonMatch?: string | null }): string | null {
  if (v.type !== "http") return v.jsonPath || v.jsonExpected != null ? "JSON assertions are supported for HTTP monitors only" : null;
  // a HEAD response has no body: the assertion would be skipped and the monitor pass on its status alone
  if (v.jsonPath && (v.method ?? "GET").toUpperCase() === "HEAD") return "A JSON assertion needs a response body; HEAD requests have none";
  const badPath = jsonPathProblem(v.jsonPath);
  if (badPath) return badPath;
  if (v.jsonPath && (v.jsonMatch ?? "equals") !== "exists" && v.jsonExpected == null) return "jsonExpected is required when jsonMatch is equals or contains";
  return null;
}

/** Browser fields on a monitor of another type, or a browser monitor without its journey. */
/** Whether a journey has a script (evaluate) step. */
const hasScript = (b: unknown) => !!b && typeof b === "object" && Array.isArray((b as { steps?: unknown }).steps) && (b as { steps: { action?: unknown }[] }).steps.some((s) => s?.action === "evaluate");
const scriptForbidden = (c: Context<AppEnv>) => c.json({ error: "Only workspace owners and admins can add or change a browser journey with a script step", code: "browser_script_requires_manager" }, 403);
const browserFieldProblem = (type: string, v: { browser?: unknown; browserSecrets?: Record<string, unknown> }) =>
  type === "browser" ? (v.browser ? null : "A browser monitor needs a journey (browser.steps)") : v.browser || Object.keys(v.browserSecrets ?? {}).length ? "browser and browserSecrets are for browser monitors only" : null;

export function httpAssertionProblem(v: { type: string; expectedHeaderName?: string | null; expectedHeaderValue?: string | null; maxRedirects?: number | null }): string | null {
  if (v.type !== "http") {
    if (v.expectedHeaderName || v.expectedHeaderValue != null || v.maxRedirects != null) {
      return "Response header and max-redirect assertions are supported for HTTP monitors only";
    }
    return null;
  }
  if (v.expectedHeaderValue != null && !v.expectedHeaderName) {
    return "expectedHeaderName is required when expectedHeaderValue is set";
  }
  return null;
}

function creationProblem(v: z.infer<typeof body>): string | null {
  if (v.requestBody === MASK) return "A masked request body cannot be imported or created; supply the original body";
  if (Object.values(v.browserSecrets).some((x) => x === MASK || x === null)) return "Browser secrets must be given as values when a monitor is created";
  if (v.httpChain?.steps.some((s) => s.body === MASK || Object.values(s.headers ?? {}).some((h) => h === MASK))) {
    return "Masked values cannot be used when creating an http_chain monitor";
  }
  const browser = browserFieldProblem(v.type, v);
  if (browser) return browser;
  if (v.type === "certificate" && isWorkers()) return `${WORKERS_UNSUPPORTED}; this deployment runs on Cloudflare Workers`;
  if (v.type === "ping" && isWorkers()) return `${PING_WORKERS_UNSUPPORTED}; this deployment runs on Cloudflare Workers`;
  if (v.type === "grpc" && isWorkers()) return `${GRPC_WORKERS_UNSUPPORTED}; this deployment runs on Cloudflare Workers`;
  if (v.type !== "grpc" && v.grpcService) return "grpcService is supported for grpc monitors only";
  if (v.type === "http_chain" && !v.httpChain) return "httpChain is required for http_chain monitors";
  if (v.type !== "http_chain" && v.httpChain) return "httpChain is supported for http_chain monitors only";
  if (v.type !== "http" && v.assertions && v.assertions.length > 0) return "Monitor assertions are supported for HTTP monitors only";
  if (v.probeCredentialId && !["http", "http_chain", "grpc"].includes(v.type)) {
    return "probeCredentialId is supported for http, http_chain, and grpc monitors only";
  }
  if ((v.sloBurnAlertsEnabled || v.sloFastBurnThreshold != null || v.sloSlowBurnThreshold != null) && v.sloTargetPct == null) {
    return "sloTargetPct is required when SLO burn-rate alerts are enabled";
  }
  return requestBodyProblem(v) ?? jsonAssertionProblem(v) ?? httpAssertionProblem(v) ?? (v.type === "http" ? assertionsProblem(v.assertions, v.method) : null);
}

/**
 * What a spot check returns: the verdict fields only. Never the browser run (steps, screenshot bytes) or any other
 * nested object a check type may add, so nothing binary or secret-derived is ever serialised into a response.
 */
export function spotCheckResult(o: { ok: boolean; statusCode?: number; latencyMs?: number; error?: string }) {
  return { ok: o.ok === true, ...(typeof o.statusCode === "number" ? { statusCode: o.statusCode } : {}), ...(typeof o.latencyMs === "number" ? { latencyMs: o.latencyMs } : {}), ...(typeof o.error === "string" ? { error: o.error } : {}) };
}

/** Every goto of a journey must be a target this deployment allows (the egress policy refuses the rest at run time too). */
async function journeyTargetProblem(config: BrowserConfig): Promise<string | null> {
  for (const s of config.steps) {
    if (s.action !== "goto") continue;
    const problem = await browserUrlProblem(s.url);
    if (problem) return problem;
  }
  return null;
}

/** Types whose expiry is checked rather than their availability: an interval of 1 hour to 1 day is enough and is enforced. */
const EXPIRY_TYPES: readonly string[] = ["domain", "certificate"];
const expiryInterval = (sec: number) => Math.min(86400, Math.max(sec, 3600));

const newMonitor = (v: z.infer<typeof body>) => ({
  ...v,
  // by now every value is ciphertext (create) or the map is empty (other types): nulls and masks were refused
  browserSecrets: v.browserSecrets as Record<string, string>,
  ...(v.type !== "dns" ? DNS_DEFAULTS : {}),
  heartbeatToken: v.type === "heartbeat" ? crypto.randomUUID().replace(/-/g, "") : null,
  // a new heartbeat monitor must not be "missed" before its first ping is even due
  ...(v.type === "heartbeat" ? { nextCheckAt: nextAfter({ ...v, type: "heartbeat" as const }) } : {}),
});

/** A new monitor also alerts the project's auto-enable channels, on top of whatever it was given. */
async function withAutoChannels(repo: Repo, orgId: string, projectId: string, channelIds: string[]) {
  const auto = await repo.autoEnabledChannelIds(orgId, projectId);
  return auto.length ? [...new Set([...channelIds, ...auto])] : channelIds;
}

async function channelProblem(c: Context<AppEnv>, projectId: string | null, ids: string[]) {
  const unique = [...new Set(ids)];
  const channels = await c.get("repo").channelsByIds(c.get("orgId"), unique);
  if (channels.length !== unique.length || channels.some((ch) => ch.organizationId !== c.get("orgId") || (ch.projectId != null && ch.projectId !== projectId))) {
    return c.json({ error: "One or more alert channels are not available in this project", code: "invalid_channel" }, 400);
  }
  return null;
}

/**
 * What the workspace's plan refuses (HTTP 402), or null. `add` is how many active monitors the request would add and
 * `intervalSec` the interval it asks for. Deployments without plans (self-hosted) never refuse.
 */
async function overPlan(c: Context<AppEnv>, o: { add?: number; intervalSec?: number }) {
  const orgId = c.get("orgId");
  const plan = await c.get("entitlements").plan(orgId);
  if (!plan) return null;
  if (o.intervalSec !== undefined && o.intervalSec < plan.minIntervalSec) {
    return c.json({ error: `The ${plan.name} plan checks at most every ${plan.minIntervalSec / 60} min`, code: "interval_not_allowed", minIntervalSec: plan.minIntervalSec, plan: plan.id, upgradeUrl: plan.upgradeUrl }, 402);
  }
  if (o.add && plan.maxActiveMonitors !== null) {
    const active = await c.get("repo").activeMonitorCount(orgId);
    if (active + o.add > plan.maxActiveMonitors) {
      return c.json({ error: `The ${plan.name} plan allows ${plan.maxActiveMonitors} active monitors`, code: "monitor_limit", limit: plan.maxActiveMonitors, active, plan: plan.id, upgradeUrl: plan.upgradeUrl }, 402);
    }
  }
  return null;
}

/**
 * What is wrong with asking for these regions (HTTP 400 or 402), or null. Regions are explicit opt-in: `auto` alone is the
 * default and always fine. Anything else needs a probe configured on this deployment, a type a probe can run, and room in
 * the plan.
 */
async function regionProblem(c: Context<AppEnv>, type: string, regions: string[], hasCredential = false) {
  const wanted = [...new Set(regions)];
  if (wanted.every((r) => r === AUTO)) return null;
  if (hasCredential) {
    return c.json({ error: "Monitors using a workspace probe credential must run from region auto", code: "regions_not_supported" }, 400);
  }
  if (!(PROBE_TYPES as readonly string[]).includes(type)) {
    return c.json({ error: `Regions other than auto are available for ${PROBE_TYPES.join(" and ")} monitors only`, code: "regions_not_supported" }, 400);
  }
  const repo = c.get("repo");
  const checks = await Promise.all(wanted.map(async (r) => ({ r, ok: await isRegionAvailable(r, repo) })));
  const unknown = checks.filter((entry) => !entry.ok).map((entry) => entry.r);
  if (unknown.length) return c.json({ error: `Unknown region: ${unknown.join(", ")}`, code: "unknown_region", regions: unknown }, 400);
  const plan = await c.get("entitlements").plan(c.get("orgId"));
  if (plan?.maxRegions != null && wanted.length > plan.maxRegions) {
    return c.json({ error: `The ${plan.name} plan checks from at most ${plan.maxRegions} region${plan.maxRegions === 1 ? "" : "s"} per monitor`, code: "regions_not_allowed", limit: plan.maxRegions, plan: plan.id, upgradeUrl: plan.upgradeUrl }, 402);
  }
  return null;
}

async function credentialProblem(c: Context<AppEnv>, projectId: string | null, type: string, credId: string | null | undefined) {
  if (!credId) return null;
  if (!["http", "http_chain", "grpc"].includes(type)) {
    return c.json({ error: "probeCredentialId is supported for http, http_chain, and grpc monitors only", code: "credential_not_supported" }, 400);
  }
  const repo = c.get("repo");
  const cred = repo.getProbeCredential ? await repo.getProbeCredential(c.get("orgId"), credId, c.get("projectScope")) : null;
  if (!cred || (cred.projectId && cred.projectId !== projectId)) {
    return c.json({ error: "Probe credential not found in this project", code: "credential_not_found" }, 400);
  }
  if (cred.kind === "mtls_client_cert" && isWorkers()) {
    return c.json({ error: "mTLS client certificates require the Node runtime", code: "credential_not_supported" }, 400);
  }
  return null;
}

/** How far up a chain of dependencies is followed; a longer one is refused as well. */
const MAX_DEPENDENCY_DEPTH = 10;

function resolvedParentIds(v: { dependsOnMonitorId?: string | null; parentMonitorIds?: string[] }): string[] {
  if (v.parentMonitorIds && v.parentMonitorIds.length > 0) return [...new Set(v.parentMonitorIds)];
  return v.dependsOnMonitorId ? [v.dependsOnMonitorId] : [];
}

/**
 * HTTP 400 when `parentIds` cannot be the parents of monitor `selfId` (null when creating): each must be another monitor
 * of the same project, and walking ancestors up to depth MAX_DEPENDENCY_DEPTH must neither form a cycle nor exceed depth.
 */
async function dependencyProblem(c: Context<AppEnv>, projectId: string | null, selfId: string | null, parentIds: string[]) {
  if (!parentIds.length) return null;
  const refuse = (error: string, code: string) => c.json({ error, code }, 400);
  if (parentIds.length > 10) return refuse("A monitor may depend on at most 10 parent monitors", "dependency_limit");
  if (selfId && parentIds.includes(selfId)) return refuse("A monitor cannot depend on itself", "dependency_self");
  const repo = c.get("repo");
  const firstBatch = await repo.monitorsByIds(parentIds);
  if (firstBatch.length !== parentIds.length || firstBatch.some((p) => p.organizationId !== c.get("orgId") || p.projectId !== projectId)) {
    return refuse("The monitor it depends on must be another monitor of the same project", "dependency_not_found");
  }
  // Check cycles across multi-parent DAG ancestors.
  if (repo.monitorDependencySubgraph) {
    for (const pid of parentIds) {
      const graph = await repo.monitorDependencySubgraph(c.get("orgId"), pid, MAX_DEPENDENCY_DEPTH + 1);
      if (selfId && graph.nodes.some((n) => n.id === selfId)) {
        return refuse("That would make the monitors depend on each other", "dependency_cycle");
      }
      // Check max path depth from pid upwards.
      const parentsByChild = new Map<string, string[]>();
      for (const e of graph.edges) {
        const arr = parentsByChild.get(e.childMonitorId) ?? [];
        arr.push(e.parentMonitorId);
        parentsByChild.set(e.childMonitorId, arr);
      }
      const stack: { id: string; depth: number; trail: Set<string> }[] = [{ id: pid, depth: 1, trail: new Set([pid]) }];
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur.depth >= MAX_DEPENDENCY_DEPTH) {
          if ((parentsByChild.get(cur.id) ?? []).length > 0) {
            return refuse("Dependencies are nested too deeply", "dependency_cycle");
          }
          continue;
        }
        for (const up of parentsByChild.get(cur.id) ?? []) {
          if (cur.trail.has(up) || (selfId && up === selfId)) {
            return refuse("That would make the monitors depend on each other", "dependency_cycle");
          }
          const nextTrail = new Set(cur.trail);
          nextTrail.add(up);
          stack.push({ id: up, depth: cur.depth + 1, trail: nextTrail });
        }
      }
    }
    return null;
  }
  let at = firstBatch[0];
  for (let depth = 0; depth < MAX_DEPENDENCY_DEPTH; depth++) {
    if (at.dependsOnMonitorId === null) return null;
    if (at.dependsOnMonitorId === selfId) return refuse("That would make the monitors depend on each other", "dependency_cycle");
    const next = (await repo.monitorsByIds([at.dependsOnMonitorId]))[0];
    if (!next) return null;
    at = next;
  }
  return refuse("Dependencies are nested too deeply", "dependency_cycle");
}

/** HTTP 400 unless the policy belongs to the workspace and is workspace-wide or the monitor's project's own, or null. */
async function policyProblem(c: Context<AppEnv>, projectId: string | null, policyId: string | null | undefined) {
  if (!policyId) return null;
  const policy = await c.get("repo").getEscalationPolicy(c.get("orgId"), policyId, null);
  if (!policy || (policy.projectId && policy.projectId !== projectId)) return c.json({ error: "The escalation policy must be a workspace-wide one or one of this project's", code: "policy_not_found" }, 400);
  return null;
}

/** HTTP 400 for a target that points at a private address (unless the deployment allows those), or null. */
async function refuseTarget(c: Context<AppEnv>, type: string, target: string) {
  // browser checks follow their own policy (BROWSER_CHECK_ALLOW_PRIVATE_TARGETS, loopback and own addresses never)
  const error = type === "browser" ? await browserUrlProblem(target) : await targetProblem(type, target);
  return error ? c.json({ error, code: "target_not_allowed" }, 400) : null;
}

/** Request headers and bodies (often tokens) are shown to owners and admins only; browser secrets to nobody. */
/** Scheduler bookkeeping of run coalescing (beginRuns): never part of the API (it would add ~150 bytes per monitor to every list). */
// and of browser checks: the deferral streak, digest bookkeeping and the secrets version (uncheckedSince is shown)
const SCHEDULER_ONLY = new Set(["checkedThroughGeneration", "checkedStartedAt", "runStartedThroughGeneration", "runStartedAt", "deferredSince", "lastDeferredRunAt", "uncheckedNotifiedAt", "browserSecretsVersion"]);
// One output object per monitor, built in a single pass. GET /api/monitors returns every monitor of the project (5.6 MB
// of JSON for 4,000 monitors), so each intermediate copy is multiplied by the rows and by concurrent requests: the
// previous spread + Object.entries/fromEntries (+ a second spread for members) made two to three full copies of every
// row and two-element arrays for each of its ~60 fields, all garbage by the time the response was sent. Same keys,
// order and masking as before.
const shown = async <T extends { headers?: Record<string, string> | null; requestBody?: string | null; browserSecrets?: Record<string, string> | null; httpChain?: unknown }>(c: Context<AppEnv>, rows: T[]): Promise<T[]> => {
  const manager = await isManager(c);
  return rows.map((m) => {
    const out: Record<string, unknown> = {};
    for (const k in m) {
      if (!Object.hasOwn(m, k) || SCHEDULER_ONLY.has(k)) continue;
      const v = (m as Record<string, unknown>)[k];
      if (k === "browserSecrets") out[k] = v === undefined ? v : maskedSecrets(v as Record<string, string> | null);
      else if (!manager && k === "headers" && v) out[k] = maskHeaders(v as Record<string, string>);
      else if (!manager && k === "requestBody" && v) out[k] = MASK;
      else if (!manager && k === "httpChain" && v && typeof v === "object" && Array.isArray((v as { steps?: unknown }).steps)) {
        const cfg = v as { steps: Record<string, unknown>[]; [key: string]: unknown };
        out[k] = {
          ...cfg,
          steps: cfg.steps.map((s) => ({
            ...s,
            ...(s.headers && typeof s.headers === "object" ? { headers: maskHeaders(s.headers as Record<string, string>) } : {}),
            ...(typeof s.body === "string" && s.body.length > 0 ? { body: MASK } : {}),
          })),
        };
      } else out[k] = v;
    }
    return out as T;
  });
};

/** Source fields that look like credentials: a record carrying one is refused rather than imported without its authentication. */
const CREDENTIAL_KEY = /auth|user|pass|secret|token|cred|bearer|oauth/i;

/** Preview and execution share normalization and validation; only execution writes monitor rows. */
async function importMonitors(c: Context<AppEnv>, preview: boolean) {
  // the project asked for by header or by the dashboard's cookie; a stale or unknown id would otherwise fall back silently to another project
  const explicitProject = c.req.header("x-project-id") ?? cookieValue(c.req.header("cookie"), "montral_project");
  if (explicitProject && explicitProject !== ALL_PROJECTS && explicitProject !== c.get("projectId")) return c.json({ error: "The selected import project is unavailable", code: "import_project_unavailable" }, 403);
  const raw: unknown = await limitedJsonBody(c.req.raw, 4 * 1024 * 1024);
  const envelope = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (!preview && envelope.destination !== undefined) {
    const expected = envelope.destination as { organizationId?: unknown; projectId?: unknown } | null;
    if (expected?.organizationId !== c.get("orgId") || expected?.projectId !== c.get("projectId")) return c.json({ error: "The import destination changed; preview again", code: "import_destination_changed" }, 409);
  }
  const list = Array.isArray(raw) ? raw : envelope.monitors;
  if (!Array.isArray(list) || list.length < 1 || list.length > IMPORT_MAX) return c.json({ error: `Import between 1 and ${IMPORT_MAX} monitors` }, 400);
  const defaultSource = sourceSchema.safeParse(envelope.source ?? "json");
  if (!defaultSource.success) return c.json({ error: "Invalid source namespace" }, 400);
  type Row = { index: number; name: string | null; source?: string; sourceId?: string; status: string; monitorId?: string | null; error?: string; warnings: string[]; type?: string; intervalSec?: number; regions?: string[] };
  const report: Row[] = [];
  const candidates: { row: Row; value: z.infer<typeof body>; source: string; sourceId: string }[] = [];
  const plan = await c.get("entitlements").plan(c.get("orgId"));
  const aliases = new Set(["source", "sourceId", "id", "friendly_name", "friendlyName", "url", "hostname", "host", "port", "interval", "keyword_value", "expectedKeyword"]);
  const lookups = new Map<string, Promise<string | null>>();
  for (const [index, item] of list.entries()) {
    const r = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
    const row: Row = { index, name: typeof r.name === "string" ? r.name : null, status: "skipped", warnings: [] };
    report.push(row);
    const parsed = body.safeParse(normaliseImport(item));
    if (!parsed.success) { row.error = parsed.error.issues.map((i) => `${i.path.join(".") || "item"}: ${i.message}`).join("; "); continue; }
    const v = parsed.data;
    row.name = v.name;
    const invalid = v.type === "browser" ? "Browser monitors cannot be imported; create them with POST /api/monitors" : creationProblem(v);
    if (invalid) { row.error = invalid; continue; }
    const source = sourceSchema.safeParse(r.source ?? defaultSource.data);
    if (!source.success) { row.error = "Invalid source namespace"; continue; }
    const unknown = Object.keys(r).filter((k) => !FIELD_KEYS.includes(k) && !aliases.has(k));
    if (unknown.length) row.warnings.push(`Unsupported fields: ${unknown.sort().join(", ")}`);
    // Never turn a secret placeholder or unsupported authentication into an unauthenticated monitor.
    if (r.headers && typeof r.headers === "object" && Object.values(r.headers).some((v) => v === MASK)) { row.error = "Masked headers cannot be restored; supply original credentials"; continue; }
    if (Object.keys(r).some((k) => !FIELD_KEYS.includes(k) && !aliases.has(k) && (k === "body" || CREDENTIAL_KEY.test(k)) && r[k] != null && r[k] !== "")) { row.error = "Unsupported authentication or request body; map it explicitly before importing"; continue; }
    if (Array.isArray(r.channelIds) && r.channelIds.length) row.warnings.push("Source channel references are not imported; destination auto-enabled channels apply");
    if (r.dependsOnMonitorId || (Array.isArray(r.parentMonitorIds) && r.parentMonitorIds.length)) row.warnings.push("Source monitor dependencies are not imported");
    if (r.probeCredentialId != null) row.warnings.push("Source probe credentials are not imported; attach a workspace credential explicitly");
    if (v.type === "http_chain" && v.httpChain) {
      const chainErr = await httpChainProblem(v.httpChain);
      if (chainErr) { row.error = chainErr; continue; }
      v.target = v.httpChain.steps[0].url;
    }
    if (v.type !== "heartbeat" && !v.target.trim()) { row.error = "target: required"; continue; }
    // a file often repeats a host; resolve each distinct target once (a read-only grant may run previews)
    const lookupKey = `${v.type}\0${v.target}`;
    if (!lookups.has(lookupKey)) lookups.set(lookupKey, targetProblem(v.type, v.target));
    const problem = await lookups.get(lookupKey)!;
    if (problem) { row.error = `target: ${problem}`; continue; }
    let sourceId: string;
    const identity = r.sourceId ?? r.id;
    if (identity !== undefined) {
      if ((typeof identity !== "string" && typeof identity !== "number") || !String(identity).trim() || String(identity).trim().length > 200 || /[\u0000-\u001f]/.test(String(identity))) { row.error = "sourceId must be a nonempty string of at most 200 characters"; continue; }
      sourceId = String(identity).trim();
    } else {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([v.type, v.name, v.target])));
      sourceId = "sha256:" + [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
      row.warnings.push("No sourceId supplied; identity is derived from type, name and target. Changing them creates a new monitor");
    }
    const room = plan?.maxRegions ?? Infinity;
    const requestedRegions = [...new Set(v.regions)];
    let usable: string[] = [];
    if ((PROBE_TYPES as readonly string[]).includes(v.type)) {
      const checks = await Promise.all(requestedRegions.map(async (r) => ({ r, ok: await isRegionAvailable(r, c.get("repo")) })));
      usable = checks.filter((entry) => entry.ok).map((entry) => entry.r).slice(0, room);
    }
    const regions = usable.length ? usable : [AUTO];
    if (JSON.stringify(v.regions) !== JSON.stringify(regions)) row.warnings.push("Regions adjusted to this deployment and plan");
    v.regions = regions;
    if (EXPIRY_TYPES.includes(v.type)) {
      const bounded = expiryInterval(v.intervalSec);
      if (bounded !== v.intervalSec) { v.intervalSec = bounded; row.warnings.push(`Interval adjusted to the 1 hour to 1 day range for ${v.type} checks`); }
    }
    if (v.type !== "heartbeat" && v.intervalSec < (plan?.minIntervalSec ?? 0)) { v.intervalSec = plan!.minIntervalSec; row.warnings.push("Interval raised to the plan minimum"); }
    Object.assign(row, { source: source.data, sourceId, type: v.type, intervalSec: v.intervalSec, regions: v.regions });
    candidates.push({ row, value: v, source: source.data, sourceId });
  }
  const repo = c.get("repo");
  const auto = candidates.length ? await repo.autoEnabledChannelIds(c.get("orgId"), c.get("projectId")) : [];
  let batch: Awaited<ReturnType<typeof repo.importMonitors>>;
  try {
    batch = await repo.importMonitors(c.get("orgId"), c.get("projectId"), candidates.map(({ value, source, sourceId }) => ({ source, sourceId, input: newMonitor({ ...value, channelIds: auto }) })), { preview, maxActive: plan?.maxActiveMonitors ?? null });
  } catch (error) {
    if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
    throw error;
  }
  batch.rows.forEach((r, i) => {
    const { existing, ...rest } = r;
    Object.assign(candidates[i].row, rest);
    if (r.status !== "duplicate" || !existing) return;
    const row = candidates[i].row as Row & { existing?: unknown };
    row.existing = existing;
    const v = candidates[i].value;
    if (existing.name !== v.name || existing.target !== v.target) row.warnings.push(`Skipped: this source ID already belongs to "${existing.name}" (${existing.target || "no target"}), which differs from this record; use a different source or sourceId if both are wanted`);
  });
  const created = report.filter((r) => r.status === "created").length;
  const duplicates = report.filter((r) => r.status === "duplicate").length;
  const ready = report.filter((r) => r.status === "ready").length;
  const skipped = report.filter((r) => r.status === "skipped").map(({ index, name, error }) => ({ index, name, error }));
  const project = (await repo.listProjects(c.get("orgId"), c.get("projectScope"))).find((p) => p.id === c.get("projectId"));
  const result = { destination: { organizationId: c.get("orgId"), projectId: c.get("projectId"), projectName: project?.name ?? null }, preview, created, duplicates, ready, skipped, report, canImport: !batch.limit && candidates.length > 0, autoChannelCount: auto.length, capacity: batch.limit };
  // same fields as the single-create 402 (error text, numeric limit, active, plan); the batch detail is under `capacity`
  if (batch.limit && !preview) return c.json({ ...result, error: `The ${plan?.name} plan allows ${batch.limit.max} active monitors`, code: "monitor_limit", limit: batch.limit.max, active: batch.limit.active, plan: plan?.id, upgradeUrl: plan?.upgradeUrl }, 402);
  if (!preview && created) await audit(c, "monitor.import", { type: "monitor", id: null }, auditChanges({}, { count: created }));
  return c.json(result, preview || (!created && duplicates) ? 200 : created ? 201 : 400);
}

const PAGE_STATUSES: ReadonlySet<MonitorStatus> = new Set(["up", "down", "degraded", "pending", "paused"]);

export const monitors = new Hono<AppEnv>()
  .get("/", async (c) => {
    const limitRaw = c.req.query("limit");
    const cursorRaw = c.req.query("cursor");
    const qRaw = c.req.query("q");
    const statusRaw = c.req.query("status");
    const tagRaw = c.req.query("tag");
    const sparkRaw = c.req.query("includeSpark");
    const paginated = limitRaw !== undefined || cursorRaw !== undefined || qRaw !== undefined || statusRaw !== undefined || tagRaw !== undefined || sparkRaw !== undefined;
    const repo = c.get("repo");
    const projects = await listedProjects(c);
    if (!paginated || !repo.listMonitorsPage) {
      return c.json(await shown(c, await repo.listMonitors(c.get("orgId"), projects)));
    }
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return c.json({ error: "limit must be between 1 and 500" }, 400);
    if (cursorRaw !== undefined && cursorRaw !== "" && !decodeMonitorPageCursor(cursorRaw)) return c.json({ error: "Invalid cursor" }, 400);
    if (qRaw !== undefined && (qRaw.length > 100 || qRaw.includes("\u0000"))) return c.json({ error: "q must be a valid string of at most 100 characters" }, 400);
    if (statusRaw !== undefined && statusRaw !== "" && !PAGE_STATUSES.has(statusRaw as MonitorStatus)) return c.json({ error: "Invalid status filter" }, 400);
    if (tagRaw !== undefined && (tagRaw.length > 64 || tagRaw.includes("\u0000"))) return c.json({ error: "tag must be a valid string of at most 64 characters" }, 400);
    if (sparkRaw !== undefined && sparkRaw !== "true" && sparkRaw !== "false") return c.json({ error: "includeSpark must be true or false" }, 400);
    const page = await repo.listMonitorsPage(c.get("orgId"), projects, {
      limit,
      cursor: cursorRaw || null,
      q: qRaw || null,
      status: statusRaw ? (statusRaw as MonitorStatus) : null,
      tag: tagRaw || null,
      includeSpark: sparkRaw !== "false",
    });
    return c.json({
      items: await shown(c, page.items),
      nextCursor: page.nextCursor,
      total: page.total,
    });
  })
  .post("/", zValidator("json", body), async (c) => {
    const repo = c.get("repo");
    const v = c.req.valid("json");
    const invalid = creationProblem(v);
    if (invalid) return c.json({ error: invalid }, 400);
    if (hasScript(v.browser) && !(await isManager(c))) return scriptForbidden(c);
    if (v.probeCredentialId && !(await isManager(c))) {
      return c.json({ error: "Only workspace owners and admins can attach probe credentials", code: "probe_credential_requires_manager" }, 403);
    }
    if (EXPIRY_TYPES.includes(v.type)) v.intervalSec = expiryInterval(v.intervalSec);
    // the id is chosen here so the secrets can be encrypted bound to this monitor (see browser-secrets.ts)
    const id = crypto.randomUUID();
    if (v.type === "browser") v.intervalSec = Math.max(v.intervalSec, BROWSER_MIN_INTERVAL_SEC);
    if (v.type === "browser" && v.browser) {
      const unsupported = await browserCreationProblem();
      if (unsupported) return c.json(unsupported, 400);
      // the monitor's target is where the journey starts
      v.target = (v.browser.steps[0] as { url: string }).url;
      const missing = missingSecretProblem(v.browser, Object.keys(v.browserSecrets));
      if (missing) return c.json({ error: missing, code: "browser_secret_missing" }, 400);
      const badStep = await journeyTargetProblem(v.browser);
      if (badStep) return c.json({ error: badStep, code: "target_not_allowed" }, 400);
      v.browserSecrets = await applySecretUpdate(c.env.BETTER_AUTH_SECRET, c.get("orgId"), id, v.browserSecrets as Record<string, string>, {});
    }
    if (v.type === "http_chain" && v.httpChain) {
      const chainErr = await httpChainProblem(v.httpChain);
      if (chainErr) return c.json({ error: chainErr }, 400);
      v.target = v.httpChain.steps[0].url;
    }
    const badCred = await credentialProblem(c, c.get("projectId"), v.type, v.probeCredentialId);
    if (badCred) return badCred;
    const blocked = await refuseTarget(c, v.type, v.target);
    if (blocked) return blocked;
    const badRegion = await regionProblem(c, v.type, v.regions, Boolean(v.probeCredentialId));
    if (badRegion) return badRegion;
    const parents = resolvedParentIds(v);
    v.parentMonitorIds = parents;
    v.dependsOnMonitorId = parents[0] ?? null;
    const badParent = await dependencyProblem(c, c.get("projectId"), null, parents);
    if (badParent) return badParent;
    const badPolicy = await policyProblem(c, c.get("projectId"), v.escalationPolicyId);
    if (badPolicy) return badPolicy;
    const badChannels = await channelProblem(c, c.get("projectId"), v.channelIds);
    if (badChannels) return badChannels;
    const refused = await overPlan(c, { add: 1, intervalSec: v.type === "heartbeat" ? undefined : v.intervalSec });
    if (refused) return refused;
    const channelIds = await withAutoChannels(repo, c.get("orgId"), c.get("projectId"), v.channelIds);
    let created: Awaited<ReturnType<typeof repo.createMonitor>>;
    try {
      created = await repo.createMonitor(c.get("orgId"), c.get("projectId"), { ...newMonitor({ ...v, channelIds }), id });
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      const depCode = (error as { code?: string })?.code;
      if (depCode && depCode.startsWith("dependency_")) {
        return c.json({ error: (error as Error).message, code: depCode }, 400);
      }
      throw error;
    }
    await audit(c, "monitor.create", { type: "monitor", id: created.id, projectId: created.projectId }, auditChanges(v));
    return c.json((await shown(c, [created]))[0], 201);
  })
  // JSON backup of this project's monitors; feed it back to POST /import (here or in another workspace)
  // the browser runtime of this server (enabled, runner or in-process, last failure in fixed words); no secrets
  .get("/browser-runtime", (c) => {
    c.header("cache-control", "no-store");
    return c.json(browserRuntimeHealth());
  })
  .get("/export", async (c) => {
    const rows = await c.get("repo").exportMonitors(c.get("orgId"), c.get("projectId"));
    const monitors = (await shown(c, rows)).map((m) => Object.fromEntries(FIELD_KEYS.filter((k) => !NOT_EXPORTED.includes(k)).map((k) => [k, (m as unknown as Record<string, unknown>)[k]]).concat([["source", m.importSource ?? "montral"], ["sourceId", m.importSourceId ?? m.id]])));
    c.header("content-disposition", 'attachment; filename="montral-monitors.json"');
    return c.json({ version: 1, exportedAt: new Date().toISOString(), monitors });
  })
  .post("/import/preview", (c) => importMonitors(c, true))
  .post("/import", (c) => importMonitors(c, false))
  .get("/:id/time-coverage", uuidParams, async (c) => {
    const days = c.req.query("days") ?? "7";
    if (days !== "7" && days !== "30") return c.json({ error: "days must be 7 or 30" }, 400);
    const report = await c.get("repo").timeCoverage(c.get("orgId"), c.req.param("id"), c.get("projectScope"), days === "7" ? 7 : 30);
    if (!report) return c.json({ error: "Not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(report);
  })
  .get("/:id/slo", uuidParams, async (c) => {
    const repo = c.get("repo");
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    const rawDays = c.req.query("windowDays");
    let windowDays: number | undefined;
    if (rawDays !== undefined) {
      if (rawDays !== "7" && rawDays !== "30" && rawDays !== "90") {
        return c.json({ error: "windowDays must be 7, 30, or 90" }, 400);
      }
      windowDays = Number(rawDays);
    }
    const format = (c.req.query("format") ?? "json").toLowerCase();
    if (format !== "json" && format !== "csv") return c.json({ error: "format must be json or csv" }, 400);
    const report = await repo.monitorSloReport?.(m.id, windowDays);
    if (!report) return c.json({ error: "SLO reporting is unavailable" }, 501);
    c.header("cache-control", "no-store");
    if (format === "csv") {
      c.header("content-type", "text/csv; charset=utf-8");
      c.header("content-disposition", 'attachment; filename="monitor-slo.csv"');
      const header = csvRow([
        "monitor_id", "monitor_name", "target_pct", "window_days", "total_checks", "successful_checks",
        "failed_checks", "achieved_pct", "error_budget_allowed_failures", "error_budget_used_pct",
        "error_budget_remaining_pct", "burn_rate_1h", "burn_rate_6h", "status", "generated_at",
      ]);
      const dataRow = csvRow([
        report.monitorId, report.monitorName, report.targetPct, report.windowDays, report.totalChecks,
        report.successfulChecks, report.failedChecks, report.achievedPct, report.errorBudgetAllowedFailures,
        report.errorBudgetUsedPct, report.errorBudgetRemainingPct, report.burnRate1h, report.burnRate6h,
        report.status, report.generatedAt,
      ]);
      return c.body(header + dataRow);
    }
    return c.json(report);
  })
  .get("/:id", uuidParams, async (c) => {
    const repo = c.get("repo");
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    return c.json({ ...(await shown(c, [m]))[0], ...(await repo.monitorDetail(m.id)) });
  })
  .patch("/:id", uuidParams, zValidator("json", patchBody), async (c) => {
    const repo = c.get("repo");
    const v = c.req.valid("json");
    if (Object.keys(v).length === 0) return c.json({ error: "No changes" }, 400);
    if (v.channelIds !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const badChannels = await channelProblem(c, current.projectId, v.channelIds);
      if (badChannels) return badChannels;
    }
    // browser journeys and their write-only secrets; the target follows the first goto step
    if (v.browser !== undefined || v.browserSecrets !== undefined || v.target !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (current.type !== "browser") {
        const problem = browserFieldProblem(current.type, { browser: v.browser, browserSecrets: v.browserSecrets ?? {} });
        if (problem) return c.json({ error: problem }, 400);
      } else {
        if (v.target !== undefined && v.browser === undefined && v.target !== current.target) return c.json({ error: "The target of a browser monitor is the URL of its first goto step: change the journey instead" }, 400);
        if (v.browser === null) return c.json({ error: "A browser monitor needs a journey (browser.steps)" }, 400);
        const config = (v.browser ?? current.browser) as BrowserConfig;
        const stored = current.browserSecrets ?? {};
        const keepsStored = Object.keys(stored).length > 0 && (v.browserSecrets === undefined || Object.entries(v.browserSecrets).some(([k, x]) => x === MASK && stored[k] !== undefined));
        const changesJourney = v.browser !== undefined && !sameJson(v.browser, current.browser);
        // a script step acts with the target's origin (same-origin requests, past its CSP): owners and admins only
        if (changesJourney && hasScript(v.browser) && !(await isManager(c))) return scriptForbidden(c);
        // a stored secret goes wherever the journey types it: only managers may point the journey elsewhere around it
        if (keepsStored && changesJourney && !(await isManager(c))) {
          return c.json({ error: "Only workspace owners and admins can change a browser journey while keeping its stored secrets", code: "protected_browser_secrets" }, 403);
        }
        const nextSecrets = v.browserSecrets !== undefined ? await applySecretUpdate(c.env.BETTER_AUTH_SECRET, current.organizationId, current.id, v.browserSecrets, stored) : stored;
        const missing = missingSecretProblem(config, Object.keys(nextSecrets));
        if (missing) return c.json({ error: missing, code: "browser_secret_missing" }, 400);
        if (v.browser) {
          const badStep = await journeyTargetProblem(v.browser);
          if (badStep) return c.json({ error: badStep, code: "target_not_allowed" }, 400);
          v.target = (v.browser.steps[0] as { url: string }).url;
        }
        if (v.browserSecrets !== undefined) (v as { browserSecrets?: Record<string, string | null> }).browserSecrets = nextSecrets;
      }
    }
    if (v.dnsRecordType !== undefined || v.dnsExpectedValue !== undefined || v.dnsMatchMode !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (current.type !== "dns") Object.assign(v, DNS_DEFAULTS);
    }
    // judged on the stored assertion with the named fields changed, like keyword: a lone jsonMatch must still make sense
    if (v.jsonPath !== undefined || v.jsonExpected !== undefined || v.jsonMatch !== undefined || v.method !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const invalid = jsonAssertionProblem({ ...current, ...v, type: current.type });
      if (invalid) return c.json({ error: invalid }, 400);
    }
    if (v.expectedHeaderName !== undefined || v.expectedHeaderValue !== undefined || v.maxRedirects !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const invalid = httpAssertionProblem({ ...current, ...v, type: current.type });
      if (invalid) return c.json({ error: invalid }, 400);
    }
    if (v.assertions !== undefined || v.method !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const nextAssertions = v.assertions !== undefined ? v.assertions : current.assertions;
      if (current.type !== "http" && nextAssertions && nextAssertions.length > 0) {
        return c.json({ error: "Monitor assertions are supported for HTTP monitors only" }, 400);
      }
      const badAssert = current.type === "http" ? assertionsProblem(nextAssertions, v.method ?? current.method) : null;
      if (badAssert) return c.json({ error: badAssert }, 400);
    }
    if (v.grpcService !== undefined || v.grpcTls !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (current.type !== "grpc" && v.grpcService) {
        return c.json({ error: "grpcService is supported for grpc monitors only" }, 400);
      }
    }
    if (v.sloBurnAlertsEnabled !== undefined || v.sloFastBurnThreshold !== undefined || v.sloSlowBurnThreshold !== undefined || v.sloTargetPct !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const nextTarget = v.sloTargetPct !== undefined ? v.sloTargetPct : current.sloTargetPct;
      const nextBurn = v.sloBurnAlertsEnabled !== undefined ? v.sloBurnAlertsEnabled : current.sloBurnAlertsEnabled;
      const nextFast = v.sloFastBurnThreshold !== undefined ? v.sloFastBurnThreshold : current.sloFastBurnThreshold;
      const nextSlow = v.sloSlowBurnThreshold !== undefined ? v.sloSlowBurnThreshold : current.sloSlowBurnThreshold;
      if ((nextBurn || nextFast != null || nextSlow != null) && nextTarget == null) {
        return c.json({ error: "sloTargetPct is required when SLO burn-rate alerts are enabled" }, 400);
      }
    }
    // Retaining stored headers/body or attached probeCredentialId locks target/chain/headers edits to managers.
    if (v.headers !== undefined || v.target !== undefined || v.method !== undefined || v.wsMessage !== undefined || v.requestBody !== undefined || v.httpChain !== undefined || v.probeCredentialId !== undefined || v.grpcService !== undefined || v.grpcTls !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (v.httpChain !== undefined) {
        if (current.type !== "http_chain" && v.httpChain !== null) return c.json({ error: "httpChain is supported for http_chain monitors only" }, 400);
        if (current.type === "http_chain" && v.httpChain === null) return c.json({ error: "httpChain is required for http_chain monitors" }, 400);
        if (v.httpChain && current.httpChain) {
          const prevSteps = current.httpChain.steps ?? [];
          v.httpChain.steps = v.httpChain.steps.map((s, idx) => {
            const prev = prevSteps[idx];
            if (!prev) return s;
            return {
              ...s,
              ...(s.headers ? { headers: restoreHeaders(s.headers, prev.headers ?? {}) } : {}),
              ...(s.body === MASK ? { body: prev.body ?? null } : {}),
            };
          });
        }
        if (v.httpChain) {
          if (v.httpChain.steps.some((s) => s.body === MASK || Object.values(s.headers ?? {}).some((h) => h === MASK))) {
            return c.json({ error: "Masked values must reference an existing step secret" }, 400);
          }
          const chainErr = await httpChainProblem(v.httpChain);
          if (chainErr) return c.json({ error: chainErr }, 400);
          v.target = v.httpChain.steps[0].url;
        }
      }
      if (v.probeCredentialId !== undefined && v.probeCredentialId !== (current.probeCredentialId ?? null)) {
        if (!(await isManager(c))) {
          return c.json({ error: "Only workspace owners and admins can attach or change probe credentials", code: "probe_credential_requires_manager" }, 403);
        }
        const badCred = await credentialProblem(c, current.projectId, current.type, v.probeCredentialId);
        if (badCred) return badCred;
      }
      const effectiveCredId = v.probeCredentialId !== undefined ? v.probeCredentialId : (current.probeCredentialId ?? null);
      if (effectiveCredId && !(effectiveRegions(v.regions ? { type: current.type, regions: v.regions } : current).every((r) => r === AUTO))) {
        return c.json({ error: "Monitors using a workspace probe credential must run from region auto", code: "regions_not_supported" }, 400);
      }
      if (v.headers) v.headers = restoreHeaders(v.headers, current.headers);
      if (v.requestBody === MASK) v.requestBody = current.requestBody ?? null;
      const invalid = requestBodyProblem({ ...current, ...v });
      if (invalid) return c.json({ error: invalid }, 400);
      const nextHeaders = v.headers ?? current.headers;
      const chainRetainsStored = Boolean(
        current.httpChain?.steps.some((ps, idx) => {
          const ns = v.httpChain?.steps[idx];
          return Boolean(
            (ps.body && (!v.httpChain || ns?.body === ps.body)) ||
            Object.entries(ps.headers ?? {}).some(([k, val]) => !v.httpChain || ns?.headers?.[k] === val),
          );
        }),
      );
      const retainsStored = Object.entries(current.headers).some(([key, value]) => nextHeaders[key] === value)
        || Boolean(current.requestBody && (v.requestBody === undefined || v.requestBody === current.requestBody))
        || chainRetainsStored
        || Boolean(current.probeCredentialId);
      const changesRequest = (v.target !== undefined && v.target !== current.target)
        || (v.method !== undefined && v.method !== current.method)
        || (v.wsMessage !== undefined && v.wsMessage !== current.wsMessage)
        || (v.requestBody !== undefined && v.requestBody !== (current.requestBody ?? null))
        || (v.grpcService !== undefined && v.grpcService !== (current.grpcService ?? null))
        || (v.grpcTls !== undefined && v.grpcTls !== (current.grpcTls ?? true))
        || (v.httpChain !== undefined && !sameJson(v.httpChain, current.httpChain))
        || !sameJson(nextHeaders, current.headers);
      if (retainsStored && changesRequest && !(await isManager(c))) {
        return c.json({ error: "Only workspace owners and admins can change request settings while keeping stored credentials or headers", code: "protected_request_headers" }, 403);
      }
    }
    if (v.target !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const blocked = await refuseTarget(c, current.type, v.target);
      if (blocked) return blocked;
    }
    if (v.regions !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const effectiveCredId = v.probeCredentialId !== undefined ? v.probeCredentialId : (current.probeCredentialId ?? null);
      const badRegion = await regionProblem(c, current.type, v.regions, Boolean(effectiveCredId));
      if (badRegion) return badRegion;
    }
    if (v.dependsOnMonitorId !== undefined || v.parentMonitorIds !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const parents = v.parentMonitorIds !== undefined
        ? [...new Set(v.parentMonitorIds)]
        : v.dependsOnMonitorId ? [v.dependsOnMonitorId] : [];
      v.parentMonitorIds = parents;
      v.dependsOnMonitorId = parents[0] ?? null;
      const badParent = await dependencyProblem(c, current.projectId, current.id, parents);
      if (badParent) return badParent;
    }
    if (v.escalationPolicyId) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const badPolicy = await policyProblem(c, current.projectId, v.escalationPolicyId);
      if (badPolicy) return badPolicy;
    }
    if (v.intervalSec !== undefined || v.paused === false) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (current) {
        if (EXPIRY_TYPES.includes(current.type) && v.intervalSec !== undefined) v.intervalSec = expiryInterval(v.intervalSec);
        if (current.type === "browser" && v.intervalSec !== undefined) v.intervalSec = Math.max(v.intervalSec, BROWSER_MIN_INTERVAL_SEC);
        // only a faster interval is checked against the plan's floor; leaving an older, faster one in place is fine
        const faster = v.intervalSec !== undefined && v.intervalSec < current.intervalSec && current.type !== "heartbeat";
        const resuming = v.paused === false && current.status === "paused";
        const refused = await overPlan(c, { add: resuming ? 1 : 0, intervalSec: faster ? v.intervalSec : undefined });
        if (refused) return refused;
      }
    }
    const { browserSecrets: secretsPatch, ...plain } = v;
    let row: Awaited<ReturnType<typeof repo.updateMonitor>>;
    try {
      row = await repo.updateMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"), {
        ...plain,
        // replaced above by the encrypted map (masks kept, nulls dropped)
        ...(secretsPatch !== undefined ? { browserSecrets: secretsPatch as Record<string, string> } : {}),
        ...(v.paused !== undefined ? { status: v.paused ? "paused" : "pending", nextCheckAt: new Date() } : {}),
      }, { refreshHeartbeatDeadline: (v.intervalSec !== undefined || v.graceSec !== undefined) && v.paused === undefined });
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      const depCode = (error as { code?: string })?.code;
      if (depCode && depCode.startsWith("dependency_")) {
        return c.json({ error: (error as Error).message, code: depCode }, 400);
      }
      throw error;
    }
    if (!row) return c.json({ error: "Not found" }, 404);
    // new or removed secrets: screenshots of runs that typed the old ones go, whoever could see them before
    if (row.type === "browser" && secretsPatch !== undefined && repo.purgeSecretScreenshots) await repo.purgeSecretScreenshots(row.id);
    await audit(c, "monitor.update", { type: "monitor", id: row.id, projectId: row.projectId }, auditChanges(v));
    return c.json((await shown(c, [row]))[0]);
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const existing = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    try {
      await repo.deleteMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      throw error;
    }
    if (existing) await audit(c, "monitor.delete", { type: "monitor", id: existing.id, projectId: existing.projectId }, auditChanges({}, { name: existing.name, type: existing.type }));
    return c.body(null, 204);
  })
  // Browser monitors: the latest runs (step timings, failing step, fixed errors) and a run's screenshot, within the workspace
  .get("/:id/browser-runs", uuidParams, async (c) => {
    const repo = c.get("repo");
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    c.header("cache-control", "no-store");
    if (m.type !== "browser" || !repo.listBrowserRuns) return c.json({ runs: [] });
    const runs = await repo.listBrowserRuns(m.id, 50);
    // decided per run, by what that run typed: removing secrets later does not open its screenshot to members
    const manager = await isManager(c);
    return c.json({ runs: manager ? runs : runs.map((r) => (r.usedSecrets ? { ...r, hasScreenshot: false } : r)) });
  })
  .get("/:id/browser-runs/:runId/screenshot", uuidParams, async (c) => {
    const repo = c.get("repo");
    const runId = c.req.param("runId");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) return c.json({ error: "Not found" }, 404);
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m || m.type !== "browser" || !repo.browserRunScreenshot) return c.json({ error: "Not found" }, 404);
    const shot = await repo.browserRunScreenshot(m.id, runId);
    if (!shot) return c.json({ error: "Not found" }, 404);
    // a page may show what a secret-filled step typed (masking covers the fields only): such a run's screenshot is for
    // owners and admins only, judged by the run itself, whatever the monitor holds now
    if (shot.usedSecrets && !(await isManager(c))) return c.json({ error: "Screenshots of runs that used secrets are visible to owners and admins only", code: "screenshot_managers_only" }, 403);
    return new Response(Uint8Array.from(shot.png), { headers: { "content-type": "image/png", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "content-disposition": "inline; filename=\"browser-check.png\"" } });
  })
  // Runs the monitor's check now. With `region` it is one request from that region instead: the answer is returned and
  // nothing is recorded, so a spot check from elsewhere cannot flip the monitor's state.
  .post("/:id/check", uuidParams, async (c) => {
    const repo = c.get("repo");
    const asked = z.object({ region: z.string().regex(REGION_ID).optional() }).safeParse((await limitedJsonBody(c.req.raw, 1024)) ?? {});
    if (!asked.success) return c.json({ error: "region must be a region id", code: "unknown_region" }, 400);
    const region = asked.data.region;
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    if (m.type === "heartbeat") return c.json({ error: "Heartbeat monitors have no check to run", code: "regions_not_supported" }, 400);
    if (region !== undefined) {
      // a browser spot check would return the run itself (steps, screenshot) outside the workspace's run history and its
      // per-run screenshot authorization: browser monitors are checked through the recorded path only
      if (m.type === "browser") return c.json({ error: "Browser monitors have no spot check; run the check without a region and read its runs", code: "regions_not_supported" }, 400);
      if (m.probeCredentialId && region !== AUTO) {
        return c.json({ error: "Monitors using a workspace probe credential must run from region auto", code: "regions_not_supported" }, 400);
      }
      if (!(PROBE_TYPES as readonly string[]).includes(m.type) && region !== AUTO) {
        return c.json({ error: `Regions other than auto are available for ${PROBE_TYPES.join(" and ")} monitors only`, code: "regions_not_supported" }, 400);
      }
      if (!(await isRegionAvailable(region, repo))) return c.json({ error: `Unknown region: ${region}`, code: "unknown_region", regions: [region] }, 400);
      if (region !== AUTO && (await deactivatedRegions(repo)).has(region)) return c.json({ error: DEACTIVATED, code: "probe_unreachable", region }, 502);
      // refused before any credit is taken: a drained region is never asked
      if (region !== AUTO && (await drainedRegions(repo)).has(region)) return c.json({ error: DRAINED, code: "probe_unreachable", region }, 502);
    } else {
      // a monitor saved under a larger plan runs from the regions its current plan allows (and is charged for those)
      const [planned] = await withinPlanRegions([m], m.organizationId, c.get("entitlements"));
      if (!planned) {
        c.header("retry-after", "30");
        return c.json({ error: "Usage metering is unavailable; the check did not run. Try again shortly.", code: "metering_unavailable" }, 503);
      }
      m.regions = planned.regions;
      if ((PROBE_TYPES as readonly string[]).includes(m.type)) {
        const deactivated = await deactivatedRegions(repo);
        const active = effectiveRegions(m).filter((r) => r === AUTO || !deactivated.has(r));
        m.regions = active.length ? active : [AUTO];
      }
    }
    // bounded per process (sockets, ping processes) and per workspace (shared by every server): see manual-check-gate.ts.
    // The process slot comes first, so a request refused as busy does not use up the workspace's allowance.
    const release = manualChecks.tryEnter();
    if (!release) {
      c.header("retry-after", "5");
      return c.json({ error: "This server is busy running other checks, try again shortly", code: "manual_check_busy" }, 429);
    }
    try {
      const cost = region !== undefined ? 1 : creditCost(m);
      // a manual check is a request like any other: it takes a credit
      const spentAt = new Date();
      const regionSettlementKey = crypto.randomUUID();
      const entitlements = c.get("entitlements");
      const persistentRegionReservation = entitlements.failClosed && m.type !== "browser";
      const chargeTx = await runUnsuspendedTransaction(c, m.organizationId, async (tx) => {
        if (!(await tx.repo.withinLimit(`mcheck:${m.organizationId}`, MANUAL_CHECKS_PER_WINDOW, MANUAL_CHECK_WINDOW_SEC))) {
          return { kind: "rate_limited" as const };
        }
        if (persistentRegionReservation) {
          if (!entitlements.reserveRegionUsage || !entitlements.settleRegionUsage) {
            return { kind: "metering_unavailable" as const };
          }
          try {
            const reservation = await entitlements.reserveRegionUsage(m.organizationId, [{
              operationKey: `manual:${regionSettlementKey}`,
              monitorId: m.id,
              regions: region !== undefined ? [region] : effectiveRegions(m),
            }], spentAt);
            if (reservation.length !== 1 || !reservation[0].granted) {
              return { kind: "credits_exhausted" as const, resetsAt: await allowanceResetsAt(entitlements, m.organizationId, "credits", spentAt) };
            }
          } catch {
            return { kind: "metering_unavailable" as const };
          }
        } else if (!(await spendAllOrNothing(m.organizationId, cost, entitlements, spentAt))) {
          return { kind: "credits_exhausted" as const, resetsAt: await allowanceResetsAt(entitlements, m.organizationId, "credits", spentAt) };
        }
        let reserved = 0;
        if (region === undefined && m.type === "browser") {
          const seconds = await reserveBrowserSeconds(m.organizationId, m, entitlements, spentAt);
          if (!seconds.ok) {
            await refundCredits(m.organizationId, cost, entitlements, spentAt);
            if (seconds.reason === "exhausted") {
              return { kind: "browser_exhausted" as const, resetsAt: await allowanceResetsAt(entitlements, m.organizationId, "browserSeconds", spentAt) };
            }
            return { kind: "metering_unavailable" as const };
          }
          reserved = seconds.seconds;
        }
        return { kind: "ok" as const, reserved };
      });
      if (!chargeTx.ok) return chargeTx.response;
      if (chargeTx.value.kind === "rate_limited") {
        c.header("retry-after", "60");
        return c.json({ error: "Too many manual checks, try again in a few minutes", code: "manual_check_rate_limited" }, 429);
      }
      if (chargeTx.value.kind === "metering_unavailable") {
        c.header("retry-after", "30");
        return c.json({ error: "Usage metering is unavailable; the check did not run. Try again shortly.", code: "metering_unavailable" }, 503);
      }
      if (chargeTx.value.kind === "credits_exhausted") {
        return c.json({ error: "No credits left this period", code: "credits_exhausted", resetsAt: chargeTx.value.resetsAt }, 402);
      }
      if (chargeTx.value.kind === "browser_exhausted") {
        return c.json({ error: "No browser check time left this period", code: "browser_quota_exhausted", resetsAt: chargeTx.value.resetsAt }, 402);
      }
      if (region === undefined) {
        const reserved = chargeTx.value.reserved;
        const started = Date.now();
        let result: Awaited<ReturnType<typeof checkOne>>;
        try {
          result = await checkOne(repo, m, entitlements, false, async (measured) => {
            if (m.type === "browser") return; // browser refunds retain their own deferred/error rules
            if (persistentRegionReservation) {
              await entitlements.settleRegionUsage!(m.organizationId, `manual:${regionSettlementKey}`, measured.results.map((r) => ({
                region: r.region, ok: r.ok, statusCode: r.statusCode, latencyMs: r.latencyMs,
              })), spentAt);
              return;
            }
            const unused = unusedRegionCredits(cost, measured);
            if (unused > 0) await refundRegionCredits(m.organizationId, unused, entitlements, spentAt, regionSettlementKey);
          }, c.env.BETTER_AUTH_SECRET);
        } catch (error) {
          await refundBrowserSeconds(m.organizationId, unusedBrowserSeconds(reserved, Date.now() - started, "error"), entitlements, spentAt);
          throw error;
        }
        // a browser check that did not happen (deferred for capacity, runtime failure) gives its credits back
        if (result === "deferred" || result === "error") await refundCredits(m.organizationId, cost, entitlements, spentAt);
        // and the browser seconds it did not use (all of them when it did not happen)
        await refundBrowserSeconds(m.organizationId, unusedBrowserSeconds(reserved, Date.now() - started, result), entitlements, spentAt);
        if (result === "skipped" && await workspaceSuspended((sql, params) => c.get("database").query(sql, params), m.organizationId)) {
          return suspendedResponse(c);
        }
        return c.json({ ok: true });
      }
      const run = await runInRegion(region, m, repo, c.env.BETTER_AUTH_SECRET);
      if ("unreachable" in run) {
        // No verdict: the requested spot-check region did not run successfully.
        // The earlier drain guard already refuses without spending any credits.
        if (persistentRegionReservation) await entitlements.settleRegionUsage!(m.organizationId, `manual:${regionSettlementKey}`, [], spentAt);
        else await refundRegionCredits(m.organizationId, cost, entitlements, spentAt, regionSettlementKey);
        return c.json({ error: run.unreachable, code: "probe_unreachable", region }, 502);
      }
      if (persistentRegionReservation) {
        const outcome = run.outcome as { ok?: unknown; statusCode?: unknown; latencyMs?: unknown };
        await entitlements.settleRegionUsage!(m.organizationId, `manual:${regionSettlementKey}`, [{
          region,
          ok: typeof outcome.ok === "boolean" ? outcome.ok : true,
          statusCode: typeof outcome.statusCode === "number" ? outcome.statusCode : null,
          latencyMs: typeof outcome.latencyMs === "number" ? outcome.latencyMs : null,
        }], spentAt);
      }
      return c.json({ ok: true, region, result: spotCheckResult(run.outcome) });
    } finally {
      release();
    }
  });
