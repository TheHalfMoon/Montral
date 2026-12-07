import { createHash, createHmac, sign, timingSafeEqual, verify, type KeyLike } from "node:crypto";
import { AUTO, REGION_ID } from "./regions";
import { decodeManagedProbeNonce, isEd25519Key, validManagedProbeEndpoint } from "./managed-probe-enrollment-grant";

export const MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS = 4 * 60 * 1000;
export const MAX_MANAGED_PROBE_OVERLAP_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 5_000;
const ACTIVATION_DOMAIN = "montral:managed-probe-activation-command:v1";
const ACTIVATION_PROOF_DOMAIN = "montral:managed-probe-activation-proof:v1";
const REVOCATION_DOMAIN = "montral:managed-probe-revocation-command:v1";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Ed25519-signed activation command delivered to a registered HTTPS probe endpoint. */
export interface ManagedProbeActivationCommandClaims {
  version: 1;
  keyId: string;
  commandId: string;
  region: string;
  endpointUrl: string;
  activateVersionId: string;
  retirePreviousVersionId: string | null;
  previousExpiresAtMs: number | null;
  credentialExpiresAtMs: number | null;
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface SignedManagedProbeActivationCommand {
  claims: ManagedProbeActivationCommandClaims;
  signature: string;
}

/** Ed25519-signed revocation or decommission command delivered to a registered HTTPS probe endpoint. */
export interface ManagedProbeRevocationCommandClaims {
  version: 1;
  keyId: string;
  commandId: string;
  region: string;
  endpointUrl: string;
  credentialVersionId: string;
  decommission: boolean;
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface SignedManagedProbeRevocationCommand {
  claims: ManagedProbeRevocationCommandClaims;
  signature: string;
}

function validTimeWindow(issuedAtMs: unknown, expiresAtMs: unknown, nowMs: number): boolean {
  return Number.isSafeInteger(issuedAtMs) && Number.isSafeInteger(expiresAtMs) &&
    (expiresAtMs as number) > (issuedAtMs as number) &&
    (expiresAtMs as number) - (issuedAtMs as number) <= MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS &&
    (issuedAtMs as number) <= nowMs + CLOCK_SKEW_MS && (expiresAtMs as number) > nowMs;
}

function validActivationClaims(value: unknown, nowMs: number): value is ManagedProbeActivationCommandClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claims = value as Record<string, unknown>;
  if (Object.keys(claims).sort().join(",") !== [
    "activateVersionId", "commandId", "credentialExpiresAtMs", "endpointUrl", "expiresAtMs", "issuedAtMs",
    "keyId", "nonce", "previousExpiresAtMs", "region", "retirePreviousVersionId", "version",
  ].join(",")) return false;
  const region = claims.region;
  const issuedAtMs = claims.issuedAtMs as number;
  const retirePrevious = claims.retirePreviousVersionId;
  const previousExpiresAtMs = claims.previousExpiresAtMs;
  const credentialExpiresAtMs = claims.credentialExpiresAtMs;
  const nonce = decodeManagedProbeNonce(claims.nonce);
  try {
    if (claims.version !== 1 || typeof claims.keyId !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(claims.keyId)) return false;
    if (typeof region !== "string" || region === AUTO || !REGION_ID.test(region)) return false;
    if (!UUID_V4.test(String(claims.commandId)) || !UUID_V4.test(String(claims.activateVersionId))) return false;
    if (!validManagedProbeEndpoint(region, claims.endpointUrl)) return false;
    if (!validTimeWindow(claims.issuedAtMs, claims.expiresAtMs, nowMs) || nonce === null) return false;
    if (retirePrevious === null) {
      if (previousExpiresAtMs !== null) return false;
    } else {
      if (typeof retirePrevious !== "string" || !UUID_V4.test(retirePrevious) || retirePrevious === claims.activateVersionId) return false;
      if (previousExpiresAtMs !== null) {
        if (typeof previousExpiresAtMs !== "number" || !Number.isSafeInteger(previousExpiresAtMs) ||
            previousExpiresAtMs <= issuedAtMs || previousExpiresAtMs - issuedAtMs > MAX_MANAGED_PROBE_OVERLAP_MS) return false;
      }
    }
    if (credentialExpiresAtMs !== null &&
        (typeof credentialExpiresAtMs !== "number" || !Number.isSafeInteger(credentialExpiresAtMs) || credentialExpiresAtMs <= issuedAtMs)) {
      return false;
    }
    return true;
  } finally {
    nonce?.fill(0);
  }
}

function validRevocationClaims(value: unknown, nowMs: number): value is ManagedProbeRevocationCommandClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claims = value as Record<string, unknown>;
  if (Object.keys(claims).sort().join(",") !== [
    "commandId", "credentialVersionId", "decommission", "endpointUrl", "expiresAtMs", "issuedAtMs",
    "keyId", "nonce", "region", "version",
  ].join(",")) return false;
  const region = claims.region;
  const nonce = decodeManagedProbeNonce(claims.nonce);
  try {
    if (claims.version !== 1 || typeof claims.keyId !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(claims.keyId)) return false;
    if (typeof region !== "string" || region === AUTO || !REGION_ID.test(region)) return false;
    if (!UUID_V4.test(String(claims.commandId)) || typeof claims.decommission !== "boolean") return false;
    if (claims.credentialVersionId !== "*" && (claims.decommission || !UUID_V4.test(String(claims.credentialVersionId)))) return false;
    if (!validManagedProbeEndpoint(region, claims.endpointUrl)) return false;
    return validTimeWindow(claims.issuedAtMs, claims.expiresAtMs, nowMs) && nonce !== null;
  } finally {
    nonce?.fill(0);
  }
}

function canonicalActivation(claims: ManagedProbeActivationCommandClaims): Buffer {
  return Buffer.from(JSON.stringify([
    ACTIVATION_DOMAIN, claims.version, claims.keyId, claims.commandId, claims.region, claims.endpointUrl,
    claims.activateVersionId, claims.retirePreviousVersionId, claims.previousExpiresAtMs,
    claims.credentialExpiresAtMs, claims.nonce, claims.issuedAtMs, claims.expiresAtMs,
  ]), "utf8");
}

function canonicalRevocation(claims: ManagedProbeRevocationCommandClaims): Buffer {
  return Buffer.from(JSON.stringify([
    REVOCATION_DOMAIN, claims.version, claims.keyId, claims.commandId, claims.region, claims.endpointUrl,
    claims.credentialVersionId, claims.decommission, claims.nonce, claims.issuedAtMs, claims.expiresAtMs,
  ]), "utf8");
}

function signEd25519Envelope(transcript: Buffer, privateKey: KeyLike): string {
  try {
    return sign(null, transcript, privateKey).toString("base64url");
  } catch {
    throw new Error("Managed probe lifecycle command is unavailable");
  } finally {
    transcript.fill(0);
  }
}

function verifySignatureValue(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value)) return null;
  const signature = Buffer.from(value, "base64url");
  if (signature.byteLength !== 64 || signature.toString("base64url") !== value) {
    signature.fill(0);
    return null;
  }
  return signature;
}

function commandBindingFromTranscript(transcript: Buffer, signatureValue: unknown): Buffer {
  const signature = verifySignatureValue(signatureValue);
  if (!signature) {
    transcript.fill(0);
    throw new Error("Managed probe lifecycle command is invalid");
  }
  try {
    return createHash("sha256").update(transcript).update(signature).digest();
  } finally {
    transcript.fill(0);
    signature.fill(0);
  }
}

/** Sign an activation command authorizing a probe to switch to `activateVersionId`. */
export function signManagedProbeActivationCommand(
  claims: ManagedProbeActivationCommandClaims,
  privateKey: KeyLike,
  nowMs = Date.now(),
): SignedManagedProbeActivationCommand {
  if (!validActivationClaims(claims, nowMs) || !isEd25519Key(privateKey, "private")) {
    throw new Error("Managed probe activation command is invalid");
  }
  return { claims: { ...claims }, signature: signEd25519Envelope(canonicalActivation(claims), privateKey) };
}

/** Verify a pinned API Ed25519 signature over activation claims before applying them on the probe. */
export function verifyManagedProbeActivationCommand(
  value: unknown,
  publicKeys: ReadonlyMap<string, KeyLike>,
  nowMs = Date.now(),
): ManagedProbeActivationCommandClaims | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).sort().join(",") !== "claims,signature" || !validActivationClaims(envelope.claims, nowMs)) return null;
  const signature = verifySignatureValue(envelope.signature);
  if (!signature) return null;
  const key = publicKeys.get(envelope.claims.keyId);
  if (!key || !isEd25519Key(key, "public")) { signature.fill(0); return null; }
  const transcript = canonicalActivation(envelope.claims);
  try {
    return verify(null, transcript, key, signature) ? { ...envelope.claims } : null;
  } catch {
    return null;
  } finally {
    transcript.fill(0);
    signature.fill(0);
  }
}

export function managedProbeActivationCommandBinding(claims: ManagedProbeActivationCommandClaims, signatureValue: unknown): Buffer {
  if (!claims || !UUID_V4.test(claims.commandId) || !UUID_V4.test(claims.activateVersionId)) {
    throw new Error("Managed probe activation command is invalid");
  }
  return commandBindingFromTranscript(canonicalActivation(claims), signatureValue);
}

function canonicalActivationProof(claims: ManagedProbeActivationCommandClaims, requestBody: Uint8Array): Buffer {
  const digest = createHash("sha256").update(requestBody).digest("base64url");
  return Buffer.from(JSON.stringify([
    ACTIVATION_PROOF_DOMAIN, claims.version, "POST", `/api/probe/${claims.region}/activate`,
    claims.keyId, claims.commandId, claims.region, claims.endpointUrl, claims.activateVersionId,
    claims.retirePreviousVersionId, claims.previousExpiresAtMs, claims.credentialExpiresAtMs,
    claims.nonce, claims.issuedAtMs, claims.expiresAtMs, digest,
  ]), "utf8");
}

/** Bind probe activation acknowledgment to possession of the newly activated credential bytes. */
export function createManagedProbeActivationProof(
  claims: ManagedProbeActivationCommandClaims,
  requestBody: Uint8Array,
  credential: Uint8Array,
): string {
  if (!(requestBody instanceof Uint8Array) || requestBody.byteLength > 16 * 1024 ||
      !(credential instanceof Uint8Array) || credential.byteLength !== 32) {
    throw new Error("Managed probe activation proof is invalid");
  }
  const transcript = canonicalActivationProof(claims, requestBody);
  try {
    return createHmac("sha256", credential).update(transcript).digest("base64url");
  } finally {
    transcript.fill(0);
  }
}

export function verifyManagedProbeActivationProof(
  claims: ManagedProbeActivationCommandClaims,
  requestBody: Uint8Array,
  credential: Uint8Array,
  proof: unknown,
): boolean {
  if (typeof proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
      !(credential instanceof Uint8Array) || credential.byteLength !== 32 ||
      !(requestBody instanceof Uint8Array) || requestBody.byteLength > 16 * 1024) return false;
  const supplied = Buffer.from(proof, "base64url");
  if (supplied.byteLength !== 32 || supplied.toString("base64url") !== proof) return false;
  const transcript = canonicalActivationProof(claims, requestBody);
  try {
    const expected = createHmac("sha256", credential).update(transcript).digest();
    try { return timingSafeEqual(expected, supplied); } finally { expected.fill(0); }
  } catch {
    return false;
  } finally {
    transcript.fill(0);
    supplied.fill(0);
  }
}

/** Sign a revocation/decommission command for remote probe invalidation. */
export function signManagedProbeRevocationCommand(
  claims: ManagedProbeRevocationCommandClaims,
  privateKey: KeyLike,
  nowMs = Date.now(),
): SignedManagedProbeRevocationCommand {
  if (!validRevocationClaims(claims, nowMs) || !isEd25519Key(privateKey, "private")) {
    throw new Error("Managed probe revocation command is invalid");
  }
  return { claims: { ...claims }, signature: signEd25519Envelope(canonicalRevocation(claims), privateKey) };
}

/** Verify a pinned API Ed25519 signature over revocation/decommission claims. */
export function verifyManagedProbeRevocationCommand(
  value: unknown,
  publicKeys: ReadonlyMap<string, KeyLike>,
  nowMs = Date.now(),
): ManagedProbeRevocationCommandClaims | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).sort().join(",") !== "claims,signature" || !validRevocationClaims(envelope.claims, nowMs)) return null;
  const signature = verifySignatureValue(envelope.signature);
  if (!signature) return null;
  const key = publicKeys.get(envelope.claims.keyId);
  if (!key || !isEd25519Key(key, "public")) { signature.fill(0); return null; }
  const transcript = canonicalRevocation(envelope.claims);
  try {
    return verify(null, transcript, key, signature) ? { ...envelope.claims } : null;
  } catch {
    return null;
  } finally {
    transcript.fill(0);
    signature.fill(0);
  }
}

export function managedProbeRevocationCommandBinding(claims: ManagedProbeRevocationCommandClaims, signatureValue: unknown): Buffer {
  if (!claims || !UUID_V4.test(claims.commandId)) {
    throw new Error("Managed probe revocation command is invalid");
  }
  return commandBindingFromTranscript(canonicalRevocation(claims), signatureValue);
}
