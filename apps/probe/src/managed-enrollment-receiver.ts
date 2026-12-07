import { timingSafeEqual, type KeyLike } from "node:crypto";
import {
  createManagedProbeEnrollmentProof,
  managedProbeEnrollmentGrantBinding,
  verifyManagedProbeEnrollmentGrant,
} from "../../api/src/managed-probe-enrollment-grant";
import {
  createManagedProbeActivationProof,
  managedProbeActivationCommandBinding,
  managedProbeRevocationCommandBinding,
  verifyManagedProbeActivationCommand,
  verifyManagedProbeRevocationCommand,
} from "../../api/src/managed-probe-lifecycle-protocol";
import type { ManagedProbeCredentialStore } from "./managed-credential-store";

const MAX_ENROLLMENT_BODY_BYTES = 8 * 1024;
const NO_STORE_HEADERS = { "cache-control": "no-store", "content-type": "application/json" };

export interface ManagedProbeEnrollmentReceiverConfig {
  region: string;
  endpointUrl: string;
  /** API Ed25519 verification keys pinned out-of-band by the probe operator. */
  apiPublicKeys: ReadonlyMap<string, KeyLike>;
  credentialStore: ManagedProbeCredentialStore;
}

const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: NO_STORE_HEADERS });

async function readLimitedBody(req: Request, limit: number): Promise<Buffer | null> {
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^(0|[1-9][0-9]*)$/.test(contentLength) || Number(contentLength) > limit) return null;
  }
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      total += value.byteLength;
      if (total > limit) return null;
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function decodeCredential(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const credential = Buffer.from(value, "base64url");
  if (credential.byteLength !== 32 || credential.toString("base64url") !== value) {
    credential.fill(0);
    return null;
  }
  return credential;
}

async function validateJsonPostRequest(
  req: Request,
  expectedPath: string,
  encryptedTransport: boolean,
): Promise<{ body: Buffer } | { error: Response }> {
  if (!encryptedTransport) return { error: response(426, { error: "Managed probe control requires verified HTTPS" }) };
  if (req.method !== "POST") return { error: response(405, { error: "Managed probe control requires POST" }) };
  const url = new URL(req.url);
  if (url.search || url.hash || url.pathname !== expectedPath) {
    return { error: response(404, { error: "Managed probe endpoint unavailable" }) };
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "")) {
    return { error: response(415, { error: "Request content type is not supported" }) };
  }
  if (req.headers.has("content-encoding")) return { error: response(415, { error: "Request encoding is not supported" }) };
  const body = await readLimitedBody(req, MAX_ENROLLMENT_BODY_BYTES);
  if (!body) return { error: response(413, { error: "Request too large or unreadable" }) };
  return { body };
}

/**
 * Receive a signed, synthetic enrollment request. This handler is not mounted by the default probe startup;
 * callers must explicitly inject a store and pinned API keys. The HTTP caller must require verified HTTPS.
 */
export async function handleManagedProbeEnrollment(
  req: Request,
  config: ManagedProbeEnrollmentReceiverConfig,
  encryptedTransport: boolean,
): Promise<Response> {
  let body: Buffer | undefined;
  let credential: Buffer | undefined;
  try {
    const validated = await validateJsonPostRequest(req, `/api/probe/${config.region}/enroll`, encryptedTransport);
    if ("error" in validated) return validated.error;
    body = validated.body;

    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
    catch { return response(400, { error: "Enrollment request is invalid" }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        Object.keys(parsed).sort().join(",") !== "credential,grant") {
      return response(400, { error: "Enrollment request is invalid" });
    }
    const envelope = parsed as { grant: unknown; credential: unknown };
    const claims = verifyManagedProbeEnrollmentGrant(envelope.grant, config.apiPublicKeys);
    if (!claims || claims.region !== config.region || claims.endpointUrl !== config.endpointUrl ||
        claims.purpose !== "probe-hmac-signing") return response(401, { error: "Enrollment authorization is invalid" });
    credential = decodeCredential(envelope.credential) ?? undefined;
    if (!credential) return response(400, { error: "Enrollment credential is invalid" });

    const grant = envelope.grant as { signature: string };
    const grantBinding = managedProbeEnrollmentGrantBinding(claims, grant.signature);
    let staged: Awaited<ReturnType<typeof config.credentialStore.stagePreparedCredential>>;
    try {
      staged = await config.credentialStore.stagePreparedCredential({
        versionId: claims.credentialVersionId,
        grantId: claims.grantId,
        grantBinding,
        credential,
      });
    } finally {
      grantBinding.fill(0);
    }
    if (staged !== "prepared" && staged !== "grant_replay") return response(409, { error: "Probe credential state conflicts with enrollment" });

    const proof = await config.credentialStore.withPreparedCredential(claims.credentialVersionId, (stored) => {
      if (stored.byteLength !== credential!.byteLength || !timingSafeEqual(stored, credential!)) return null;
      return createManagedProbeEnrollmentProof(claims, body!, stored);
    });
    if (!proof) return response(409, { error: "Probe credential could not be verified after persistence" });
    return response(200, { grantId: claims.grantId, credentialVersionId: claims.credentialVersionId, proof });
  } catch {
    return response(503, { error: "Managed probe enrollment is unavailable" });
  } finally {
    credential?.fill(0);
    body?.fill(0);
  }
}

/** Promote an enrolled prepared credential to active runtime signing state with optional <= 15m prior rotation overlap. */
export async function handleManagedProbeActivation(
  req: Request,
  config: ManagedProbeEnrollmentReceiverConfig,
  encryptedTransport: boolean,
): Promise<Response> {
  let body: Buffer | undefined;
  try {
    const validated = await validateJsonPostRequest(req, `/api/probe/${config.region}/activate`, encryptedTransport);
    if ("error" in validated) return validated.error;
    body = validated.body;

    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
    catch { return response(400, { error: "Activation request is invalid" }); }
    const claims = verifyManagedProbeActivationCommand(parsed, config.apiPublicKeys);
    if (!claims || claims.region !== config.region || claims.endpointUrl !== config.endpointUrl) {
      return response(401, { error: "Activation authorization is invalid" });
    }

    const command = parsed as { signature: string };
    const commandBinding = managedProbeActivationCommandBinding(claims, command.signature);
    let outcome: ReturnType<typeof config.credentialStore.activatePreparedCredential>;
    try {
      outcome = config.credentialStore.activatePreparedCredential({
        versionId: claims.activateVersionId,
        commandId: claims.commandId,
        commandBinding,
        retirePreviousVersionId: claims.retirePreviousVersionId,
        previousExpiresAtMs: claims.previousExpiresAtMs,
        credentialExpiresAtMs: claims.credentialExpiresAtMs,
      });
    } finally {
      commandBinding.fill(0);
    }
    if (outcome !== "activated" && outcome !== "command_replay") {
      return response(409, { error: "Probe credential state conflicts with activation" });
    }

    const proof = await config.credentialStore.withSigningCredential(claims.activateVersionId, Date.now(), (stored) => (
      createManagedProbeActivationProof(claims, body!, stored)
    ));
    if (!proof) return response(409, { error: "Probe credential could not be verified after activation" });
    return response(200, { commandId: claims.commandId, region: claims.region, credentialVersionId: claims.activateVersionId, proof });
  } catch {
    return response(503, { error: "Managed probe activation is unavailable" });
  } finally {
    body?.fill(0);
  }
}

/** Immediately invalidate one credential version or all credentials / decommission this managed probe store. */
export async function handleManagedProbeRevocation(
  req: Request,
  config: ManagedProbeEnrollmentReceiverConfig,
  encryptedTransport: boolean,
): Promise<Response> {
  let body: Buffer | undefined;
  try {
    const validated = await validateJsonPostRequest(req, `/api/probe/${config.region}/revoke`, encryptedTransport);
    if ("error" in validated) return validated.error;
    body = validated.body;

    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
    catch { return response(400, { error: "Revocation request is invalid" }); }
    const claims = verifyManagedProbeRevocationCommand(parsed, config.apiPublicKeys);
    if (!claims || claims.region !== config.region || claims.endpointUrl !== config.endpointUrl) {
      return response(401, { error: "Revocation authorization is invalid" });
    }

    const command = parsed as { signature: string };
    const commandBinding = managedProbeRevocationCommandBinding(claims, command.signature);
    let outcome: ReturnType<typeof config.credentialStore.revokeCredential>;
    try {
      outcome = config.credentialStore.revokeCredential({
        versionId: claims.credentialVersionId,
        commandId: claims.commandId,
        commandBinding,
        decommission: claims.decommission,
      });
    } finally {
      commandBinding.fill(0);
    }
    if (outcome === "command_conflict") {
      return response(409, { error: "Probe revocation command conflicts with a previous command" });
    }
    return response(200, {
      commandId: claims.commandId,
      region: claims.region,
      credentialVersionId: claims.credentialVersionId,
      outcome,
    });
  } catch {
    return response(503, { error: "Managed probe revocation is unavailable" });
  } finally {
    body?.fill(0);
  }
}
