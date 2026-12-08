import { createPublicKey, type KeyLike } from "node:crypto";
import { readFileSync } from "node:fs";
import { createFileManagedProbeKekProvider } from "../../api/src/managed-probe-kek-file-provider";
import type { ManagedProbeKekProvider } from "../../api/src/managed-probe-kek-provider";
import { hostBlocked } from "../../api/src/netguard";
import { AUTO, REGION_ID } from "../../api/src/regions";
import {
  openManagedProbeCredentialStore,
  type ManagedProbeCredentialStore,
} from "./managed-credential-store";
import type { ManagedProbeEnrollmentReceiverConfig } from "./managed-enrollment-receiver";

export type ManagedProbeServerConfig =
  | { enabled: false }
  | {
      enabled: true;
      region: string;
      managedEnrollment: ManagedProbeEnrollmentReceiverConfig;
      managedEnrollmentTls: { key: Buffer; cert: Buffer };
      credentialStore: ManagedProbeCredentialStore;
    };

export type ManagedProbeEnvDeps = {
  readFile?: (path: string) => Buffer;
  createKekProvider?: (directory: string) => ManagedProbeKekProvider;
  openStore?: (input: {
    databasePath: string;
    region: string;
    keyProvider: ManagedProbeKekProvider;
  }) => ManagedProbeCredentialStore;
};

const MANAGED_ENV_KEYS = [
  "PROBE_MANAGED_ENDPOINT_URL",
  "PROBE_MANAGED_KEY_ID",
  "PROBE_MANAGED_CONTROL_PLANE_PUBKEY",
  "PROBE_MANAGED_CONTROL_PLANE_PUBKEY_PATH",
  "PROBE_MANAGED_KEK_DIR",
] as const;

function parseEd25519PublicKey(pem: string): KeyLike {
  const key = createPublicKey(pem.replace(/\\n/g, "\n"));
  if (key.asymmetricKeyType !== "ed25519" || key.type !== "public") {
    throw new Error("Managed probe control-plane public key must be Ed25519");
  }
  return key;
}

/**
 * Loads optional v2 managed-probe lifecycle runtime configuration for the standalone probe server.
 * When `PROBE_MANAGED_STORE_PATH` is unset, rejects dangling `PROBE_MANAGED_*` settings and returns `{ enabled: false }`.
 * When `PROBE_MANAGED_STORE_PATH` is set, refuses legacy v1 secrets and fails closed if any managed or TLS field is missing/invalid.
 */
export function loadManagedProbeServerConfig(
  env: Record<string, string | undefined>,
  deps: ManagedProbeEnvDeps = {},
): ManagedProbeServerConfig {
  const databasePath = env.PROBE_MANAGED_STORE_PATH?.trim();
  if (!databasePath) {
    const dangling = MANAGED_ENV_KEYS.filter((k) => Boolean(env[k]?.trim()));
    if (dangling.length) {
      throw new Error(`PROBE_MANAGED_STORE_PATH is required when ${dangling[0]} is set`);
    }
    return { enabled: false };
  }

  if (env.PROBE_SECRET?.trim() || env.PROBE_PREVIOUS_SECRET?.trim() || env.PROBE_PREVIOUS_SECRET_EXPIRES_AT?.trim()) {
    throw new Error("Legacy PROBE_SECRET variables cannot be set when PROBE_MANAGED_STORE_PATH is enabled");
  }

  const readFile = deps.readFile ?? ((p: string) => readFileSync(p));
  const createKekProvider = deps.createKekProvider ?? createFileManagedProbeKekProvider;
  const openStore = deps.openStore ?? openManagedProbeCredentialStore;

  const region = env.PROBE_REGION?.trim() ?? "";
  if (!region || region === AUTO || !REGION_ID.test(region)) {
    throw new Error("PROBE_REGION must be a valid non-auto region identifier when PROBE_MANAGED_STORE_PATH is set");
  }

  const endpointUrlRaw = env.PROBE_MANAGED_ENDPOINT_URL?.trim() ?? "";
  let endpointUrl: string;
  try {
    const parsed = new URL(endpointUrlRaw);
    const hostname = parsed.hostname.toLowerCase();
    const isIpv4Literal = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
    if (
      parsed.protocol !== "https:" || parsed.username || parsed.password ||
      parsed.search || parsed.hash || endpointUrlRaw.includes("?") || endpointUrlRaw.includes("#") ||
      !hostname || hostBlocked(hostname) || hostname.includes(":") || isIpv4Literal ||
      parsed.pathname !== `/api/probe/${region}`
    ) {
      throw new Error("Invalid endpoint");
    }
    endpointUrl = parsed.toString();
  } catch {
    throw new Error(`PROBE_MANAGED_ENDPOINT_URL must be an https:// URL for /api/probe/${region} without query, fragment, userinfo, or IP literal`);
  }

  const keyId = env.PROBE_MANAGED_KEY_ID?.trim() ?? "";
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId)) {
    throw new Error("PROBE_MANAGED_KEY_ID must match ^[A-Za-z0-9_-]{1,32}$ when PROBE_MANAGED_STORE_PATH is set");
  }

  const inlinePubkey = env.PROBE_MANAGED_CONTROL_PLANE_PUBKEY?.trim();
  const pubkeyPath = env.PROBE_MANAGED_CONTROL_PLANE_PUBKEY_PATH?.trim();
  if (!inlinePubkey && !pubkeyPath) {
    throw new Error("PROBE_MANAGED_CONTROL_PLANE_PUBKEY or PROBE_MANAGED_CONTROL_PLANE_PUBKEY_PATH is required");
  }
  if (inlinePubkey && pubkeyPath) {
    throw new Error("Set only one of PROBE_MANAGED_CONTROL_PLANE_PUBKEY or PROBE_MANAGED_CONTROL_PLANE_PUBKEY_PATH");
  }
  const pem = inlinePubkey || readFile(pubkeyPath!).toString("utf8").trim();
  const publicKey = parseEd25519PublicKey(pem);

  const kekDir = env.PROBE_MANAGED_KEK_DIR?.trim() ?? "";
  if (!kekDir) {
    throw new Error("PROBE_MANAGED_KEK_DIR is required when PROBE_MANAGED_STORE_PATH is set");
  }

  const certPath = env.PROBE_TLS_CERT_PATH?.trim() ?? "";
  const keyPath = env.PROBE_TLS_KEY_PATH?.trim() ?? "";
  if (!certPath || !keyPath) {
    throw new Error("PROBE_TLS_CERT_PATH and PROBE_TLS_KEY_PATH are required when PROBE_MANAGED_STORE_PATH is set");
  }

  const cert = readFile(certPath);
  const key = readFile(keyPath);
  if (!cert.byteLength || !key.byteLength) {
    throw new Error("Probe TLS certificate and key files must be non-empty");
  }

  const keyProvider = createKekProvider(kekDir);
  const credentialStore = openStore({ databasePath, region, keyProvider });
  return {
    enabled: true,
    region,
    credentialStore,
    managedEnrollmentTls: { cert, key },
    managedEnrollment: {
      region,
      endpointUrl,
      apiPublicKeys: new Map([[keyId, publicKey]]),
      credentialStore,
    },
  };
}
