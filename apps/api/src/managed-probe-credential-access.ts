import type { ActiveManagedProbeCredentialEnvelope, PreparedManagedProbeCredentialEnvelope, Repo } from "@montral/repo";
import { decryptManagedProbeCredentialWithProvider, type ManagedProbeKekProvider } from "./managed-probe-kek-provider";

const UNAVAILABLE = "Managed probe credential unavailable";
const USE_FAILED = "Managed probe credential operation failed";

async function decryptEnvelopeAndUse<E extends PreparedManagedProbeCredentialEnvelope, T>(
  envelope: E | null,
  expectedRegion: string,
  expectedVersionId: string | null,
  provider: ManagedProbeKekProvider,
  useCredential: (credential: Uint8Array, envelope: E) => T | Promise<T>,
): Promise<T> {
  if (!envelope) throw new Error(UNAVAILABLE);
  if (envelope.region !== expectedRegion) throw new Error(UNAVAILABLE);
  if (expectedVersionId !== null && envelope.versionId !== expectedVersionId) throw new Error(UNAVAILABLE);

  let credential: Uint8Array;
  try {
    credential = await decryptManagedProbeCredentialWithProvider(
      envelope.region,
      envelope.versionId,
      envelope,
      provider,
    );
  } catch {
    throw new Error(UNAVAILABLE);
  }

  try {
    return await useCredential(credential, envelope);
  } catch {
    throw new Error(USE_FAILED);
  } finally {
    credential.fill(0);
  }
}

/**
 * Decrypt one prepared credential for a single internal callback, then wipe the plaintext buffer.
 * This helper does not authorize operators, deliver credentials, or prevent a concurrent later revocation.
 */
export async function withPreparedManagedProbeCredential<T>(
  repo: Pick<Repo, "preparedManagedProbeCredentialEnvelope">,
  region: string,
  versionId: string,
  provider: ManagedProbeKekProvider,
  useCredential: (credential: Uint8Array) => T | Promise<T>,
): Promise<T> {
  const read = repo.preparedManagedProbeCredentialEnvelope;
  if (!read) throw new Error(UNAVAILABLE);
  let envelope: PreparedManagedProbeCredentialEnvelope | null;
  try { envelope = await read.call(repo, region, versionId); } catch { throw new Error(UNAVAILABLE); }
  return decryptEnvelopeAndUse(envelope, region, versionId, provider, (credential) => useCredential(credential));
}

/** Decrypt one verified credential solely to verify a probe activation proof before database promotion. */
export async function withVerifiedManagedProbeCredential<T>(
  repo: Pick<Repo, "verifiedManagedProbeCredentialEnvelope">,
  region: string,
  versionId: string,
  provider: ManagedProbeKekProvider,
  useCredential: (credential: Uint8Array) => T | Promise<T>,
): Promise<T> {
  const read = repo.verifiedManagedProbeCredentialEnvelope;
  if (!read) throw new Error(UNAVAILABLE);
  let envelope: PreparedManagedProbeCredentialEnvelope | null;
  try { envelope = await read.call(repo, region, versionId); } catch { throw new Error(UNAVAILABLE); }
  return decryptEnvelopeAndUse(envelope, region, versionId, provider, (credential) => useCredential(credential));
}

/** Decrypt the current active runtime credential for one bounded signing operation, wiping plaintext immediately. */
export async function withActiveManagedProbeCredential<T>(
  repo: Pick<Repo, "activeManagedProbeCredentialEnvelope">,
  region: string,
  provider: ManagedProbeKekProvider,
  useCredential: (credential: Uint8Array, envelope: ActiveManagedProbeCredentialEnvelope) => T | Promise<T>,
): Promise<T> {
  const read = repo.activeManagedProbeCredentialEnvelope;
  if (!read) throw new Error(UNAVAILABLE);
  let envelope: ActiveManagedProbeCredentialEnvelope | null;
  try { envelope = await read.call(repo, region); } catch { throw new Error(UNAVAILABLE); }
  return decryptEnvelopeAndUse(envelope, region, null, provider, useCredential);
}
