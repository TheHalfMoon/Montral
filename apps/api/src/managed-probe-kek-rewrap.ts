import type { Repo } from "@montral/repo";
import {
  rewrapManagedProbeCredentialWithProvider,
  type ManagedProbeKekProvider,
} from "./managed-probe-kek-provider";

export interface ManagedProbeKekRewrapOptions {
  repo: Pick<Repo, "listManagedProbeCredentialsForRewrap" | "rewrapManagedProbeCredentialEnvelope">;
  kekProvider: ManagedProbeKekProvider;
  operatorId: string;
  dryRun?: boolean;
  batchSize?: number;
  regions?: string[];
}

export interface ManagedProbeKekRewrapSummary {
  targetKeyVersion: number;
  scanned: number;
  rewrapped: number;
  skipped: number;
  dryRun: boolean;
}

/**
 * Re-encrypts non-revoked managed probe credential envelopes stored under older KEK versions
 * up to `kekProvider`'s active version, leaving plaintext credential bytes inside `rewrapManagedProbeCredentialWithProvider`.
 */
export async function rewrapManagedProbeCredentials(
  options: ManagedProbeKekRewrapOptions,
): Promise<ManagedProbeKekRewrapSummary> {
  if (!options.repo.listManagedProbeCredentialsForRewrap || !options.repo.rewrapManagedProbeCredentialEnvelope) {
    throw new Error("Managed probe credential rewrap is not supported on this repository backend");
  }
  const active = await options.kekProvider.getActiveKey();
  if (!active) {
    throw new Error("Active managed probe KEK is unavailable");
  }
  const targetKeyVersion = active.version;
  try {
    active.key.fill(0);
    options.kekProvider.releaseKey?.(active.key);
  } catch { /* best-effort wipe */ }

  const dryRun = Boolean(options.dryRun);
  const limit = Math.max(1, Math.min(200, Math.trunc(options.batchSize ?? 100)));
  if (targetKeyVersion < 2) {
    return { targetKeyVersion, scanned: 0, rewrapped: 0, skipped: 0, dryRun };
  }

  let scanned = 0;
  let rewrapped = 0;
  let skipped = 0;
  const seen = new Set<string>();
  let cursor: { keyVersion: number; region: string; versionId: string } | undefined;

  for (;;) {
    const batch = await options.repo.listManagedProbeCredentialsForRewrap(targetKeyVersion, limit, cursor, options.regions);
    if (!batch.length) break;
    const last = batch[batch.length - 1]!;
    cursor = { keyVersion: last.keyVersion, region: last.region, versionId: last.versionId };

    for (const row of batch) {
      const id = `${row.region}\0${row.versionId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      scanned++;
      if (row.keyVersion >= targetKeyVersion) {
        skipped++;
        continue;
      }
      if (dryRun) {
        rewrapped++;
        continue;
      }
      const next = await rewrapManagedProbeCredentialWithProvider(
        row.region,
        row.versionId,
        {
          formatVersion: row.formatVersion,
          algorithm: row.algorithm,
          keyVersion: row.keyVersion,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
        },
        options.kekProvider,
      );
      const outcome = await options.repo.rewrapManagedProbeCredentialEnvelope({
        region: row.region,
        versionId: row.versionId,
        fromKeyVersion: row.keyVersion,
        toKeyVersion: next.keyVersion,
        nonce: next.nonce,
        ciphertext: next.ciphertext,
        operatorId: options.operatorId,
      });
      if (outcome === "rewrapped") rewrapped++;
      else skipped++;
    }
    if (batch.length < limit) break;
  }

  return { targetKeyVersion, scanned, rewrapped, skipped, dryRun };
}
