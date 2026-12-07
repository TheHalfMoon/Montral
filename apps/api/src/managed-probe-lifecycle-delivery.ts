import { createPublicKey, randomBytes, randomUUID, type KeyLike } from "node:crypto";
import type { ManagedProbeRevocationOutboxEntry, Repo } from "@montral/repo";
import { guardedFetch, readCapped } from "./netguard";
import { withVerifiedManagedProbeCredential } from "./managed-probe-credential-access";
import type { ManagedProbeKekProvider } from "./managed-probe-kek-provider";
import {
  MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS,
  MAX_MANAGED_PROBE_OVERLAP_MS,
  signManagedProbeActivationCommand,
  signManagedProbeRevocationCommand,
  verifyManagedProbeActivationCommand,
  verifyManagedProbeActivationProof,
  type SignedManagedProbeActivationCommand,
} from "./managed-probe-lifecycle-protocol";

const DELIVERY_TIMEOUT_MS = 8_000;
const MAX_CONTROL_REQUEST_BYTES = 8_192;
const MAX_CONTROL_RESPONSE_BYTES = 4_096;

export type ManagedProbeActivationDeliveryOutcome =
  | {
      outcome: "activated";
      previousVersionId: string | null;
      previousState: "retiring" | "revoked" | null;
      previousRetiringUntil: Date | null;
      activatedAt: Date;
      expiresAt: Date | null;
    }
  | { outcome: "already_active"; activatedAt: Date; expiresAt: Date | null }
  | { outcome: "unavailable" | "retryable" | "invalid_overlap" | "invalid_expiry" };

/**
 * Deliver a signed activation command to the registered HTTPS probe endpoint, verify the probe's HMAC possession proof
 * using the verified credential, and only then commit activation + prior credential retirement in PostgreSQL.
 */
export async function deliverManagedProbeActivation(input: {
  repo: Pick<
    Repo,
    | "managedProbeRegistrationForEnrollment"
    | "managedProbeCredentialState"
    | "managedProbeActiveCredentialVersion"
    | "verifiedManagedProbeCredentialEnvelope"
    | "issueOrReuseManagedProbeActivationGrant"
    | "activateManagedProbeCredential"
  >;
  region: string;
  versionId: string;
  operatorId: string;
  keyId: string;
  signingKey: KeyLike;
  kekProvider: ManagedProbeKekProvider;
  overlapMs?: number;
  expiresAt?: Date | null;
}): Promise<ManagedProbeActivationDeliveryOutcome> {
  const overlapMs = input.overlapMs ?? 0;
  if (!Number.isSafeInteger(overlapMs) || overlapMs < 0 || overlapMs > MAX_MANAGED_PROBE_OVERLAP_MS) {
    return { outcome: "invalid_overlap" };
  }
  if (input.expiresAt !== undefined && input.expiresAt !== null &&
      (!Number.isFinite(input.expiresAt.getTime()) || input.expiresAt.getTime() <= Date.now())) {
    return { outcome: "invalid_expiry" };
  }

  let requestBody: Buffer | undefined;
  try {
    const registration = await input.repo.managedProbeRegistrationForEnrollment?.(input.region) ?? null;
    if (!registration) return { outcome: "unavailable" };

    const state = await input.repo.managedProbeCredentialState?.(input.region, input.versionId);
    if (state === "active") {
      const current = await input.repo.managedProbeActiveCredentialVersion?.(input.region);
      if (current && current.versionId === input.versionId) {
        return {
          outcome: "already_active",
          activatedAt: current.activatedAt,
          expiresAt: current.expiresAt,
        };
      }
      return { outcome: "unavailable" };
    }
    if (state !== "verified") return { outcome: "unavailable" };

    const priorActive = await input.repo.managedProbeActiveCredentialVersion?.(input.region) ?? null;
    const retirePreviousVersionId =
      priorActive && priorActive.state === "active" && priorActive.versionId !== input.versionId
        ? priorActive.versionId
        : null;

    const issuedAtMs = Date.now();
    const expiresAtMs = issuedAtMs + MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS;
    const previousExpiresAtMs = retirePreviousVersionId && overlapMs > 0 ? issuedAtMs + overlapMs : null;
    const credentialExpiresAtMs = input.expiresAt ? input.expiresAt.getTime() : null;
    const initialCommandId = randomUUID();
    const nonce = randomBytes(32).toString("base64url");
    let signedCommand = signManagedProbeActivationCommand({
      version: 1,
      keyId: input.keyId,
      commandId: initialCommandId,
      region: input.region,
      endpointUrl: registration.endpointUrl,
      activateVersionId: input.versionId,
      retirePreviousVersionId,
      previousExpiresAtMs,
      credentialExpiresAtMs,
      nonce,
      issuedAtMs,
      expiresAtMs,
    }, input.signingKey, issuedAtMs);

    if (input.repo.issueOrReuseManagedProbeActivationGrant) {
      const persisted = await input.repo.issueOrReuseManagedProbeActivationGrant({
        id: initialCommandId,
        region: input.region,
        versionId: input.versionId,
        endpointUrl: registration.endpointUrl,
        retirePreviousVersionId,
        overlapMs,
        credentialExpiresAt: input.expiresAt ?? null,
        signedEnvelope: signedCommand,
        expiresAt: new Date(expiresAtMs),
        operatorId: input.operatorId,
      });
      if (persisted.status === "already_active") {
        return { outcome: "already_active", activatedAt: persisted.activatedAt, expiresAt: persisted.expiresAt };
      }
      if (persisted.status !== "issued" && persisted.status !== "reused") {
        return { outcome: persisted.status };
      }
      if (persisted.status === "reused") {
        const envelope = persisted.grant.signedEnvelope as SignedManagedProbeActivationCommand;
        const verifiedClaims = verifyManagedProbeActivationCommand(envelope, new Map([[input.keyId, createPublicKey(input.signingKey)]]));
        if (!verifiedClaims || verifiedClaims.commandId !== persisted.grant.id ||
            verifiedClaims.region !== input.region || verifiedClaims.activateVersionId !== input.versionId) {
          return { outcome: "retryable" };
        }
        signedCommand = envelope;
      }
    }

    const activeCommandId = signedCommand.claims.commandId;
    const activeOverlapMs =
      signedCommand.claims.retirePreviousVersionId && signedCommand.claims.previousExpiresAtMs !== null
        ? Math.max(0, Math.min(MAX_MANAGED_PROBE_OVERLAP_MS, signedCommand.claims.previousExpiresAtMs - signedCommand.claims.issuedAtMs))
        : 0;
    const activeExpiresAt = signedCommand.claims.credentialExpiresAtMs !== null
      ? new Date(signedCommand.claims.credentialExpiresAtMs)
      : input.expiresAt;

    const bodyCopy = Buffer.from(JSON.stringify(signedCommand), "utf8");
    requestBody = bodyCopy;
    if (bodyCopy.byteLength > MAX_CONTROL_REQUEST_BYTES) return { outcome: "unavailable" };

    const targetUrl = `${registration.endpointUrl}/activate`;
    const proofOk = await withVerifiedManagedProbeCredential(
      input.repo,
      input.region,
      input.versionId,
      input.kekProvider,
      async (credential) => {
        const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
        const { res, url: reached } = await guardedFetch(targetUrl, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: new Uint8Array(bodyCopy),
          signal,
          cache: "no-store",
        }, { follow: false, protectBody: true, publicOnly: true });
        const text = await readCapped(res, MAX_CONTROL_RESPONSE_BYTES, signal);
        if (reached !== targetUrl || res.status !== 200) return false;
        let parsed: unknown;
        try { parsed = JSON.parse(text) as unknown; } catch { return false; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
            Object.keys(parsed).sort().join(",") !== "commandId,credentialVersionId,proof,region") {
          return false;
        }
        const ack = parsed as Record<string, unknown>;
        return ack.commandId === activeCommandId && ack.region === input.region && ack.credentialVersionId === input.versionId &&
          verifyManagedProbeActivationProof(signedCommand.claims, bodyCopy, credential, ack.proof);
      },
    );
    if (!proofOk) return { outcome: "retryable" };

    const committed = await input.repo.activateManagedProbeCredential?.({
      region: input.region,
      versionId: input.versionId,
      operatorId: input.operatorId,
      overlapMs: activeOverlapMs,
      expiresAt: activeExpiresAt,
      commandId: activeCommandId,
    });
    if (!committed) return { outcome: "unavailable" };
    return committed;
  } catch {
    return { outcome: "retryable" };
  } finally {
    requestBody?.fill(0);
  }
}

/** Deliver one pending revocation/decommission command to the probe endpoint and acknowledge it in PostgreSQL on confirmation. */
export async function deliverManagedProbeRevocation(input: {
  repo: Pick<Repo, "recordManagedProbeRevocationAttempt" | "ackManagedProbeRevocation">;
  entry: ManagedProbeRevocationOutboxEntry;
  keyId: string;
  signingKey: KeyLike;
}): Promise<"acked" | "retryable"> {
  let body: Buffer | undefined;
  try {
    await input.repo.recordManagedProbeRevocationAttempt?.(input.entry.id);
    const issuedAtMs = Date.now();
    const commandId = randomUUID();
    const credentialVersionId = input.entry.versionId ?? "*";
    const decommission = input.entry.versionId === null;
    const signed = signManagedProbeRevocationCommand({
      version: 1,
      keyId: input.keyId,
      commandId,
      region: input.entry.region,
      endpointUrl: input.entry.endpointUrl,
      credentialVersionId,
      decommission,
      nonce: randomBytes(32).toString("base64url"),
      issuedAtMs,
      expiresAtMs: issuedAtMs + MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS,
    }, input.signingKey, issuedAtMs);

    const encodedBody = Buffer.from(JSON.stringify(signed), "utf8");
    body = encodedBody;
    const targetUrl = `${input.entry.endpointUrl}/revoke`;
    const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
    const { res, url: reached } = await guardedFetch(targetUrl, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: new Uint8Array(encodedBody),
      signal,
      cache: "no-store",
    }, { follow: false, protectBody: true, publicOnly: true });
    const text = await readCapped(res, MAX_CONTROL_RESPONSE_BYTES, signal);
    if (reached !== targetUrl || res.status !== 200) return "retryable";

    let parsed: unknown;
    try { parsed = JSON.parse(text) as unknown; } catch { return "retryable"; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        Object.keys(parsed).sort().join(",") !== "commandId,credentialVersionId,outcome,region") {
      return "retryable";
    }
    const ack = parsed as Record<string, unknown>;
    if (ack.commandId !== commandId || ack.region !== input.entry.region || ack.credentialVersionId !== credentialVersionId) {
      return "retryable";
    }
    if (ack.outcome !== "revoked" && ack.outcome !== "unchanged" && ack.outcome !== "command_replay") {
      return "retryable";
    }

    const saved = await input.repo.ackManagedProbeRevocation?.({
      outboxId: input.entry.id,
      region: input.entry.region,
      versionId: input.entry.versionId,
      actorId: "probe-revocation-sync",
    });
    return saved === "acked" ? "acked" : "retryable";
  } catch {
    return "retryable";
  } finally {
    body?.fill(0);
  }
}

/** Flush pending revocation outbox rows (across a single region or globally), preserving unconfirmed items for retry. */
export async function flushPendingManagedProbeRevocations(input: {
  repo: Pick<Repo, "pendingManagedProbeRevocations" | "recordManagedProbeRevocationAttempt" | "ackManagedProbeRevocation">;
  region?: string;
  limit?: number;
  keyId: string;
  signingKey: KeyLike;
}): Promise<{ synced: number; remaining: number }> {
  const pending = await input.repo.pendingManagedProbeRevocations?.(input.region, input.limit ?? 50) ?? [];
  let synced = 0;
  for (const entry of pending) {
    const outcome = await deliverManagedProbeRevocation({
      repo: input.repo,
      entry,
      keyId: input.keyId,
      signingKey: input.signingKey,
    });
    if (outcome === "acked") synced++;
  }
  return { synced, remaining: pending.length - synced };
}
