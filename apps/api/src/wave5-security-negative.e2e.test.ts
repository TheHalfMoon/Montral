import { createHmac, timingSafeEqual } from "node:crypto";
import { openDatabase } from "@montral/db-pg";
import { describe, expect, it } from "vitest";
import { signStandardWebhook } from "./alerts";
import { createApp } from "./app";
import { montralEdition } from "./montral-edition";
import { BlockedTarget, configureNetGuard, guardAddresses, guardedFetch, targetProblem, urlProblem } from "./netguard";
import { migrateMontralSchema } from "./schema-migrate";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave5-sec-e2e-auth-val",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

function verifyStandardWebhook(payload: string, msgId: string, timestampStr: string, headerSig: string, whSecret: string, nowSec: number, maxAgeSec = 300): boolean {
  const ts = Number(timestampStr);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxAgeSec) return false;
  if (!whSecret.startsWith("whsec_")) return false;
  const keyBuf = Buffer.from(whSecret.slice(6), "base64");
  const expected = `v1,${createHmac("sha256", keyBuf).update(`${msgId}.${timestampStr}.${payload}`).digest("base64")}`;
  return headerSig.split(/\s+/).some((candidate) => {
    const a = Buffer.from(candidate);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

describe.skipIf(!url)("Wave 5: Negative security controls — SSRF, CSRF, CSV injection, cross-tenant, and HMAC tamper", () => {
  it("enforces SSRF guards, CSRF origin/fetch-site checks, CSV formula neutralization, cross-tenant isolation, and HMAC verification", async () => {
    const db = openDatabase(url!, { max: 2 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const call = async (
      cookie: string,
      method: string,
      path: string,
      body?: unknown,
      ip = "198.51.100.248",
      headersOverride: Record<string, string> = {},
      allowPrivate = true,
    ) => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            origin,
            "x-forwarded-for": ip,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...headersOverride,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        { ...env, ALLOW_PRIVATE_TARGETS: allowPrivate ? "true" : "false" } as never,
      );
      const text = await r.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* plain or csv */
      }
      return {
        status: r.status,
        headers: r.headers,
        text,
        body: parsed,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };

    const signup = async (tag: string, ip: string) => {
      const r = await call("", "POST", "/auth/sign-up/email", {
        email: `w5-${tag}-${crypto.randomUUID()}@example.com`,
        name: `User ${tag}`,
        password: "correct horse battery",
      }, ip);
      expect(r.status).toBe(200);
      return r.cookie;
    };

    try {
      const cookieA = await signup("orgA", "198.51.100.248");
      const cookieB = await signup("orgB", "198.51.100.249");
      const meA = (await call(cookieA, "GET", "/me")).body;
      const orgA = meA.organization.id as string;

      // 1. CSRF / Cross-Origin write refusal for session-cookie requests
      const evilOrigin = await app.fetch(
        new Request(`${origin}/api/monitors`, {
          method: "POST",
          headers: {
            cookie: cookieA,
            origin: "https://attacker.invalid",
            "x-forwarded-for": "198.51.100.248",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "CSRF Test", type: "http", target: "https://example.com" }),
        }),
        env as never,
      );
      expect(evilOrigin.status).toBe(403);

      const nullOrigin = await app.fetch(
        new Request(`${origin}/api/settings`, {
          method: "PATCH",
          headers: {
            cookie: cookieA,
            origin: "null",
            "x-forwarded-for": "198.51.100.248",
            "content-type": "application/json",
          },
          body: JSON.stringify({ incidentRetentionDays: 90 }),
        }),
        env as never,
      );
      expect(nullOrigin.status).toBe(403);

      const crossSiteFetch = await app.fetch(
        new Request(`${origin}/api/monitors`, {
          method: "POST",
          headers: {
            cookie: cookieA,
            "sec-fetch-site": "cross-site",
            "x-forwarded-for": "198.51.100.248",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "SecFetchSite Test", type: "http", target: "https://example.com" }),
        }),
        env as never,
      );
      expect(crossSiteFetch.status).toBe(403);

      // 2. SSRF / Private & metadata target refusal when ALLOW_PRIVATE_TARGETS is disabled
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "false" });
      for (const badUrl of [
        "http://127.0.0.1:8080/health",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal",
        "http://192.168.1.10/admin",
        "http://[::1]/health",
        "http://2130706433/health",
        "http://localhost/metrics",
        "http://metadata.google.internal/computeMetadata/v1/",
      ]) {
        expect(await urlProblem(badUrl)).not.toBeNull();
        expect(await targetProblem("http", badUrl)).not.toBeNull();
        const monReject = await call(cookieA, "POST", "/monitors", { name: "SSRF Probe", type: "http", target: badUrl }, "198.51.100.248", {}, false);
        expect(monReject.status).toBe(400);
        const hookReject = await call(cookieA, "POST", "/channels", { type: "webhook", name: "SSRF Hook", config: { url: badUrl } }, "198.51.100.248", {}, false);
        expect(hookReject.status).toBe(400);
      }
      await expect(guardAddresses("169.254.169.254", true)).rejects.toThrow(BlockedTarget);
      await expect(guardedFetch("http://169.254.169.254/latest/meta-data/", {}, { publicOnly: true })).rejects.toThrow(BlockedTarget);

      // Restore ALLOW_PRIVATE_TARGETS for local test resource creation
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

      // 3. CSV Formula injection neutralization across SLO CSV & Audit CSV exports
      const formulaName = "=cmd|'/C calc'!A0";
      const monA = await call(cookieA, "POST", "/monitors", {
        name: formulaName,
        type: "http",
        target: "https://example.com/health",
        sloTargetPct: 99.9,
        sloWindowDays: 30,
      });
      expect(monA.status).toBe(201);
      const monAId = monA.body.id as string;

      const sloCsv = await call(cookieA, "GET", `/monitors/${monAId}/slo?format=csv`);
      expect(sloCsv.status).toBe(200);
      expect(sloCsv.headers.get("content-type")).toContain("text/csv");
      expect(sloCsv.text).toContain("'=cmd|");
      expect(sloCsv.text).not.toContain(",=cmd|");

      // Trigger formula-prefixed API key actor in audit export
      const keyFormula = await call(cookieA, "POST", "/auth/api-key/create", {
        name: "@SUM(A1:A2)",
        metadata: { organizationId: orgA },
      });
      expect(keyFormula.status).toBe(200);
      await call("", "POST", "/monitors", { name: "Trigger Event", type: "http", target: "https://example.com/a" }, "198.51.100.248", {
        "x-api-key": keyFormula.body.key,
      });
      const auditCsv = await call(cookieA, "GET", "/audit-events/export?format=csv");
      expect(auditCsv.status).toBe(200);
      expect(auditCsv.headers.get("content-type")).toContain("text/csv");
      expect(auditCsv.text).toContain("'@SUM(A1:A2)");
      expect(auditCsv.text).not.toContain(",@SUM(A1:A2),");

      // 4. Cross-tenant isolation: Org B cannot read, mutate, delete, rotate, or export Org A assets
      const chA = await call(cookieA, "POST", "/channels", { type: "webhook", name: "OrgA Hook", config: { url: "https://hooks.example.com/a" } });
      expect(chA.status).toBe(201);
      const spA = await call(cookieA, "POST", "/status-pages", { slug: `w5-${crypto.randomUUID().slice(0, 8)}`, title: "OrgA Page", monitorIds: [monAId] });
      expect(spA.status).toBe(201);
      const incA = await call(cookieA, "POST", "/incidents", { title: "OrgA Incident", monitorId: monAId });
      expect(incA.status).toBe(201);

      expect((await call(cookieB, "GET", `/monitors/${monAId}`, undefined, "198.51.100.249")).status).toBe(404);
      expect((await call(cookieB, "PATCH", `/monitors/${monAId}`, { name: "Hijack" }, "198.51.100.249")).status).toBe(404);
      const crossDelMon = await call(cookieB, "DELETE", `/monitors/${monAId}`, undefined, "198.51.100.249");
      expect([204, 404]).toContain(crossDelMon.status);
      expect((await call(cookieA, "GET", `/monitors/${monAId}`)).status).toBe(200);
      expect((await call(cookieB, "GET", `/incidents/${incA.body.id}`, undefined, "198.51.100.249")).status).toBe(404);
      expect((await call(cookieB, "POST", `/channels/${chA.body.id}/rotate-secret`, { overlapHours: 1 }, "198.51.100.249")).status).toBe(404);
      const crossDelCh = await call(cookieB, "DELETE", `/channels/${chA.body.id}`, undefined, "198.51.100.249");
      expect([204, 404]).toContain(crossDelCh.status);
      expect(((await call(cookieA, "GET", "/channels")).body as any[]).some((c) => c.id === chA.body.id)).toBe(true);
      expect((await call(cookieB, "GET", `/status-pages/${spA.body.id}`, undefined, "198.51.100.249")).status).toBe(404);

      const spoofExport = await call(cookieB, "GET", "/workspace/export", undefined, "198.51.100.249", { "x-organization-id": orgA });
      expect(spoofExport.status).toBe(200);
      expect(spoofExport.body.organization.id).not.toBe(orgA);
      expect(spoofExport.text).not.toContain(monAId);

      // 5. Standard Webhooks negative signature / replay-window checks
      const whSecret = `whsec_${Buffer.from("wave5-hmac-seed-value").toString("base64")}`;
      const bodyStr = JSON.stringify({ event: "incident.opened", id: "inc_1" });
      const msgId = "msg_wave5_neg";
      const nowSec = Math.floor(Date.now() / 1000);
      const signed = await signStandardWebhook(bodyStr, [whSecret], { id: msgId, timestamp: nowSec });

      expect(verifyStandardWebhook(bodyStr, msgId, signed["webhook-timestamp"], signed["webhook-signature"], whSecret, nowSec)).toBe(true);
      expect(verifyStandardWebhook(bodyStr.replace("inc_1", "inc_2"), msgId, signed["webhook-timestamp"], signed["webhook-signature"], whSecret, nowSec)).toBe(false);
      expect(verifyStandardWebhook(bodyStr, msgId, signed["webhook-timestamp"], signed["webhook-signature"], whSecret, nowSec + 600)).toBe(false);
      expect(verifyStandardWebhook(bodyStr, msgId, signed["webhook-timestamp"], signed["webhook-signature"], `whsec_${Buffer.from("wrong-hmac-seed-value").toString("base64")}`, nowSec)).toBe(false);
    } finally {
      configureNetGuard({});
      await db.close(3);
    }
  });
});
