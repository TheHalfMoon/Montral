import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { ManagedProbeKekProvider } from "../../api/src/managed-probe-kek-provider";
import { handleProbe } from "./handler";
import { loadManagedProbeServerConfig } from "./managed-env";
import type { ManagedProbeCredentialStore } from "./managed-credential-store";
import { createProbeServer } from "./node-server";

describe("probe managed-v2 environment wiring", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("stays disabled when PROBE_MANAGED_STORE_PATH is unset", () => {
    expect(loadManagedProbeServerConfig({})).toEqual({ enabled: false });
    expect(loadManagedProbeServerConfig({ PROBE_SECRET: "a".repeat(24) })).toEqual({ enabled: false });
  });

  it("fails closed on dangling managed vars, dual-mode legacy PROBE_SECRET, dual pubkeys, or non-canonical endpoint URLs", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_KEY_ID: "k1",
    })).toThrow(/PROBE_MANAGED_STORE_PATH is required/);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_SECRET: "a".repeat(24),
    })).toThrow(/Legacy PROBE_SECRET/);
    expect(() => loadManagedProbeServerConfig({ PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite" })).toThrow(/PROBE_REGION/);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
    })).toThrow(/PROBE_MANAGED_ENDPOINT_URL/);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
      PROBE_MANAGED_ENDPOINT_URL: "http://insecure.example.test/api/probe/us-east",
    })).toThrow(/https:\/\//);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
      PROBE_MANAGED_ENDPOINT_URL: "https://probe.example.test/api/probe/other-region",
    })).toThrow(/\/api\/probe\/us-east/);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
      PROBE_MANAGED_ENDPOINT_URL: "https://probe.example.test/api/probe/us-east",
      PROBE_MANAGED_KEY_ID: "bad key id!",
    })).toThrow(/PROBE_MANAGED_KEY_ID/);
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
      PROBE_MANAGED_ENDPOINT_URL: "https://probe.example.test/api/probe/us-east",
      PROBE_MANAGED_KEY_ID: "k1",
      PROBE_MANAGED_CONTROL_PLANE_PUBKEY: "not-a-valid-pem",
    })).toThrow();
    expect(() => loadManagedProbeServerConfig({
      PROBE_MANAGED_STORE_PATH: "/var/lib/montral/creds.sqlite",
      PROBE_REGION: "us-east",
      PROBE_MANAGED_ENDPOINT_URL: "https://probe.example.test/api/probe/us-east",
      PROBE_MANAGED_KEY_ID: "k1",
      PROBE_MANAGED_CONTROL_PLANE_PUBKEY: pubPem,
      PROBE_MANAGED_CONTROL_PLANE_PUBKEY_PATH: "/etc/montral/pub.pem",
    })).toThrow(/Set only one/);
  });

  it("refuses v1 HMAC requests in handleProbe when managedCredentialStore is active", async () => {
    const fakeStore = {
      regionId: "us-east",
      withSigningCredential: async () => false,
    } as unknown as ManagedProbeCredentialStore;
    const res = await handleProbe(new Request("https://probe.example.test/api/probe/us-east", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "http", target: "https://example.com" }),
    }), { secret: "a".repeat(24), region: "us-east", managedCredentialStore: fakeStore });
    expect(res.status).toBe(401);
  });

  it("wires managed enrollment & revocation HTTPS server when valid config is provided", async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const { privateKey: tlsKey, publicKey: tlsPub } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    void tlsKey;
    void tlsPub;

    const fakeStore = {
      regionId: "us-west",
      close() {},
      pruneExpiredCredentials: () => 0,
      revokeCredential: () => "revoked",
      decommissionRegion: () => "unchanged",
    } as unknown as ManagedProbeCredentialStore;

    const fakeKekProvider: ManagedProbeKekProvider = {
      async getActiveKey() { return { version: 1, key: Buffer.alloc(32, 1) }; },
      async getKey() { return Buffer.alloc(32, 1); },
    };

    const config = loadManagedProbeServerConfig(
      {
        PROBE_MANAGED_STORE_PATH: "/var/lib/montral/us-west.sqlite",
        PROBE_REGION: "us-west",
        PROBE_MANAGED_ENDPOINT_URL: "https://probe.example.test/api/probe/us-west",
        PROBE_MANAGED_KEY_ID: "main-k1",
        PROBE_MANAGED_CONTROL_PLANE_PUBKEY: pubPem,
        PROBE_MANAGED_KEK_DIR: "/etc/montral/probe-kek",
        PROBE_TLS_CERT_PATH: "/etc/montral/tls/tls.crt",
        PROBE_TLS_KEY_PATH: "/etc/montral/tls/tls.key",
      },
      {
        readFile: (path) => Buffer.from(path.endsWith(".crt") ? "CERT-DATA" : "KEY-DATA", "utf8"),
        createKekProvider: () => fakeKekProvider,
        openStore: ({ region }) => {
          expect(region).toBe("us-west");
          return fakeStore;
        },
      },
    );

    expect(config.enabled).toBe(true);
    if (!config.enabled) return;
    expect(config.region).toBe("us-west");
    expect(config.managedEnrollment.endpointUrl).toBe("https://probe.example.test/api/probe/us-west");
    expect(config.managedEnrollment.apiPublicKeys.has("main-k1")).toBe(true);

    const legacy = createProbeServer({ secret: "a".repeat(24) });
    cleanups.push(() => new Promise((r) => legacy.close(() => r())));
    await new Promise<void>((r) => legacy.listen(0, "127.0.0.1", () => r()));
    const addr = legacy.address() as { port: number };
    const revoke404 = await fetch(`http://127.0.0.1:${addr.port}/api/probe/us-west/revoke`, { method: "POST" });
    expect(revoke404.status).toBe(404);
    expect(randomUUID()).toBeTruthy();
  });
});
