/**
 * Request signing between the scheduler and a remote probe (apps/probe). Only Web Crypto, so the same file runs on
 * Workers, Node and Vercel. A probe is an HTTP endpoint that makes requests on demand: without a signature it would be
 * an open proxy, so every request carries an HMAC of its timestamp and body under a shared secret.
 */

const encoder = new TextEncoder();

/** How far a request's timestamp may be from the probe's clock, in seconds. */
export const MAX_SKEW_SEC = 60;
export const TIMESTAMP_HEADER = "x-montral-timestamp";
export const SIGNATURE_HEADER = "x-montral-signature";
export const PROTOCOL_VERSION_HEADER = "x-montral-protocol-version";
export const PROTOCOL_VERSION_V2 = "2";
export const KEY_VERSION_HEADER = "x-montral-key-version";
export const REGION_HEADER = "x-montral-region";
export const NONCE_HEADER = "x-montral-nonce";
export const PROBE_VALIDATION_TYPE = "probe-credential-proof-v1";
export const PROBE_VALIDATION_RESPONSE_TYPE = "probe-credential-proof-response-v1";
const V2_DOMAIN = "montral:probe-check:v2";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V2_NONCE = /^[A-Za-z0-9_-]{22,128}$/;

/** The response proof is bound to a fresh challenge, claimed region and advertised capabilities. */
export function probeCredentialProofBody(region: string | null, challenge: string, capabilities: readonly string[]): string {
  return JSON.stringify({ type: PROBE_VALIDATION_RESPONSE_TYPE, region, challenge, capabilities });
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(secret: string, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(message));
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>`. */
export async function signProbe(secret: string, timestampSec: number, body: string): Promise<string> {
  return hex(await hmac(secret, `${timestampSec}.${body}`));
}

/** Constant-time comparison of two equal-purpose hex strings. */
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Does `signature` match this body and a timestamp within the allowed skew? */
export async function verifyProbe(secret: string, o: { timestamp: string | null; signature: string | null; body: string; nowSec?: number }): Promise<boolean> {
  if (!secret || !o.timestamp || !o.signature || !/^\d{1,12}$/.test(o.timestamp)) return false;
  const ts = Number(o.timestamp);
  const now = o.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > MAX_SKEW_SEC) return false;
  return same(await signProbe(secret, ts, o.body), o.signature.toLowerCase());
}

/**
 * Probe-side rotation overlap only. The API always signs with its single current PROBE_SECRET.
 * A probe accepting the previous secret lets operators upgrade every probe first and then
 * change the API signing secret without a synchronized outage. It never enables a probe
 * whose primary secret is missing. The previous key also requires a strict UTC expiry;
 * remove it after cutover even if the expiry has not been reached.
 */
export async function verifyProbeWithRotation(
  currentSecret: string | undefined,
  previousSecret: string | undefined,
  previousExpiresAt: string | undefined,
  request: Parameters<typeof verifyProbe>[1],
): Promise<boolean> {
  if (!currentSecret) return false;
  if (await verifyProbe(currentSecret, request)) return true;
  // Never accept an older key indefinitely. Operators must provide an unambiguous UTC
  // expiry timestamp for the rollover; missing, malformed or elapsed windows fail closed.
  if (!previousSecret || previousSecret === currentSecret
    || !previousExpiresAt || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(previousExpiresAt)) return false;
  const expiresMs = Date.parse(previousExpiresAt);
  const nowMs = (request.nowSec ?? Math.floor(Date.now() / 1000)) * 1000;
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs
    || new Date(expiresMs).toISOString().replace(/\.000Z$/, "Z") !== previousExpiresAt) return false;
  return verifyProbe(previousSecret, request);
}

async function hmacBytes(secret: Uint8Array, message: string): Promise<ArrayBuffer> {
  const raw = new Uint8Array(secret.byteLength);
  raw.set(secret);
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  } finally {
    raw.fill(0);
  }
}

async function sha256Hex(body: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
}

export function probeV2Transcript(input: {
  method: string;
  path: string;
  bodySha256: string;
  region: string;
  keyVersion: string;
  timestampSec: number;
  nonce: string;
}): string {
  return JSON.stringify([
    V2_DOMAIN,
    input.method,
    input.path,
    input.bodySha256,
    input.region,
    input.keyVersion,
    input.timestampSec,
    input.nonce,
  ]);
}

export const PROBE_V2_UUID_V4 = UUID_V4;
export const PROBE_V2_NONCE = V2_NONCE;

/** Sign a v2 probe request bound to method, path, body digest, region, exact credential version, timestamp, and nonce. */
export async function signProbeV2(
  credential: Uint8Array,
  input: { method: string; path: string; body: string; region: string; keyVersion: string; timestampSec: number; nonce: string },
): Promise<string> {
  if (!(credential instanceof Uint8Array) || credential.byteLength !== 32) throw new Error("Invalid managed probe credential");
  if (!UUID_V4.test(input.keyVersion) || !V2_NONCE.test(input.nonce) || !input.region || !input.path.startsWith("/")) {
    throw new Error("Invalid v2 probe signature parameters");
  }
  const transcript = probeV2Transcript({
    method: input.method.toUpperCase(),
    path: input.path,
    bodySha256: await sha256Hex(input.body),
    region: input.region,
    keyVersion: input.keyVersion,
    timestampSec: input.timestampSec,
    nonce: input.nonce,
  });
  return hex(await hmacBytes(credential, transcript));
}

/** Verify a v2 probe signature against an exact 32-byte managed credential version and skew bound. */
export async function verifyProbeV2(
  credential: Uint8Array,
  input: {
    method: string;
    path: string;
    body: string;
    region: string | null;
    keyVersion: string | null;
    timestamp: string | null;
    nonce: string | null;
    signature: string | null;
    nowSec?: number;
  },
): Promise<boolean> {
  if (!(credential instanceof Uint8Array) || credential.byteLength !== 32) return false;
  if (!input.region || !input.keyVersion || !UUID_V4.test(input.keyVersion) ||
      !input.timestamp || !/^\d{1,12}$/.test(input.timestamp) ||
      !input.nonce || !V2_NONCE.test(input.nonce) ||
      !input.signature || !/^[0-9a-f]{64}$/i.test(input.signature) ||
      !input.path.startsWith("/")) {
    return false;
  }
  const ts = Number(input.timestamp);
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > MAX_SKEW_SEC) return false;
  const transcript = probeV2Transcript({
    method: input.method.toUpperCase(),
    path: input.path,
    bodySha256: await sha256Hex(input.body),
    region: input.region,
    keyVersion: input.keyVersion,
    timestampSec: ts,
    nonce: input.nonce,
  });
  return same(hex(await hmacBytes(credential, transcript)), input.signature.toLowerCase());
}

/** Bounded in-memory replay window for v2 probe request nonces; only record nonces after signature verification succeeds. */
export class NonceReplayCache {
  private readonly entries = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000, private readonly windowSec = MAX_SKEW_SEC * 2) {}

  private prune(nowSec: number) {
    for (const [key, seenAt] of this.entries) {
      if (nowSec - seenAt > this.windowSec) this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(region: string, keyVersion: string, nonce: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
    const key = `${region}\0${keyVersion}\0${nonce}`;
    const seenAt = this.entries.get(key);
    if (seenAt === undefined) return false;
    if (nowSec - seenAt > this.windowSec) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  record(region: string, keyVersion: string, nonce: string, nowSec = Math.floor(Date.now() / 1000)): void {
    this.prune(nowSec);
    this.entries.set(`${region}\0${keyVersion}\0${nonce}`, nowSec);
  }
}
