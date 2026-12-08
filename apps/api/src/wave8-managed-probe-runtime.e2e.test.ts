import { openDatabase } from "@montral/db-pg";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { ManagedProbeKekProvider } from "./managed-probe-kek-provider";
import { rewrapManagedProbeCredentials } from "./managed-probe-kek-rewrap";
import { createManagedProbeActivationProof, verifyManagedProbeActivationCommand } from "./managed-probe-lifecycle-protocol";
import { createManagedProbeEnrollmentProof, verifyManagedProbeEnrollmentGrant } from "./managed-probe-enrollment-grant";
import { configureManagedProbeRuntime, configureProbes, invalidateManagedProbeCache, resetProbeRegionCache, runInRegion } from "./probes";
import { KEY_VERSION_HEADER, PROTOCOL_VERSION_HEADER, REGION_HEADER, SIGNATURE_HEADER, verifyProbeV2 } from "./probe-protocol";

const harness = vi.hoisted(() => ({
  handler: undefined as undefined | ((url: string, init: RequestInit, addresses: string[]) => Promise<Response>),
}));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});
vi.mock("./pinnedfetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pinnedfetch")>();
  return {
    ...actual,
    pinnedFetch: (url: string, init: RequestInit, addresses: string[]) => {
      if (!harness.handler) throw new Error("Simulated probe handler missing");
      return harness.handler(url, init, addresses);
    },
  };
});

const url = process.env.TEST_DATABASE_URL;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString().replace(/\n/g, "\\n");
const keyId = "wave8-e2e-key";
const apiPublicKeys = new Map([[keyId, publicKey]]);

const kekV1 = Buffer.alloc(32, 0x51);
const kekV2 = Buffer.alloc(32, 0x72);
let activeKekVersion = 1;
const kekProvider: ManagedProbeKekProvider = {
  async getActiveKey() {
    return activeKekVersion === 2 ? { version: 2, key: Buffer.from(kekV2) } : { version: 1, key: Buffer.from(kekV1) };
  },
  async getKey(version) {
    if (version === 1) return Buffer.from(kekV1);
    if (version === 2) return Buffer.from(kekV2);
    return null;
  },
  releaseKey(value) { value.fill(0); },
};

const ORIGIN = "http://localhost:8787";
const PASSWORD = "correct horse battery staple";
const baseEnv = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave8-managed-probe-runtime-e2e-secret-not-for-prod",
  BETTER_AUTH_URL: ORIGIN,
  WEB_ORIGIN: ORIGIN,
  TRUST_PROXY: "true",
  CRON_SECRET: "cron",
  MONTRAL_MANAGED_PROBE_ENROLLMENT_KEY_ID: keyId,
  MONTRAL_MANAGED_PROBE_ENROLLMENT_PRIVATE_KEY: keyPem,
  MANAGED_PROBE_ACTIVATION_ENABLED: "true",
};

function totp(uri: string, at = Date.now()): string {
  const secret = new URL(uri).searchParams.get("secret")!.replace(/=+$/, "").toUpperCase();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

function cookiesOf(r: Response, current = ""): string {
  const map = new Map(current.split("; ").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const));
  for (const c of r.headers.getSetCookie()) {
    const kv = c.split(";")[0];
    const value = kv.slice(kv.indexOf("=") + 1);
    if (!value || /max-age=0/i.test(c)) map.delete(kv.slice(0, kv.indexOf("=")));
    else map.set(kv.slice(0, kv.indexOf("=")), value);
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join("; ");
}

const checkInput = {
  type: "http" as const,
  target: "https://example.test",
  method: "GET" as const,
  expectedStatus: 200,
  timeoutMs: 5000,
  keyword: null,
  keywordMode: "contains" as const,
  expectedLocation: null,
  headers: {},
  wsMessage: null,
  requestBody: null,
  jsonPath: null,
  jsonExpected: null,
  jsonMatch: "equals" as const,
};

describe.skipIf(!url)("Wave 8 — Managed Probe Runtime Discovery, Singleflight, 401 Eviction, Expiry Sweeper & KEK Rewrap (PostgreSQL)", () => {
  const db = url ? openDatabase(url, { max: 4 }) : null;
  const app = createApp(openDatabase, { managedProbeKekProvider: kekProvider });
  let operatorId = "";
  let operatorCookie = "";
  let userCookie = "";

  const req = (path: string, method = "GET", body?: unknown, cookie = operatorCookie, envOverrides: Record<string, string | undefined> = {}) => {
    const headers: Record<string, string> = { origin: ORIGIN, "x-forwarded-for": "198.51.100.251" };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    return app.request(path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, { ...baseEnv, MONTRAL_OPERATOR_USER_IDS: operatorId, ...envOverrides } as never);
  };

  async function enrollUser(prefix: string) {
    const email = `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
    const signUp = await req("/api/auth/sign-up/email", "POST", { name: prefix, email, password: PASSWORD }, "");
    expect(signUp.status).toBe(200);
    const cookie = cookiesOf(signUp);
    const id = ((await signUp.json()) as { user: { id: string } }).user.id;
    return { id, email, cookie };
  }

  beforeAll(async () => {
    await db?.migrate();
    const op = await enrollUser("w8-op");
    operatorId = op.id;
    const enableTotp = await req("/api/auth/two-factor/enable", "POST", { password: PASSWORD }, op.cookie);
    expect(enableTotp.status).toBe(200);
    const { totpURI, backupCodes } = (await enableTotp.json()) as { totpURI: string; backupCodes: string[] };
    const enrollCookie = cookiesOf(enableTotp, op.cookie);
    expect((await req("/api/auth/two-factor/verify-totp", "POST", { code: totp(totpURI) }, enrollCookie)).status).toBe(200);
    const signedIn = await req("/api/auth/sign-in/email", "POST", { email: op.email, password: PASSWORD }, "");
    const mfaVerified = await req("/api/auth/two-factor/verify-backup-code", "POST", { code: backupCodes[0] }, cookiesOf(signedIn));
    expect(mfaVerified.status).toBe(200);
    operatorCookie = cookiesOf(mfaVerified);

    const normal = await enrollUser("w8-usr");
    userCookie = normal.cookie;
  }, 60_000);

  afterEach(() => {
    activeKekVersion = 1;
    harness.handler = undefined;
    configureProbes({});
    configureManagedProbeRuntime({ enabled: false });
    invalidateManagedProbeCache();
    resetProbeRegionCache();
  });

  afterAll(async () => {
    await db?.close(1);
    kekV1.fill(0);
    kekV2.fill(0);
  });

  it("discovers active managed probes in /api/regions & /api/monitors, coalesces singleflight, evicts on 401, rewraps KEK, and sweeps expired credentials", async () => {
    const region = `w8-${randomUUID().slice(0, 8)}`;
    const endpointUrl = `https://probe.example.test/api/probe/${region}`;
    const credMap = new Map<string, Uint8Array>();
    let probeReplyStatus = 200;

    harness.handler = async (targetUrl, init) => {
      const u = new URL(targetUrl);
      const rawBody = init.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init.body ?? ""), "utf8");
      if (u.pathname === `/api/probe/${region}/enroll`) {
        const payload = JSON.parse(rawBody.toString("utf8")) as { grant: unknown; credential: string };
        const claims = verifyManagedProbeEnrollmentGrant(payload.grant, apiPublicKeys)!;
        const cred = Buffer.from(payload.credential, "base64url");
        credMap.set(claims.credentialVersionId, cred);
        return Response.json({ grantId: claims.grantId, credentialVersionId: claims.credentialVersionId, proof: createManagedProbeEnrollmentProof(claims, rawBody, cred) });
      }
      if (u.pathname === `/api/probe/${region}/activate`) {
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        const claims = verifyManagedProbeActivationCommand(parsed, apiPublicKeys)!;
        return Response.json({ commandId: claims.commandId, region, credentialVersionId: claims.activateVersionId, proof: createManagedProbeActivationProof(claims, rawBody, credMap.get(claims.activateVersionId)!) });
      }
      if (u.pathname === `/api/probe/${region}`) {
        const headers = new Headers(init.headers);
        expect(headers.get(PROTOCOL_VERSION_HEADER)).toBe("2");
        expect(headers.get(REGION_HEADER)).toBe(region);
        const kv = headers.get(KEY_VERSION_HEADER)!;
        const cred = credMap.get(kv)!;
        const verified = await verifyProbeV2(cred, {
          method: "POST", path: u.pathname, body: rawBody.toString("utf8"),
          region: headers.get(REGION_HEADER), keyVersion: kv,
          timestamp: headers.get("x-montral-timestamp"), nonce: headers.get("x-montral-nonce"), signature: headers.get(SIGNATURE_HEADER),
        });
        expect(verified).toBe(true);
        if (probeReplyStatus !== 200) return new Response("unauthorized", { status: probeReplyStatus });
        return Response.json({ ok: true, statusCode: 200, latencyMs: 11 });
      }
      return new Response("not found", { status: 404 });
    };

    expect((await req("/api/operator/managed-probes", "POST", { region, displayName: "Wave8 Managed West", endpointUrl })).status).toBe(201);
    const prep = await req(`/api/operator/managed-probes/${region}/credentials`, "POST", {});
    expect(prep.status).toBe(201);
    const { credentialVersionId: v1 } = (await prep.json()) as { credentialVersionId: string };

    // Before activation: region is NOT usable by tenants.
    const regBefore = await (await req("/api/regions", "GET", undefined, userCookie)).json() as { regions: Array<{ id: string }> };
    expect(regBefore.regions.some((r) => r.id === region)).toBe(false);
    const rejectedMon = await req("/api/monitors", "POST", {
      name: "Should fail", type: "http", target: "https://example.com", intervalSec: 60, regions: [region],
    }, userCookie);
    expect(rejectedMon.status).toBe(400);
    expect(((await rejectedMon.json()) as { code: string }).code).toBe("unknown_region");

    // Enroll + activate with expiry within 14 days (4 seconds so expiry sweep runs cleanly below).
    expect((await req(`/api/operator/managed-probes/${region}/enroll`, "POST", {})).status).toBe(200);
    const expiresAt = new Date(Date.now() + 8_000).toISOString();
    expect((await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", { overlapMs: 0, expiresAt })).status).toBe(200);

    // Tenant sees active managed region (without leaking endpointUrl/expiry) and can create a monitor targeting it.
    const regAfterRes = await req("/api/regions", "GET", undefined, userCookie);
    expect(regAfterRes.status).toBe(200);
    const regAfterText = await regAfterRes.text();
    expect(regAfterText).not.toContain(endpointUrl);
    const regAfter = JSON.parse(regAfterText) as { regions: Array<{ id: string; name: string }> };
    expect(regAfter.regions.some((r) => r.id === region && r.name === "Wave8 Managed West")).toBe(true);

    const opProbes = (await (await req("/api/operator/probes", "GET")).json()) as {
      regions: Array<{ id: string; credentialMode: string; managedCredentialExpiresAt?: string | null; expiringWithin14Days?: boolean }>;
    };
    expect(opProbes.regions.find((r) => r.id === region)).toMatchObject({
      id: region,
      credentialMode: "managed",
      managedCredentialExpiresAt: expect.any(String),
      expiringWithin14Days: true,
    });

    const createdMon = await req("/api/monitors", "POST", {
      name: "Wave8 Managed Target", type: "http", target: "https://example.com", intervalSec: 60, regions: [region],
    }, userCookie);
    expect(createdMon.status).toBe(201);
    const monId = ((await createdMon.json()) as { id: string }).id;
    await db!.query("update monitor set paused = true where id = $1::uuid", [monId]);

    // Singleflight coalescing: concurrent runInRegion calls trigger only 1 DB lookup when cache is cold.
    configureManagedProbeRuntime({ enabled: true, kekProvider, stateTtlMs: 15_000 });
    invalidateManagedProbeCache(region);
    let envelopeQueries = 0;
    const countedRepo = {
      ...db!.repo,
      activeManagedProbeCredentialEnvelope: async (r: string) => {
        envelopeQueries++;
        return db!.repo.activeManagedProbeCredentialEnvelope!(r);
      },
    };
    const [sf1, sf2, sf3] = await Promise.all([
      runInRegion(region, checkInput, countedRepo),
      runInRegion(region, checkInput, countedRepo),
      runInRegion(region, checkInput, countedRepo),
    ]);
    expect([sf1, sf2, sf3].every((r) => "outcome" in r && r.outcome.ok)).toBe(true);
    expect(envelopeQueries).toBe(1);

    // 401 from probe immediately evicts managedEnvelopeCache (even within 15s TTL).
    probeReplyStatus = 401;
    const rejectedCheck = await runInRegion(region, checkInput, countedRepo);
    expect(rejectedCheck).toMatchObject({ region, unreachable: "Probe answered 401" });
    expect(envelopeQueries).toBe(1); // used warm cache prior to 401
    probeReplyStatus = 200;
    const after401 = await runInRegion(region, checkInput, countedRepo);
    expect(after401).toMatchObject({ region, outcome: { ok: true, statusCode: 200 } });
    expect(envelopeQueries).toBe(2); // cache was evicted on 401, forcing fresh DB lookup

    // Stale in-flight epoch protection: invalidating mid-flight prevents old envelope from re-populating cache.
    invalidateManagedProbeCache(region);
    const staleEnvelope = await db!.repo.activeManagedProbeCredentialEnvelope!(region);
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let releaseStale!: (env: typeof staleEnvelope) => void;
    const staleGate = new Promise<typeof staleEnvelope>((resolve) => {
      releaseStale = resolve;
    });
    const racingRepo = {
      ...db!.repo,
      activeManagedProbeCredentialEnvelope: async () => {
        signalEntered();
        return staleGate;
      },
    };
    const inFlightRun = runInRegion(region, checkInput, racingRepo);
    await entered;
    invalidateManagedProbeCache(region);
    releaseStale(staleEnvelope);
    expect(await inFlightRun).toMatchObject({ region, outcome: { ok: true, statusCode: 200 } });
    // Because cache was invalidated mid-flight, staleEnvelope must NOT have cached: countedRepo still runs 1 fresh DB lookup!
    envelopeQueries = 0;
    expect(await runInRegion(region, checkInput, countedRepo)).toMatchObject({ region, outcome: { ok: true, statusCode: 200 } });
    expect(envelopeQueries).toBe(1);

    // KEK rewrap: multi-batch dry-run cursor test (register second region at KEK v1) + live rewrap v1 -> v2.
    const region2 = `w8b-${randomUUID().slice(0, 8)}`;
    expect((await req("/api/operator/managed-probes", "POST", { region: region2, displayName: "Wave8 Second", endpointUrl: `https://probe.example.test/api/probe/${region2}` })).status).toBe(201);
    expect((await req(`/api/operator/managed-probes/${region2}/credentials`, "POST", {})).status).toBe(201);

    activeKekVersion = 2;
    const rewrapDry = await rewrapManagedProbeCredentials({ repo: db!.repo, kekProvider, operatorId, dryRun: true, batchSize: 1, regions: [region, region2] });
    expect(rewrapDry.targetKeyVersion).toBe(2);
    expect(rewrapDry.scanned).toBe(2);
    expect(rewrapDry.rewrapped).toBe(2);

    const rewrapDone = await rewrapManagedProbeCredentials({ repo: db!.repo, kekProvider, operatorId, batchSize: 1, regions: [region, region2] });
    expect(rewrapDone.rewrapped).toBe(2);
    const rewrappedRow = (await db!.query<{ key_version: number }>(
      "select key_version from managed_probe_credential where region = $1 and version_id = $2::uuid",
      [region, v1],
    ))[0];
    expect(rewrappedRow?.key_version).toBe(2);

    invalidateManagedProbeCache(region);
    expect(await runInRegion(region, checkInput, db!.repo)).toMatchObject({ region, outcome: { ok: true, statusCode: 200 } });

    // DB trigger still blocks key_version downgrade (2 -> 1).
    await expect(db!.query(
      "update managed_probe_credential set key_version = 1 where region = $1 and version_id = $2::uuid",
      [region, v1],
    )).rejects.toThrow();

    // /api/operator/probes/:id/deactivate stays disabled for managed probes (cannot wedge region via v1-only route).
    expect((await req(`/api/operator/probes/${region}/deactivate`, "POST", {})).status).toBe(404);

    // Unified /api/operator/audit includes managed probe events AND follows `next` keyset pagination cleanly across them.
    const auditPage1Res = await req(`/api/operator/audit?source=probe&q=${region}&limit=1`, "GET");
    expect(auditPage1Res.status).toBe(200);
    const auditPage1 = (await auditPage1Res.json()) as { events: Array<{ id: string; action: string }>; next: string | null };
    expect(auditPage1.events).toHaveLength(1);
    expect(auditPage1.next).toBeTruthy();
    const auditPage2Res = await req(`/api/operator/audit?source=probe&q=${region}&limit=1&cursor=${encodeURIComponent(auditPage1.next!)}`, "GET");
    expect(auditPage2Res.status).toBe(200);

    const auditRes = await req(`/api/operator/audit?source=probe&q=${region}&limit=50`, "GET");
    expect(auditRes.status).toBe(200);
    const auditActions = ((await auditRes.json()) as { events: Array<{ action: string }> }).events.map((e) => e.action);
    expect(auditActions).toContain("managed_probe.register");
    expect(auditActions).toContain("managed_probe.credential.rewrap");

    // Wait for expiry and run expireManagedProbeCredentials() -> sweeps to revoked, logs 'expire', removes from /api/regions.
    const waitMs = new Date(expiresAt).getTime() + 250 - Date.now();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const swept = await db!.repo.expireManagedProbeCredentials!("system:test-sweeper");
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await db!.repo.managedProbeCredentialState!(region, v1)).toBe("revoked");

    // DB trigger blocks rewrap on revoked row.
    await expect(db!.query(
      "update managed_probe_credential set key_version = 3, nonce = $3, ciphertext = $4 where region = $1 and version_id = $2::uuid",
      [region, v1, Buffer.alloc(12, 9), Buffer.alloc(48, 9)],
    )).rejects.toThrow();

    invalidateManagedProbeCache(region);
    const regAfterExpiry = await (await req("/api/regions", "GET", undefined, userCookie)).json() as { regions: Array<{ id: string }> };
    expect(regAfterExpiry.regions.some((r) => r.id === region)).toBe(false);
  }, 30_000);
});
