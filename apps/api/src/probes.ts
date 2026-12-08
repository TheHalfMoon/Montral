import { randomBytes } from "node:crypto";
import { guardedFetch, readCapped } from "./netguard";
import { HTTP_ASSERTION_CAPABILITY, HTTP_REQUEST_CAPABILITY } from "./http-request";
import { HTTP_MULTI_ASSERTION_CAPABILITY, JSON_ASSERTION_CAPABILITY } from "./json-assertion";
import type { ActiveManagedProbeCredentialEnvelope, ActiveManagedProbeRegion, Monitor, RegionResult, Repo } from "@montral/repo";
import { runCheck, type CheckInput, type CheckOutcome } from "./checker";
import {
  KEY_VERSION_HEADER,
  NONCE_HEADER,
  PROBE_VALIDATION_TYPE,
  PROTOCOL_VERSION_HEADER,
  PROTOCOL_VERSION_V2,
  REGION_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  probeCredentialProofBody,
  signProbe,
  signProbeV2,
  verifyProbe,
} from "./probe-protocol";
import { AUTO, REGION_ID, REGION_NAMES, effectiveRegions } from "./regions";
import { decryptManagedProbeCredentialWithProvider, type ManagedProbeKekProvider } from "./managed-probe-kek-provider";

/**
 * Remote probes. A region is an HTTP endpoint (apps/probe, deployed to several places) that runs one check on request
 * and answers with its outcome. Which regions exist is deployment configuration:
 *
 *   PROBE_REGIONS = {"us-east":"https://probe.example.app/api/probe/us-east","eu-central":{"url":"…","name":"Frankfurt"}}
 *   PROBE_SECRET  = legacy default HMAC signing secret for unlisted regions
 *   PROBE_SECRETS = optional private JSON object of region id to dedicated signing secret
 *
 * Nothing configured means only `auto` (the scheduler's own location), exactly as before.
 */
export type ProbeRegion = { id: string; name: string; url: string };

let regions = new Map<string, ProbeRegion>();
let secret = "";
/** Private per-region credentials; never included in region listings or health. */
let regionSecrets = new Map<string, string>();
let configured: string | undefined;

/** JSON.parse silently keeps the final value for a repeated object key. Region identity must be unambiguous. */
function hasDuplicateTopLevelKey(raw: string): boolean {
  let i = 0;
  const whitespace = () => { while (/\s/.test(raw[i] ?? "")) i++; };
  const stringEnd = () => {
    i++; // opening quote
    while (i < raw.length) {
      if (raw[i] === "\\") { i += 2; continue; }
      if (raw[i++] === '"') return;
    }
  };
  whitespace();
  if (raw[i++] !== "{") return false;
  const keys = new Set<string>();
  while (i < raw.length) {
    whitespace();
    if (raw[i] === "}") return false;
    if (raw[i] !== '"') return false; // JSON.parse already validates the full document.
    const start = i;
    stringEnd();
    const key = JSON.parse(raw.slice(start, i)) as string;
    if (keys.has(key)) return true;
    keys.add(key);
    whitespace();
    i++; // colon
    whitespace();
    let depth = 0;
    let inString = false;
    for (; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        if (depth === 0) break;
        depth--;
      } else if (ch === "," && depth === 0) break;
    }
    if (raw[i] === ",") { i++; continue; }
    return false;
  }
  return false;
}

/** Parses `PROBE_REGIONS`. Entries that cannot be used are reported in `problems` and left out. */
export function parseProbeRegions(raw: string | undefined): { regions: ProbeRegion[]; problems: string[] } {
  const out: ProbeRegion[] = [];
  const problems: string[] = [];
  if (!raw?.trim()) return { regions: out, problems };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { regions: out, problems: ["PROBE_REGIONS is not valid JSON"] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { regions: out, problems: ["PROBE_REGIONS must be a JSON object of region id to URL"] };
  if (hasDuplicateTopLevelKey(raw)) return { regions: out, problems: ["PROBE_REGIONS contains duplicate region ids"] };
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = typeof value === "string" ? { url: value } : (value as { url?: unknown; name?: unknown } | null);
    const url = typeof entry?.url === "string" ? entry.url.trim() : "";
    if (id === AUTO || !REGION_ID.test(id)) { problems.push(`${id}: not a valid region id (lowercase letters, digits and dashes, 2 to 24 characters, not "auto")`); continue; }
    let u: URL;
    try { u = new URL(url); } catch { problems.push(`${id}: url is not a valid URL`); continue; }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) { problems.push(`${id}: url must use https`); continue; }
    const name = typeof (entry as { name?: unknown })?.name === "string" && (entry as { name: string }).name.trim() ? (entry as { name: string }).name.trim().slice(0, 60) : (REGION_NAMES[id] ?? id);
    out.push({ id, name, url: u.toString() });
  }
  return { regions: out, problems };
}

/** Parse private credentials separately from PROBE_REGIONS so names and URLs can remain public.
 * Any malformed/unexpected entry invalidates the *entire* override config: falling
 * back to the shared secret would silently undo the isolation an operator intended.
 * No error includes any secret values or untrusted region keys. */
export function parseProbeSecrets(raw: string | undefined, knownRegions: readonly ProbeRegion[]): { secrets: Map<string, string>; error?: string } {
  if (raw === undefined || raw === "") return { secrets: new Map() };
  if (!raw.trim()) return { secrets: new Map(), error: "PROBE_SECRETS is blank whitespace" };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { secrets: new Map(), error: "PROBE_SECRETS is not valid JSON" }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { secrets: new Map(), error: "PROBE_SECRETS must be an object" };
  const entries = Object.entries(value as Record<string, unknown>);
  const known = new Set(knownRegions.map((r) => r.id));
  if (entries.length > 100 || entries.some(([id, key]) =>
    !known.has(id) || typeof key !== "string" || key.length < 16 || key.length > 4096 || key.trim() !== key
  )) return { secrets: new Map(), error: "PROBE_SECRETS has invalid region keys or credentials" };
  return { secrets: new Map(entries as [string, string][]) };
}

/** Env values are constant per deployment, so a module-level config is safe in a Worker isolate. */
export function configureProbes(env: { PROBE_REGIONS?: string; PROBE_SECRET?: string; PROBE_SECRETS?: string }) {
  capable.clear();
  const key = `${env.PROBE_REGIONS ?? ""}\u0000${env.PROBE_SECRET ?? ""}\u0000${env.PROBE_SECRETS ?? ""}`;
  if (key === configured) return;
  configured = key;
  const parsed = parseProbeRegions(env.PROBE_REGIONS);
  for (const p of parsed.problems) console.warn(`probes: ${p}`);
  const overrides = parseProbeSecrets(env.PROBE_SECRETS, parsed.regions);
  secret = env.PROBE_SECRET?.trim() ?? "";
  regionSecrets = overrides.secrets;
  if (overrides.error) {
    // Fail closed even if PROBE_SECRET exists: an invalid PROBE_SECRETS must not silently
    // downgrade a region to the global key. Never log values of either secret.
    console.warn(`probes: ${overrides.error}; all remote regions disabled`);
    regions = new Map();
    return;
  }
  regions = new Map(parsed.regions.filter((r) => regionSecrets.has(r.id) || !!secret).map((r) => [r.id, r] as const));
  if (parsed.regions.length && regions.size < parsed.regions.length)
    console.warn("probes: regions without PROBE_SECRET or a dedicated PROBE_SECRETS entry are disabled");
}

/** The regions a monitor may use here, `auto` first. */
export function availableRegions(): { id: string; name: string }[] {
  return [{ id: AUTO, name: "Auto" }, ...[...regions.values()].map(({ id, name }) => ({ id, name }))];
}

/** Report only which configured signing-key path is active; never return credential material. */
export function probeCredentialMode(id: string): "dedicated" | "shared" | "unconfigured" {
  if (!regions.has(id)) return "unconfigured";
  return regionSecrets.has(id) ? "dedicated" : "shared";
}

type ProbeRegionValidationOutcome =
  ({ status: "validated"; capabilities: string[] }
  | { status: "identity_mismatch" }
  | { status: "credential_mismatch" }
  | { status: "unavailable" });
export type ProbeRegionValidation = ProbeRegionValidationOutcome & { configurationFingerprint: string | null };

/**
 * Bind recent activation proof to the exact configured endpoint and probe key without persisting either value.
 * HMAC uses BETTER_AUTH_SECRET so the stored fingerprint cannot be used for offline guesses at the probe key.
 */
async function fingerprintProbeConfiguration(id: string, probe: ProbeRegion | undefined, signingSecret: string, applicationSecret: string): Promise<string | null> {
  if (!probe || !signingSecret || applicationSecret.length < 16) return null;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(applicationSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = encoder.encode(`montral/probe-configuration/v1\0${JSON.stringify([id, probe.url, signingSecret])}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function probeConfigurationFingerprint(id: string, applicationSecret: string): Promise<string | null> {
  return fingerprintProbeConfiguration(id, regions.get(id), regionSecrets.get(id) ?? secret, applicationSecret);
}

/**
 * Require a fresh HMAC proof from the configured probe using the existing configured
 * key. No key or monitor target is sent. This proves key possession at the configured endpoint, not its source or
 * deployment; a shared key also cannot distinguish regions that use that same key.
 */
export async function validateProbeRegion(id: string, applicationSecret = ""): Promise<ProbeRegionValidation> {
  const probe = regions.get(id);
  const signingSecret = regionSecrets.get(id) ?? secret;
  const configurationFingerprint = await fingerprintProbeConfiguration(id, probe, signingSecret, applicationSecret);
  const result = (value: ProbeRegionValidationOutcome): ProbeRegionValidation => ({ ...value, configurationFingerprint });
  if (!probe || !signingSecret) return result({ status: "unavailable" });
  const signal = AbortSignal.timeout(5_000);
  try {
    // Challenge the deployment-configured endpoint using the existing HMAC key; unlike its public health document,
    // the response binds the region and advertised capabilities to proof of key possession.
    const random = crypto.getRandomValues(new Uint8Array(32));
    const challenge = [...random].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: PROBE_VALIDATION_TYPE, challenge });
    const proofResponse = await fetch(probe.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        [TIMESTAMP_HEADER]: String(timestamp),
        [SIGNATURE_HEADER]: await signProbe(signingSecret, timestamp, body),
      },
      body,
      signal,
    });
    if (!proofResponse.ok) {
      void proofResponse.body?.cancel().catch(() => {});
      return result({ status: "unavailable" });
    }
    const rawProof = await readCapped(proofResponse, 4_096, signal);
    let proof: unknown;
    try { proof = JSON.parse(rawProof); } catch { return result({ status: "unavailable" }); }
    if (!proof || typeof proof !== "object" || Array.isArray(proof)) return result({ status: "unavailable" });
    const response = proof as { ok?: unknown; region?: unknown; challenge?: unknown; capabilities?: unknown; signature?: unknown };
    if (response.ok !== true) return result({ status: "unavailable" });
    if ((response.region !== null && typeof response.region !== "string")
      || typeof response.challenge !== "string" || !/^[0-9a-f]{64}$/.test(response.challenge)
      || !Array.isArray(response.capabilities) || response.capabilities.length > 16
      || response.capabilities.some((item) => typeof item !== "string" || item.length > 80)
      || typeof response.signature !== "string" || !/^[0-9a-f]{64}$/i.test(response.signature)) {
      return result({ status: "credential_mismatch" });
    }
    const signedRegion = response.region as string | null;
    const signedChallenge = response.challenge;
    const signedCapabilities = response.capabilities as string[];
    if (!await verifyProbe(signingSecret, {
      timestamp: String(timestamp), signature: response.signature,
      body: probeCredentialProofBody(signedRegion, signedChallenge, signedCapabilities),
    })) return result({ status: "credential_mismatch" });
    if (signedRegion !== id) return result({ status: "identity_mismatch" });
    if (signedChallenge !== challenge) return result({ status: "credential_mismatch" });
    const knownCapabilities = [HTTP_REQUEST_CAPABILITY, JSON_ASSERTION_CAPABILITY, HTTP_ASSERTION_CAPABILITY];
    const capabilities = [...new Set(signedCapabilities.filter((item) => knownCapabilities.includes(item as typeof knownCapabilities[number])))];
    return result({ status: "validated", capabilities });
  } catch {
    return result({ status: "unavailable" });
  }
}

export const isRegionConfigured = (id: string) => id === AUTO || regions.has(id);

/** What running a check in one region came to: an outcome, or that the region could not be asked at all. */
export type RegionRun = { region: string; outcome: CheckOutcome } | { region: string; unreachable: string };

const MAX_PG_INT4 = 2_147_483_647;
const boundedMs = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PG_INT4 ? Math.trunc(v) : undefined;
const boundedStatus = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599 ? v : undefined;

export const outcomeOf = (v: unknown): CheckOutcome | null => {
  const o = v as { ok?: unknown; statusCode?: unknown; latencyMs?: unknown; dnsMs?: unknown; connectMs?: unknown; tlsMs?: unknown; ttfbMs?: unknown; error?: unknown } | null;
  if (!o || typeof o.ok !== "boolean") return null;
  const statusCode = boundedStatus(o.statusCode);
  const latencyMs = boundedMs(o.latencyMs);
  const dnsMs = boundedMs(o.dnsMs);
  const connectMs = boundedMs(o.connectMs);
  const tlsMs = boundedMs(o.tlsMs);
  const ttfbMs = boundedMs(o.ttfbMs);
  return {
    ok: o.ok,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(dnsMs !== undefined ? { dnsMs } : {}),
    ...(connectMs !== undefined ? { connectMs } : {}),
    ...(tlsMs !== undefined ? { tlsMs } : {}),
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    ...(typeof o.error === "string" ? { error: o.error.slice(0, 500) } : {}),
  };
};

/** Remote probe JSON should be tiny. Neither an oversized nor incomplete reply
 * may count as a target failure, and streaming it cannot exhaust worker RAM. */
const PROBE_REPLY_MAX_BYTES = 16 * 1024;
class ProbeReplyTooLarge extends Error {}

async function readProbeReply(res: Response, signal: AbortSignal): Promise<unknown> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  let onAbort: (() => void) | undefined;
  // Fetch's AbortSignal also limits body reads if an upstream stream ignores
  // the abort or drips data without ever reaching EOF.
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException("Probe reply body timed out", "TimeoutError"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) { complete = true; break; }
      if (value.byteLength > PROBE_REPLY_MAX_BYTES - size) throw new ProbeReplyTooLarge();
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    // Neither a size rejection nor a timeout may await a sender-controlled
    // cancellation promise. Normal EOF needs no cancellation.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
  catch { return null; }
}

/**
 * Run a check from `region`. A probe that cannot be reached, refuses us or answers nonsense is `unreachable`: that says
 * nothing about the target, so callers must not count it as a failed check.
 */
const CAPABILITY_TTL_MS = 30_000;
/** Per probe URL and capability: until when a positive answer is trusted. */
const capable = new Map<string, number>();
/** Forgets which probes were seen supporting request bodies (tests, and a configuration reload). */
export function resetProbeCapabilities() { capable.clear(); }

export const NOT_CONFIGURED = "Region is not configured on this deployment";
export const DRAINED = "Region is drained by the operator";
export const DEACTIVATED = "Region is deactivated by the operator";

const MAX_MANAGED_STATE_TTL_MS = 15_000;
type ManagedProbeRuntimeConfig = {
  enabled: boolean;
  kekProvider?: ManagedProbeKekProvider;
  stateTtlMs: number;
};
let managedRuntime: ManagedProbeRuntimeConfig = { enabled: false, stateTtlMs: MAX_MANAGED_STATE_TTL_MS };
type ManagedEnvelopeSnapshot = { at: number; envelope: ActiveManagedProbeCredentialEnvelope | null };
const managedEnvelopeCache = new Map<string, ManagedEnvelopeSnapshot>();
const managedEnvelopeLoads = new Map<string, Promise<{ envelope: ActiveManagedProbeCredentialEnvelope | null; failed: boolean }>>();
let managedAllEpoch = 0;
const managedEnvelopeEpoch = new Map<string, number>();
type ManagedRegionsSnapshot = { at: number; regions: ActiveManagedProbeRegion[] };
let managedRegionsCache: ManagedRegionsSnapshot | null = null;
let managedRegionsLoad: Promise<ActiveManagedProbeRegion[]> | null = null;
let managedRegionsEpoch = 0;

/** Report whether operator-managed probe execution runtime is configured and enabled. */
export function isManagedProbeRuntimeEnabled(): boolean {
  return Boolean(managedRuntime.enabled && managedRuntime.kekProvider);
}

/** Configure opt-in v2 runtime execution for operator-managed probes. Remains disabled unless explicitly enabled. */
export function configureManagedProbeRuntime(config: {
  enabled: boolean;
  kekProvider?: ManagedProbeKekProvider;
  stateTtlMs?: number;
}): void {
  const nextTtl = config.stateTtlMs === undefined
    ? MAX_MANAGED_STATE_TTL_MS
    : Math.max(0, Math.min(MAX_MANAGED_STATE_TTL_MS, Math.trunc(config.stateTtlMs)));
  const nextEnabled = Boolean(config.enabled && config.kekProvider);
  if (managedRuntime.enabled !== nextEnabled || managedRuntime.kekProvider !== config.kekProvider || managedRuntime.stateTtlMs !== nextTtl) {
    managedAllEpoch++;
    managedRegionsEpoch++;
    managedEnvelopeCache.clear();
    managedEnvelopeLoads.clear();
    managedRegionsCache = null;
    managedRegionsLoad = null;
  }
  managedRuntime = { enabled: nextEnabled, kekProvider: config.kekProvider, stateTtlMs: nextTtl };
}

/** Forget cached active managed-probe envelope and region metadata (revocation, deactivation, rotation, or tests). */
export function invalidateManagedProbeCache(region?: string): void {
  managedRegionsEpoch++;
  managedRegionsCache = null;
  managedRegionsLoad = null;
  if (region) {
    managedEnvelopeEpoch.set(region, (managedEnvelopeEpoch.get(region) ?? 0) + 1);
    managedEnvelopeCache.delete(region);
    managedEnvelopeLoads.delete(region);
  } else {
    managedAllEpoch++;
    managedEnvelopeCache.clear();
    managedEnvelopeLoads.clear();
  }
}

async function activeManagedRegionsSnapshot(repo?: Repo): Promise<ActiveManagedProbeRegion[]> {
  if (!isManagedProbeRuntimeEnabled() || !repo?.activeManagedProbeRegions) return [];
  if (managedRuntime.stateTtlMs > 0 && managedRegionsCache && Date.now() - managedRegionsCache.at < managedRuntime.stateTtlMs) {
    return managedRegionsCache.regions;
  }
  const capturedEpoch = managedRegionsEpoch;
  managedRegionsLoad ??= repo.activeManagedProbeRegions()
    .then((list) => {
      if (managedRuntime.stateTtlMs > 0 && capturedEpoch === managedRegionsEpoch) {
        managedRegionsCache = { at: Date.now(), regions: list };
      }
      return list;
    })
    .catch(() => {
      if (capturedEpoch === managedRegionsEpoch) managedRegionsCache = null;
      return [] as ActiveManagedProbeRegion[];
    })
    .finally(() => {
      if (capturedEpoch === managedRegionsEpoch) managedRegionsLoad = null;
    });
  return managedRegionsLoad;
}

/** Env-configured regions plus active, unexpired managed probe regions when managed runtime is enabled. */
export async function allAvailableRegions(repo?: Repo): Promise<{ id: string; name: string; managed?: boolean; expiresAt?: Date | null }[]> {
  const base: { id: string; name: string; managed?: boolean; expiresAt?: Date | null }[] = availableRegions();
  const seen = new Set(base.map((r) => r.id));
  const managed = await activeManagedRegionsSnapshot(repo);
  for (const r of managed) {
    if (!seen.has(r.id)) {
      seen.add(r.id);
      base.push({ id: r.id, name: r.name, managed: true, expiresAt: r.expiresAt });
    }
  }
  return base;
}

/** Whether `id` can execute checks on this deployment (env-configured or active managed probe). */
export async function isRegionAvailable(id: string, repo?: Repo): Promise<boolean> {
  if (isRegionConfigured(id)) return true;
  if (!isManagedProbeRuntimeEnabled()) return false;
  const managed = await activeManagedRegionsSnapshot(repo);
  return managed.some((r) => r.id === id);
}

export async function runInRegion(region: string, input: CheckInput, repo?: Repo, authSecret?: string): Promise<RegionRun> {
  if (region === AUTO) {
    const outcome = await runCheck(input, repo, authSecret);
    return outcome.inconclusive ? { region, unreachable: "This location is offline" } : { region, outcome };
  }
  const probe = regions.get(region);
  if (probe) {
    // a drained region is not asked at all: its monitors confirm from their other regions (see `measure`)
    if ((await drainedRegions(repo)).has(region)) return { region, unreachable: DRAINED };
    if ((await deactivatedRegions(repo)).has(region)) return { region, unreachable: DEACTIVATED };
    const run = await askProbe(probe, input, regionSecrets.get(region) ?? secret);
    // capability gaps say nothing about the probe's health; anything else is a sign of life, or of trouble
    if ("outcome" in run) noteHealth(repo, region, true);
    else if (!run.unreachable.startsWith("Probe upgrade required")) noteHealth(repo, region, false, run.unreachable);
    return run;
  }
  if (managedRuntime.enabled && managedRuntime.kekProvider && repo?.activeManagedProbeCredentialEnvelope) {
    if (repo.probeRegionStates && (await probeRegionStateSnapshot(repo)) === null) {
      return { region, unreachable: "Managed probe region state unavailable" };
    }
    if ((await drainedRegions(repo)).has(region)) return { region, unreachable: DRAINED };
    if ((await deactivatedRegions(repo)).has(region)) return { region, unreachable: DEACTIVATED };
    const run = await askManagedProbe(region, input, repo, managedRuntime.kekProvider);
    if ("outcome" in run) noteHealth(repo, region, true);
    else if (run.unreachable !== NOT_CONFIGURED && !run.unreachable.startsWith("Probe upgrade required")) {
      noteHealth(repo, region, false, run.unreachable);
    }
    return run;
  }
  return { region, unreachable: NOT_CONFIGURED };
}

/** How long the drained set read from the database is reused by this process. */
const DRAIN_TTL_MS = 15_000;
type RegionStateSnapshot = { at: number; drained: Set<string>; deactivated: Set<string> };
let regionStateCache: RegionStateSnapshot | null = null;
let regionStateLoad: Promise<RegionStateSnapshot | null> | null = null;
let regionStateEpoch = 0;
let lastRegionStateWarningAt = 0;

async function probeRegionStateSnapshot(repo?: Repo): Promise<RegionStateSnapshot | null> {
  if (!repo?.probeRegionStates) return null;
  if (regionStateCache && Date.now() - regionStateCache.at < DRAIN_TTL_MS) return regionStateCache;
  const capturedEpoch = regionStateEpoch;
  regionStateLoad ??= repo.probeRegionStates().then((states) => {
    const snap: RegionStateSnapshot = {
      at: Date.now(),
      drained: new Set(states.filter((st) => st.drained).map((st) => st.region)),
      deactivated: new Set(states.filter((st) => st.enabled === false).map((st) => st.region)),
    };
    if (capturedEpoch === regionStateEpoch) regionStateCache = snap;
    return snap;
  }, () => {
    if (Date.now() - lastRegionStateWarningAt >= 60_000) {
      lastRegionStateWarningAt = Date.now();
      console.warn("probe region state unavailable");
    }
    return null;
  }).finally(() => {
    if (capturedEpoch === regionStateEpoch) regionStateLoad = null;
  });
  return regionStateLoad;
}

/**
 * The regions an operator drained (repo `probeRegionStates`), cached briefly and loaded once for concurrent checks. If
 * the state cannot be read the last known drains stay in force (none before the first read): a database hiccup must
 * neither silence monitoring nor suddenly send checks to a region an operator took out.
 */
export async function drainedRegions(repo?: Repo): Promise<Set<string>> {
  if (!repo?.probeRegionStates) return new Set();
  const snapshot = await probeRegionStateSnapshot(repo);
  if (snapshot) return snapshot.drained;
  // Preserve the last known operator drains if the DB read fails.
  return regionStateCache?.drained ?? new Set();
}

/**
 * Persistent operator deactivation is separate from a temporary drain. A failed state read fails closed for configured
 * remote probes; after a successful read, that state is cached for the same short cross-request window as drains.
 */
export async function deactivatedRegions(repo?: Repo): Promise<Set<string>> {
  if (!repo?.probeRegionStates) return new Set();
  const snapshot = await probeRegionStateSnapshot(repo);
  if (snapshot) return snapshot.deactivated;
  // If the lifecycle state cannot be read, fail closed for all configured and cached managed remote endpoints.
  const ids = availableRegions().filter((r) => r.id !== AUTO).map((r) => r.id);
  if (isManagedProbeRuntimeEnabled() && managedRegionsCache) {
    for (const r of managedRegionsCache.regions) {
      if (r.id !== AUTO) ids.push(r.id);
    }
  }
  return new Set(ids);
}

/**
 * Health writes per region and process: at most one per HEALTH_WRITE_MS while the state holds, and one per
 * HEALTH_FLIP_MS when it flips between answering and unreachable (a flapping probe cannot turn every check into a
 * write). The database applies the same bounds in its upsert, so several processes stay within them too.
 */
export const HEALTH_WRITE_MS = 60_000;
export const HEALTH_FLIP_MS = 10_000;
const healthWritten = new Map<string, { at: number; answered: boolean }>();

/** Record that a probe answered or could not be asked (operator view). Not awaited by the check; never fails it. */
function noteHealth(repo: Repo | undefined, region: string, answered: boolean, reason?: string) {
  if (!repo?.noteProbeHealth) return;
  const last = healthWritten.get(region);
  const since = last ? Date.now() - last.at : Infinity;
  if (since < (last?.answered === answered ? HEALTH_WRITE_MS : HEALTH_FLIP_MS)) return;
  healthWritten.set(region, { at: Date.now(), answered });
  let write: Promise<void>;
  try { write = repo.noteProbeHealth(region, answered, reason); } catch { write = Promise.reject(new Error("health write failed")); }
  void write.catch(() => console.warn("probe health not recorded"));
}

/** Forgets cached drains, managed envelopes, and health-write throttling (tests, and an operator action in this process). */
export function resetProbeRegionCache() {
  regionStateEpoch++;
  regionStateCache = null;
  regionStateLoad = null;
  lastRegionStateWarningAt = 0;
  healthWritten.clear();
  invalidateManagedProbeCache();
}

function buildProbeCheckBody(input: CheckInput): string {
  return JSON.stringify({
    type: input.type, target: input.target, method: input.method, expectedStatus: input.expectedStatus, timeoutMs: input.timeoutMs,
    keyword: input.keyword ?? null, keywordMode: input.keywordMode ?? "contains", expectedLocation: input.expectedLocation ?? null, headers: input.headers ?? {},
    wsMessage: input.wsMessage ?? null, requestBody: input.requestBody ?? null,
    // only sent when set, so the envelope of a monitor without one stays byte-for-byte what older probes know
    ...(input.type === "http" && input.jsonPath ? { jsonPath: input.jsonPath, jsonExpected: input.jsonExpected ?? null, jsonMatch: input.jsonMatch ?? "equals" } : {}),
    ...(input.type === "http" && input.expectedHeaderName ? { expectedHeaderName: input.expectedHeaderName, ...(input.expectedHeaderValue ? { expectedHeaderValue: input.expectedHeaderValue } : {}) } : {}),
    ...(input.type === "http" && input.maxRedirects != null ? { maxRedirects: input.maxRedirects } : {}),
    ...(input.type === "http" && input.assertions?.length ? { assertions: input.assertions } : {}),
  });
}

function requiredCapabilities(input: CheckInput, probeUrl: string): string[] {
  return [
    ...(input.type === "http" && (input.requestBody || !["GET", "HEAD", "POST"].includes(input.method)) ? [HTTP_REQUEST_CAPABILITY] : []),
    ...(input.type === "http" && input.jsonPath && input.method !== "HEAD" ? [JSON_ASSERTION_CAPABILITY] : []),
    ...(input.type === "http" && (input.expectedHeaderName || input.maxRedirects != null) ? [HTTP_ASSERTION_CAPABILITY] : []),
    ...(input.type === "http" && input.assertions?.length ? [HTTP_MULTI_ASSERTION_CAPABILITY] : []),
  ].filter((c) => (capable.get(`${probeUrl}\0${c}`) ?? 0) <= Date.now());
}

async function ensureProbeCapabilities(
  region: string,
  probeUrl: string,
  needed: string[],
  doFetch: (url: string, signal: AbortSignal) => Promise<Response>,
): Promise<RegionRun | null> {
  if (!needed.length) return null;
  const healthSignal = AbortSignal.timeout(5000);
  const health = await doFetch(probeUrl, healthSignal);
  const capabilities: unknown = health.ok ? JSON.parse(await readCapped(health, 4096, healthSignal)) : null;
  if (!health.ok) void health.body?.cancel().catch(() => {});
  const advertised = (capabilities as { capabilities?: unknown } | null)?.capabilities;
  const missing = needed.filter((c) => !Array.isArray(advertised) || !advertised.includes(c));
  if (missing.length) {
    for (const c of missing) capable.delete(`${probeUrl}\0${c}`);
    return {
      region,
      unreachable: missing.includes(HTTP_REQUEST_CAPABILITY)
        ? "Probe upgrade required for HTTP request bodies and methods"
        : missing.includes(JSON_ASSERTION_CAPABILITY)
          ? "Probe upgrade required for JSON assertions"
          : missing.includes(HTTP_MULTI_ASSERTION_CAPABILITY)
            ? "Probe upgrade required for multi-assertions"
            : "Probe upgrade required for HTTP response header and redirect assertions",
    };
  }
  for (const c of needed) capable.set(`${probeUrl}\0${c}`, Date.now() + CAPABILITY_TTL_MS);
  return null;
}

async function parseProbeResponse(region: string, res: Response, replySignal: AbortSignal): Promise<RegionRun> {
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    return { region, unreachable: `Probe answered ${res.status}` };
  }
  const answer = await readProbeReply(res, replySignal);
  if ((answer as { inconclusive?: unknown } | null)?.inconclusive === true) return { region, unreachable: "Probe is offline" };
  const outcome = outcomeOf(answer);
  return outcome ? { region, outcome } : { region, unreachable: "Probe answered with something that is not a result" };
}

async function askProbe(probe: ProbeRegion, input: CheckInput, signingSecret: string): Promise<RegionRun> {
  const region = probe.id;
  const body = buildProbeCheckBody(input);
  try {
    const gap = await ensureProbeCapabilities(
      region,
      probe.url,
      requiredCapabilities(input, probe.url),
      (url, signal) => fetch(url, { redirect: "manual", signal }),
    );
    if (gap) return gap;
    const ts = Math.floor(Date.now() / 1000);
    // One time budget applies to both response headers and body consumption.
    const replySignal = AbortSignal.timeout(input.timeoutMs + 8000);
    const res = await fetch(probe.url, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: await signProbe(signingSecret, ts, body) },
      body,
      signal: replySignal,
    });
    return await parseProbeResponse(region, res, replySignal);
  } catch (e) {
    if (e instanceof ProbeReplyTooLarge) return { region, unreachable: "Probe response exceeded 16 KiB limit" };
    // Fetch exceptions can embed tokens, addresses, proxy headers or URLs.
    // These messages are included in region summaries and scheduler logs.
    return { region, unreachable: (e as Error)?.name === "TimeoutError" ? "Probe did not answer in time" : "Probe unreachable" };
  }
}

async function resolveActiveManagedEnvelope(
  region: string,
  repo: Pick<Repo, "activeManagedProbeCredentialEnvelope">,
): Promise<{ envelope: ActiveManagedProbeCredentialEnvelope | null; failed: boolean }> {
  const cached = managedRuntime.stateTtlMs > 0 ? managedEnvelopeCache.get(region) : undefined;
  if (cached && Date.now() - cached.at < managedRuntime.stateTtlMs) {
    return { envelope: cached.envelope, failed: false };
  }
  let load = managedEnvelopeLoads.get(region);
  if (!load) {
    const capturedAllEpoch = managedAllEpoch;
    const capturedRegionEpoch = managedEnvelopeEpoch.get(region) ?? 0;
    const isFresh = () => capturedAllEpoch === managedAllEpoch && capturedRegionEpoch === (managedEnvelopeEpoch.get(region) ?? 0);
    load = repo.activeManagedProbeCredentialEnvelope!(region)
      .then((envelope) => {
        if (managedRuntime.stateTtlMs > 0 && isFresh()) {
          managedEnvelopeCache.set(region, { at: Date.now(), envelope });
        }
        return { envelope, failed: false };
      })
      .catch(() => {
        if (isFresh()) managedEnvelopeCache.delete(region);
        return { envelope: null, failed: true };
      })
      .finally(() => {
        if (isFresh()) managedEnvelopeLoads.delete(region);
      });
    managedEnvelopeLoads.set(region, load);
  }
  return load;
}

async function askManagedProbe(
  region: string,
  input: CheckInput,
  repo: Pick<Repo, "activeManagedProbeCredentialEnvelope">,
  kekProvider: ManagedProbeKekProvider,
): Promise<RegionRun> {
  const resolved = await resolveActiveManagedEnvelope(region, repo);
  if (resolved.failed) return { region, unreachable: "Managed probe credential state unavailable" };
  const envelope = resolved.envelope;
  if (!envelope) return { region, unreachable: NOT_CONFIGURED };
  if (envelope.expiresAt && envelope.expiresAt.getTime() <= Date.now()) {
    managedEnvelopeCache.delete(region);
    return { region, unreachable: "Managed probe credential expired" };
  }

  const body = buildProbeCheckBody(input);
  let credential: Uint8Array | undefined;
  try {
    const gap = await ensureProbeCapabilities(
      region,
      envelope.endpointUrl,
      requiredCapabilities(input, envelope.endpointUrl),
      async (url, signal) => (await guardedFetch(url, { redirect: "manual", signal }, { follow: false, protectBody: true, publicOnly: true })).res,
    );
    if (gap) return gap;

    let headers: Record<string, string>;
    try {
      credential = await decryptManagedProbeCredentialWithProvider(envelope.region, envelope.versionId, envelope, kekProvider);
      const ts = Math.floor(Date.now() / 1000);
      const nonce = randomBytes(32).toString("base64url");
      const path = new URL(envelope.endpointUrl).pathname;
      const signature = await signProbeV2(credential, {
        method: "POST", path, body, region, keyVersion: envelope.versionId, timestampSec: ts, nonce,
      });
      headers = {
        "content-type": "application/json",
        [PROTOCOL_VERSION_HEADER]: PROTOCOL_VERSION_V2,
        [REGION_HEADER]: region,
        [KEY_VERSION_HEADER]: envelope.versionId,
        [NONCE_HEADER]: nonce,
        [TIMESTAMP_HEADER]: String(ts),
        [SIGNATURE_HEADER]: signature,
      };
    } catch {
      return { region, unreachable: "Managed probe credential state unavailable" };
    } finally {
      credential?.fill(0);
    }

    const replySignal = AbortSignal.timeout(input.timeoutMs + 8000);
    const { res, url: reached } = await guardedFetch(envelope.endpointUrl, {
      method: "POST",
      headers,
      body,
      signal: replySignal,
      cache: "no-store",
    }, { follow: false, protectBody: true, publicOnly: true });
    if (reached !== envelope.endpointUrl) {
      void res.body?.cancel().catch(() => {});
      return { region, unreachable: "Probe unreachable" };
    }
    if (res.status === 401 || res.status === 403) {
      invalidateManagedProbeCache(region);
    }
    return await parseProbeResponse(region, res, replySignal);
  } catch (e) {
    if (e instanceof ProbeReplyTooLarge) return { region, unreachable: "Probe response exceeded 16 KiB limit" };
    return { region, unreachable: (e as Error)?.name === "TimeoutError" ? "Probe did not answer in time" : "Probe unreachable" };
  }
}

/** One run of a monitor: what each answering region saw, and the single outcome the state machine works with. */
export type Measured = { out: CheckOutcome; results: RegionResult[]; note?: string };

/** A run that could not be carried out from here at all: nothing is recorded for it. */
const inconclusive = (out: CheckOutcome): Measured => ({ out, results: [] });

/**
 * Fold the answers of several regions into one run. With `minFailing` 0 the run fails when a strict majority of the
 * regions that answered failed; otherwise when at least that many did, never asking for more than the regions that
 * answered (so a region that is down itself cannot keep a real outage from alerting). One region's bad route or outage
 * therefore pages nobody unless the monitor asks for it. Regions that could not be asked are left out: that is our
 * problem, not the target's. `null` when nobody answered. `note` says in a few words how the regions voted.
 */
export function combine(runs: RegionRun[], minFailing = 0): Measured | null {
  const answered = runs.flatMap((r) => ("outcome" in r ? [{ region: r.region, ...r.outcome }] : []));
  if (!answered.length) return null;
  const results: RegionResult[] = answered.map((a) => ({
    region: a.region, ok: a.ok, statusCode: a.statusCode, latencyMs: a.latencyMs,
    dnsMs: a.dnsMs, connectMs: a.connectMs, tlsMs: a.tlsMs, ttfbMs: a.ttfbMs, error: a.error,
  }));
  if (answered.length === 1) {
    const { region: _, ...out } = answered[0];
    return { out, results };
  }
  const failed = answered.filter((a) => !a.ok);
  const needed = minFailing > 0 ? Math.min(minFailing, answered.length) : Math.floor(answered.length / 2) + 1;
  if (failed.length >= needed) {
    const first = failed[0];
    const why = first.error ?? (first.statusCode ? `HTTP ${first.statusCode}` : "Check failed");
    return {
      out: { ok: false, statusCode: first.statusCode, latencyMs: first.latencyMs, error: `Failed from ${failed.length} of ${answered.length} regions (${first.region}: ${why})` },
      results,
      note: `${failed.length} of ${answered.length} regions failed`,
    };
  }
  const lat = answered.filter((a) => a.ok && a.latencyMs != null).map((a) => a.latencyMs!);
  const latencyMs = lat.length ? Math.round(lat.reduce((n, v) => n + v, 0) / lat.length) : undefined;
  const best = answered.find((a) => a.ok)!;
  return {
    out: { ok: true, statusCode: best.statusCode, latencyMs },
    results,
    ...(failed.length ? { note: `${failed.length} of ${answered.length} regions failed, ${needed} needed` } : {}),
  };
}

/**
 * Run a monitor's check from the regions it asks for. A monitor on `auto` (the default) never touches a probe. If no
 * probe answers, the check falls back to this location so a probe outage cannot blind monitoring; if only some answer
 * and their failures fall short of what the monitor's rule asks for, this location confirms first (`needsConfirmation`),
 * so an unreachable or drained probe neither hides an outage nor lets a single region page.
 */
export async function measure(m: Monitor, repo?: Repo, authSecret?: string): Promise<Measured> {
  const regions = effectiveRegions(m);
  if (regions.length === 1 && regions[0] === AUTO) {
    const out = await runCheck(m, repo, authSecret);
    if (out.inconclusive) return inconclusive(out);
    return { out, results: [{ region: AUTO, ok: out.ok, statusCode: out.statusCode, latencyMs: out.latencyMs, dnsMs: out.dnsMs, connectMs: out.connectMs, tlsMs: out.tlsMs, ttfbMs: out.ttfbMs, error: out.error }] };
  }
  const runs = await Promise.all(regions.map((r) => runInRegion(r, m, repo)));
  // a drained region is the operator's choice, not news: it is left out of the log line
  const lost = runs.flatMap((r) => ("unreachable" in r && r.unreachable !== DRAINED ? [`${r.region}: ${r.unreachable}`] : []));
  if (lost.length) console.warn(`probes unavailable for ${m.id}: ${lost.join("; ")}`);
  const combined = combine(runs, m.minRegionsFailing);
  if (combined) {
    if (!needsConfirmation(regions, combined, m.minRegionsFailing)) return combined;
    // one region failing while the others could not vote: this location's own check is one more vote
    const local = await runCheck(m, repo, authSecret);
    return confirmLocally(combined, local.inconclusive ? null : local, regions.length, m.minRegionsFailing);
  }
  const out = await runCheck(m, repo, authSecret);
  if (out.inconclusive) return inconclusive(out);
  return { out, results: [{ region: AUTO, ok: out.ok, statusCode: out.statusCode, latencyMs: out.latencyMs, dnsMs: out.dnsMs, connectMs: out.connectMs, tlsMs: out.tlsMs, ttfbMs: out.ttfbMs, error: out.error }] };
}

/** Failed regions a monitor listing `regions` regions needs to go down: its own number, or a strict majority. */
export function requiredFailures(regions: number, minFailing = 0): number {
  return minFailing > 0 ? Math.min(minFailing, regions) : Math.floor(regions / 2) + 1;
}

/**
 * Does this failing verdict rest on a single region's view only because the monitor's other regions could not vote
 * (unreachable or drained)? `combine` lowers the bar to the regions that answered, so that a broken probe cannot hide a
 * real outage, and two or more regions that agree still alert that way. But one region's bad route must not page a
 * monitor that asked for more than one region to agree: such a verdict is confirmed from this location first. A monitor
 * that lists `auto` already has this location's vote, so nothing is added.
 */
export function needsConfirmation(regions: string[], combined: Measured, minFailing = 0): boolean {
  if (combined.out.ok || regions.length < 2 || regions.includes(AUTO)) return false;
  if (combined.results.length >= regions.length) return false;
  const failed = combined.results.filter((r) => !r.ok).length;
  return failed === 1 && requiredFailures(regions.length, minFailing) > 1;
}

/**
 * Fold this location's check into a verdict `needsConfirmation` did not trust. With its vote added, the run fails when
 * the monitor's rule holds over the regions that answered plus this location (capped like `combine`); otherwise it
 * passes and the failing regions stay recorded. When this location could not check either (`local` null) the verdict
 * stands: an answer from a region is still evidence, and staying blind is worse than an unconfirmed alert.
 */
export function confirmLocally(combined: Measured, local: CheckOutcome | null, configured: number, minFailing = 0): Measured {
  const answered = combined.results.length;
  const failed = combined.results.filter((r) => !r.ok).length;
  const vote = `${failed} of ${answered} regions failed, ${configured - answered} unavailable`;
  if (!local) return { ...combined, note: `${vote}; this location could not confirm` };
  const results: RegionResult[] = [...combined.results, { region: AUTO, ok: local.ok, statusCode: local.statusCode, latencyMs: local.latencyMs, dnsMs: local.dnsMs, connectMs: local.connectMs, tlsMs: local.tlsMs, ttfbMs: local.ttfbMs, error: local.error }];
  const failing = failed + (local.ok ? 0 : 1);
  const needed = minFailing > 0 ? Math.min(minFailing, results.length) : Math.floor(results.length / 2) + 1;
  if (failing >= needed) return { out: combined.out, results, note: `${vote}; confirmed from this location` };
  const lat = results.filter((r) => r.ok && r.latencyMs != null).map((r) => r.latencyMs!);
  return {
    out: { ok: true, statusCode: local.statusCode, latencyMs: lat.length ? Math.round(lat.reduce((n, v) => n + v, 0) / lat.length) : undefined },
    results,
    note: `${vote}; not confirmed from this location`,
  };
}
