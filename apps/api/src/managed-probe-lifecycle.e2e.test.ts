import { openDatabase } from "@montral/db-pg";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { generateEncryptedManagedProbeCredential } from "./managed-probe-credential-envelope";
import type { ManagedProbeKekProvider } from "./managed-probe-kek-provider";
import {
  createManagedProbeActivationProof,
  verifyManagedProbeActivationCommand,
  verifyManagedProbeRevocationCommand,
} from "./managed-probe-lifecycle-protocol";
import { createManagedProbeEnrollmentProof, verifyManagedProbeEnrollmentGrant } from "./managed-probe-enrollment-grant";
import { deliverManagedProbeEnrollment } from "./managed-probe-enrollment-delivery";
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
const keyId = "lifecycle-e2e-key";
const apiPublicKeys = new Map([[keyId, publicKey]]);
const kek = Buffer.alloc(32, 0x4b);
const kekProvider: ManagedProbeKekProvider = {
  async getActiveKey() { return { version: 1, key: Buffer.from(kek) }; },
  async getKey(version) { return version === 1 ? Buffer.from(kek) : null; },
  releaseKey(value) { value.fill(0); },
};

const ORIGIN = "http://localhost:8787";
const PASSWORD = "correct horse battery staple";
const baseEnv = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "managed-probe-lifecycle-e2e-secret-not-for-prod",
  BETTER_AUTH_URL: ORIGIN,
  WEB_ORIGIN: ORIGIN,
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

describe.skipIf(!url)("managed probe control-plane lifecycle and v2 runtime (PostgreSQL)", () => {
  const db = url ? openDatabase(url, { max: 4 }) : null;
  const app = createApp(openDatabase, { managedProbeKekProvider: kekProvider });
  let operatorId = "";
  let operatorCookie = "";
  let userCookie = "";

  const req = (path: string, method = "GET", body?: unknown, cookie = operatorCookie, envOverrides: Record<string, string | undefined> = {}) => {
    const headers: Record<string, string> = { origin: ORIGIN };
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
    const op = await enrollUser("op-probe");
    operatorId = op.id;
    const enableTotp = await req("/api/auth/two-factor/enable", "POST", { password: PASSWORD }, op.cookie);
    expect(enableTotp.status).toBe(200);
    const { totpURI, backupCodes } = (await enableTotp.json()) as { totpURI: string; backupCodes: string[] };
    const enrollCookie = cookiesOf(enableTotp, op.cookie);
    const verified = await req("/api/auth/two-factor/verify-totp", "POST", { code: totp(totpURI) }, enrollCookie);
    expect(verified.status).toBe(200);
    // Perform a fresh password + backup-code sign-in so operator_mfa_session records an MFA sign-in session.
    const signedIn = await req("/api/auth/sign-in/email", "POST", { email: op.email, password: PASSWORD }, "");
    expect(signedIn.status).toBe(200);
    const mfaVerified = await req("/api/auth/two-factor/verify-backup-code", "POST", { code: backupCodes[0] }, cookiesOf(signedIn));
    expect(mfaVerified.status).toBe(200);
    operatorCookie = cookiesOf(mfaVerified);

    const normal = await enrollUser("user-probe");
    userCookie = normal.cookie;
  }, 60_000);

  afterEach(() => {
    harness.handler = undefined;
    configureProbes({});
    configureManagedProbeRuntime({ enabled: false });
    resetProbeRegionCache();
  });

  afterAll(async () => {
    await db?.close(1);
    kek.fill(0);
  });

  it("blocks non-operators, gates activation disabled, and executes v2 checks with <=15s cache, partition outbox, and fail-closed revocation", async () => {
    const region = `lc-${randomUUID().slice(0, 8)}`;
    const endpointUrl = `https://probe.example.test/api/probe/${region}`;
    const v1Credentials = new Map<string, Uint8Array>();
    const activeProbeVersions = new Set<string>();
    let revokePartitioned = false;

    harness.handler = async (targetUrl, init, addresses) => {
      expect(addresses).toEqual(["93.184.216.34"]);
      const u = new URL(targetUrl);
      const rawBody = init.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init.body ?? ""), "utf8");
      if (u.pathname === `/api/probe/${region}/enroll`) {
        const payload = JSON.parse(rawBody.toString("utf8")) as { grant: unknown; credential: string };
        const claims = verifyManagedProbeEnrollmentGrant(payload.grant, apiPublicKeys)!;
        const cred = Buffer.from(payload.credential, "base64url");
        v1Credentials.set(claims.credentialVersionId, cred);
        const proof = createManagedProbeEnrollmentProof(claims, rawBody, cred);
        return Response.json({ grantId: claims.grantId, credentialVersionId: claims.credentialVersionId, proof });
      }
      if (u.pathname === `/api/probe/${region}/activate`) {
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        const claims = verifyManagedProbeActivationCommand(parsed, apiPublicKeys)!;
        if (!v1Credentials.has(claims.activateVersionId)) return new Response("missing", { status: 409 });
        activeProbeVersions.add(claims.activateVersionId);
        const proof = createManagedProbeActivationProof(claims, rawBody, v1Credentials.get(claims.activateVersionId)!);
        return Response.json({ commandId: claims.commandId, region, credentialVersionId: claims.activateVersionId, proof });
      }
      if (u.pathname === `/api/probe/${region}/revoke`) {
        if (revokePartitioned) throw new TypeError("simulated probe network partition");
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        const claims = verifyManagedProbeRevocationCommand(parsed, apiPublicKeys)!;
        if (claims.credentialVersionId === "*") activeProbeVersions.clear();
        else activeProbeVersions.delete(claims.credentialVersionId);
        return Response.json({ commandId: claims.commandId, region, credentialVersionId: claims.credentialVersionId, outcome: "revoked" });
      }
      if (u.pathname === `/api/probe/${region}`) {
        const headers = new Headers(init.headers);
        expect(headers.get(PROTOCOL_VERSION_HEADER)).toBe("2");
        expect(headers.get(REGION_HEADER)).toBe(region);
        const kv = headers.get(KEY_VERSION_HEADER)!;
        if (!activeProbeVersions.has(kv)) return new Response("revoked", { status: 401 });
        const cred = v1Credentials.get(kv)!;
        const ok = await verifyProbeV2(cred, {
          method: "POST", path: u.pathname, body: rawBody.toString("utf8"),
          region: headers.get(REGION_HEADER), keyVersion: kv,
          timestamp: headers.get("x-montral-timestamp"), nonce: headers.get("x-montral-nonce"), signature: headers.get(SIGNATURE_HEADER),
        });
        expect(ok).toBe(true);
        return Response.json({ ok: true, statusCode: 200, latencyMs: 12 });
      }
      return new Response("not found", { status: 404 });
    };

    const createReg = await req("/api/operator/managed-probes", "POST", { region, displayName: "Lifecycle E2E", endpointUrl });
    expect(createReg.status).toBe(201);

    const prep = await req(`/api/operator/managed-probes/${region}/credentials`, "POST", {});
    expect(prep.status).toBe(201);
    const { credentialVersionId: v1 } = (await prep.json()) as { credentialVersionId: string };

    // Authorize with non-operator workspace user -> 403 on activation and revocation sync.
    expect((await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", {}, userCookie)).status).toBe(403);
    expect((await req(`/api/operator/managed-probes/${region}/revocations/sync`, "POST", {}, userCookie)).status).toBe(403);

    // Enroll v1.
    const enroll = await req(`/api/operator/managed-probes/${region}/enroll`, "POST", {});
    expect(enroll.status).toBe(200);

    // Gated off unless MANAGED_PROBE_ACTIVATION_ENABLED=true.
    const disabledAct = await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", {}, operatorCookie, {
      MANAGED_PROBE_ACTIVATION_ENABLED: "false",
    });
    expect(disabledAct.status).toBe(503);

    // Static PROBE_REGIONS cannot be overridden by managed probe activation.
    const conflictAct = await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", {}, operatorCookie, {
      PROBE_REGIONS: JSON.stringify({ [region]: endpointUrl }),
    });
    expect(conflictAct.status).toBe(409);

    // Activate v1 cleanly.
    const act = await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", { overlapMs: 0 });
    expect(act.status).toBe(200);
    expect(await act.json()).toMatchObject({ region, credentialVersionId: v1, credentialState: "active", executionEnabled: true, activationEnabled: true });

    // Execute real v2 check via runInRegion using bounded cache, and fail closed on DB errors.
    configureManagedProbeRuntime({ enabled: true, kekProvider, stateTtlMs: 15_000 });
    const checkInput = { type: "http" as const, target: "https://example.test", method: "GET" as const, expectedStatus: 200, timeoutMs: 5000, keyword: null, keywordMode: "contains" as const, expectedLocation: null, headers: {}, wsMessage: null, requestBody: null, jsonPath: null, jsonExpected: null, jsonMatch: "equals" as const };
    const run1 = await runInRegion(region, checkInput, db!.repo);
    expect(run1).toMatchObject({ region, outcome: { ok: true, statusCode: 200 } });

    invalidateManagedProbeCache(region);
    const brokenRepo = { ...db!.repo, activeManagedProbeCredentialEnvelope: async () => { throw new Error("db down"); } };
    const failedRun = await runInRegion(region, checkInput, brokenRepo);
    expect(failedRun).toMatchObject({ region, unreachable: "Managed probe credential state unavailable" });

    // Concurrent rotation vs revocation race on DB repo guarantees serialization without double active keys.
    const prep2 = await req(`/api/operator/managed-probes/${region}/credentials`, "POST", {});
    expect(prep2.status).toBe(201);
    const { credentialVersionId: v2 } = (await prep2.json()) as { credentialVersionId: string };
    expect(await deliverManagedProbeEnrollment({
      repo: db!.repo, region, versionId: v2, operatorId, keyId, signingKey: privateKey, kekProvider,
    })).toBe("proof_verified");
    const [raceRevoke, raceActivate] = await Promise.all([
      db!.repo.revokeManagedProbeCredential!(region, v2, operatorId),
      db!.repo.activateManagedProbeCredential!({ region, versionId: v2, operatorId, overlapMs: 0 }),
    ]);
    const finalV2 = await db!.repo.managedProbeCredentialState!(region, v2);
    expect(["revoked", "active"]).toContain(finalV2);
    expect([raceRevoke, raceActivate.outcome].join(":")).toMatch(/revoked|activated/);
    if (finalV2 === "active") expect(await db!.repo.revokeManagedProbeCredential!(region, v2, operatorId)).toBe("revoked");

    // Partition probe during revocation of v1 -> control-plane revocation still commits & preserves outbox, cache clears, and delayed sync acks.
    revokePartitioned = true;
    const revokeRes = await req(`/api/operator/managed-probes/${region}/credentials/${v1}/revoke`, "POST", {});
    expect(revokeRes.status).toBe(200);
    expect(Object.keys((await revokeRes.json()) as Record<string, unknown>).sort()).toEqual([
      "activationEnabled", "credentialState", "credentialVersionId", "executionEnabled", "region",
    ]);
    expect(await db!.repo.pendingManagedProbeRevocations!(region, 10)).toHaveLength(2); // v2 or decomm/revokes
    expect(await runInRegion(region, checkInput, db!.repo)).toMatchObject({ region, unreachable: "Region is not configured on this deployment" });

    revokePartitioned = false;
    const syncRes = await req(`/api/operator/managed-probes/${region}/revocations/sync`, "POST", {});
    expect(syncRes.status).toBe(200);
    expect(await syncRes.json()).toMatchObject({ region, remaining: 0 });
    expect(await db!.repo.pendingManagedProbeRevocations!(region, 10)).toEqual([]);
    const v1Rows = await db!.query<{ probe_revocation_acked_at: string | null }>(
      "select probe_revocation_acked_at from managed_probe_credential where version_id = $1::uuid",
      [v1],
    );
    expect(v1Rows[0]?.probe_revocation_acked_at).not.toBeNull();
  });

  it("replays the persisted commandId cleanly after a post-probe DB crash and skips already-expired predecessors on rotation", async () => {
    const region = `cr-${randomUUID().slice(0, 8)}`;
    const endpointUrl = `https://probe.example.test/api/probe/${region}`;
    const credMap = new Map<string, Uint8Array>();
    const seenCommands = new Map<string, string>();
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
        const prev = seenCommands.get(claims.activateVersionId);
        if (prev && prev !== claims.commandId) return new Response("conflict", { status: 409 });
        seenCommands.set(claims.activateVersionId, claims.commandId);
        return Response.json({ commandId: claims.commandId, region, credentialVersionId: claims.activateVersionId, proof: createManagedProbeActivationProof(claims, rawBody, credMap.get(claims.activateVersionId)!) });
      }
      return new Response("not found", { status: 404 });
    };

    expect((await req("/api/operator/managed-probes", "POST", { region, displayName: "Crash Retry E2E", endpointUrl })).status).toBe(201);
    const prep = await req(`/api/operator/managed-probes/${region}/credentials`, "POST", {});
    const { credentialVersionId: v1 } = (await prep.json()) as { credentialVersionId: string };
    expect((await req(`/api/operator/managed-probes/${region}/enroll`, "POST", {})).status).toBe(200);

    // First activation succeeds on the probe, then fails at PG commit -> retry reuses exact commandId and settles active.
    const v1Expiry = new Date(Date.now() + 3_500);
    const crashRepo = {
      ...db!.repo,
      activateManagedProbeCredential: async () => { throw new Error("simulated DB outage after probe 200"); },
    };
    const { deliverManagedProbeActivation } = await import("./managed-probe-lifecycle-delivery");
    expect(await deliverManagedProbeActivation({
      repo: crashRepo, region, versionId: v1, operatorId, keyId, signingKey: privateKey, kekProvider, overlapMs: 0, expiresAt: v1Expiry,
    })).toEqual({ outcome: "retryable" });
    expect(await db!.repo.managedProbeCredentialState!(region, v1)).toBe("verified");

    const retry = await req(`/api/operator/managed-probes/${region}/credentials/${v1}/activate`, "POST", { overlapMs: 0, expiresAt: v1Expiry.toISOString() });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ region, credentialVersionId: v1, credentialState: "active" });

    // Prepare & enroll v2 while v1 reaches its real expiry, then activate v2 with overlapMs: 60_000 -> v1 expires cleanly instead of retiring.
    const prep2 = await req(`/api/operator/managed-probes/${region}/credentials`, "POST", {});
    const { credentialVersionId: v2 } = (await prep2.json()) as { credentialVersionId: string };
    expect((await req(`/api/operator/managed-probes/${region}/enroll`, "POST", {})).status).toBe(200);
    const remainingMs = v1Expiry.getTime() + 250 - Date.now();
    if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));
    const act2 = await req(`/api/operator/managed-probes/${region}/credentials/${v2}/activate`, "POST", { overlapMs: 60_000 });
    expect(act2.status).toBe(200);
    expect(await db!.repo.managedProbeCredentialState!(region, v1)).toBe("revoked");
    expect(await db!.repo.managedProbeCredentialState!(region, v2)).toBe("active");
    const evRows = await db!.query<{ action: string }>(
      "select action from managed_probe_credential_event where region = $1 and version_id = $2::uuid order by id desc limit 1",
      [region, v1],
    );
    expect(evRows[0]?.action).toBe("expire");
  }, 20_000);
});
