#!/usr/bin/env node
/**
 * Re-encrypts non-revoked managed probe credentials in PostgreSQL onto the active KEK version.
 *
 * Usage:
 *   DATABASE_URL=... MONTRAL_MANAGED_PROBE_KEK_DIR=/etc/montral/probe-kek \
 *     pnpm --filter @montral/api exec tsx ../../scripts/rewrap-probe-credentials.mjs [--dry-run] [--operator <id>]
 */
import { openDatabase } from "../packages/db-pg/src/index";
import { createFileManagedProbeKekProvider } from "../apps/api/src/managed-probe-kek-file-provider";
import { rewrapManagedProbeCredentials } from "../apps/api/src/managed-probe-kek-rewrap";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const opIdx = args.indexOf("--operator");
const operatorId = (opIdx >= 0 && args[opIdx + 1]?.trim()) || process.env.USER || "cli:kek-rewrap";
const regions: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--region" && args[i + 1]?.trim()) regions.push(args[i + 1]!.trim());
}

const databaseUrl = process.env.DATABASE_URL?.trim();
const kekDir = process.env.MONTRAL_MANAGED_PROBE_KEK_DIR?.trim();
if (!databaseUrl) throw new Error("DATABASE_URL is required");
if (!kekDir) throw new Error("MONTRAL_MANAGED_PROBE_KEK_DIR is required");

const kekProvider = createFileManagedProbeKekProvider(kekDir);
const database = openDatabase(databaseUrl, { max: 2 });
try {
  const summary = await rewrapManagedProbeCredentials({
    repo: database.repo,
    kekProvider,
    operatorId,
    dryRun,
    ...(regions.length ? { regions } : {}),
  });
  console.log(JSON.stringify(summary));
} finally {
  await database.close(5);
}
