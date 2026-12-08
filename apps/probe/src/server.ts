import type { AddressInfo } from "node:net";
import { configureNetGuard } from "../../api/src/netguard";
import { loadManagedProbeServerConfig } from "./managed-env";
import { createProbeServer } from "./node-server";

// A probe on any machine you run:  PROBE_SECRET=… node dist/server.mjs  (or the Docker image), then list its URL in
// the API's PROBE_REGIONS, or configure PROBE_MANAGED_STORE_PATH + TLS + Ed25519 keys for managed v2 lifecycle.
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST || "0.0.0.0";
const region = process.env.PROBE_REGION?.trim() || undefined;
const secret = process.env.PROBE_SECRET?.trim() || undefined;
const previousSecret = process.env.PROBE_PREVIOUS_SECRET?.trim() || undefined;
const previousExpiresAt = process.env.PROBE_PREVIOUS_SECRET_EXPIRES_AT?.trim() || undefined;

let managedConfig: ReturnType<typeof loadManagedProbeServerConfig>;
try {
  managedConfig = loadManagedProbeServerConfig(process.env);
} catch (error) {
  console.error(`probe startup refused: ${error instanceof Error ? error.message : "invalid managed configuration"}`);
  process.exit(1);
}

// Same names as on the API, so the probe's requests look like the scheduler's. Private targets stay refused unless the
// operator of this probe opts in: that is how a probe inside an office or home network checks internal services.
configureNetGuard({ CHECK_USER_AGENT: process.env.CHECK_USER_AGENT, ALLOW_PRIVATE_TARGETS: process.env.ALLOW_PRIVATE_TARGETS });

const activeRegion = managedConfig.enabled ? managedConfig.region : region;
const server = createProbeServer({
  secret: managedConfig.enabled ? undefined : secret,
  previousSecret: managedConfig.enabled ? undefined : previousSecret,
  previousExpiresAt: managedConfig.enabled ? undefined : previousExpiresAt,
  region: activeRegion,
  ...(managedConfig.enabled
    ? {
        managedEnrollment: managedConfig.managedEnrollment,
        managedEnrollmentTls: managedConfig.managedEnrollmentTls,
      }
    : {}),
});
server.listen(port, host, () => console.log(`Montral probe${activeRegion ? ` (${activeRegion})` : ""}${managedConfig.enabled ? " [managed-v2]" : ""} listening on ${host}:${(server.address() as AddressInfo).port}`));

if (managedConfig.enabled) {
  try {
    managedConfig.credentialStore.pruneExpiredCredentials();
  } catch { /* best-effort initial prune */ }
} else {
  if (!secret) console.warn("PROBE_SECRET is not set: every check request will be refused");
  else if (secret.length < 16) console.warn("PROBE_SECRET is short: use a long random value (openssl rand -hex 32)");
}
if (previousSecret && previousSecret.length < 16) console.warn("PROBE_PREVIOUS_SECRET is short: rotate away from a short key");
if (previousSecret && !previousExpiresAt) console.warn("Probe previous signing key ignored: PROBE_PREVIOUS_SECRET_EXPIRES_AT is required");
else if (previousSecret) console.warn("Probe rotation overlap configured: old signatures will be refused after the UTC expiry; remove the old key after API cutover");
if (process.env.ALLOW_PRIVATE_TARGETS === "true") console.warn("ALLOW_PRIVATE_TARGETS is on: this probe can reach private and internal addresses");

const pruneTimer = managedConfig.enabled
  ? setInterval(() => {
      try {
        if (managedConfig.enabled) managedConfig.credentialStore.pruneExpiredCredentials();
      } catch { /* retry next interval */ }
    }, 5 * 60_000)
  : undefined;
pruneTimer?.unref();

// a container is stopped with SIGTERM: finish the checks in flight, then leave
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`${sig}: shutting down`);
    if (pruneTimer) clearInterval(pruneTimer);
    server.close(() => {
      if (managedConfig.enabled) {
        try { managedConfig.credentialStore.close(); } catch { /* closing */ }
      }
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 35_000).unref();
  });
}
