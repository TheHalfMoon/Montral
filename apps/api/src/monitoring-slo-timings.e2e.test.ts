import { openDatabase } from "@montral/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "slo-timings-e2e-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin, TRUST_PROXY: "true" };

describe.skipIf(!url)("monitoring percentiles, SLO error budgets, HTTP assertions, and status-page showLatency", () => {
  it("computes p50/p95/p99, enforces SLO/header/maxRedirects validation, exports formula-safe CSV, and exposes showLatency on public status pages", async () => {
    const db = openDatabase(url!, { max: 2 });
    const app = createApp(openDatabase);
    const call = async (cookie: string, method: string, path: string, body?: unknown, ip = "198.51.100.241") => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: { cookie, origin, "x-forwarded-for": ip, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env as never,
      );
      const text = await r.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* CSV or plain text */ }
      return {
        status: r.status,
        headers: r.headers,
        text,
        body: json,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };
    const signup = async (tag: string, ip: string) => {
      const r = await call("", "POST", "/auth/sign-up/email", {
        email: `slo-${tag}-${crypto.randomUUID()}@example.com`,
        name: `User ${tag}`,
        password: "correct horse battery",
      }, ip);
      expect(r.status).toBe(200);
      return r.cookie;
    };

    try {
      const ownerCookie = await signup("owner", "198.51.100.241");
      const otherCookie = await signup("other", "198.51.100.242");

      // Validation refusals: non-HTTP monitor with HTTP assertions, orphan header value, CRLF, out-of-range SLO/redirects
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "TCP invalid header", type: "tcp", target: "1.1.1.1:80", expectedHeaderName: "X-Ok",
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "TCP invalid redirects", type: "tcp", target: "1.1.1.1:80", maxRedirects: 2,
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Orphan header value", type: "http", target: "https://1.1.1.1", expectedHeaderValue: "ok",
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Bad header name", type: "http", target: "https://1.1.1.1", expectedHeaderName: "Bad Header",
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Bad header value", type: "http", target: "https://1.1.1.1", expectedHeaderName: "X-Test", expectedHeaderValue: "a\r\nb",
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Bad maxRedirects", type: "http", target: "https://1.1.1.1", maxRedirects: 11,
      })).status).toBe(400);
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Bad SLO", type: "http", target: "https://1.1.1.1", sloTargetPct: 49,
      })).status).toBe(400);

      // Formula-named monitor to verify CSV formula neutralization in /slo?format=csv
      const createRes = await call(ownerCookie, "POST", "/monitors", {
        name: "=CMD|'/C calc'!A0",
        type: "http",
        target: "https://1.1.1.1/health",
        sloTargetPct: 95,
        sloWindowDays: 30,
        expectedHeaderName: "X-Healthy",
        expectedHeaderValue: "1",
        maxRedirects: 2,
      });
      expect(createRes.status).toBe(201);
      const monId = createRes.body.id as string;
      expect(createRes.body).toMatchObject({
        sloTargetPct: 95,
        sloWindowDays: 30,
        expectedHeaderName: "X-Healthy",
        expectedHeaderValue: "1",
        maxRedirects: 2,
      });

      // Unconfigured / insufficient_data before checks exist
      const initialSlo = await call(ownerCookie, "GET", `/monitors/${monId}/slo`);
      expect(initialSlo.status).toBe(200);
      expect(initialSlo.body).toMatchObject({ targetPct: 95, windowDays: 30, totalChecks: 0, status: "insufficient_data" });

      // Cross-tenant isolation on /slo
      expect((await call(otherCookie, "GET", `/monitors/${monId}/slo`)).status).toBe(404);
      expect((await call(ownerCookie, "GET", `/monitors/${monId}/slo?windowDays=14`)).status).toBe(400);
      expect((await call(ownerCookie, "GET", `/monitors/${monId}/slo?format=xml`)).status).toBe(400);

      // Record 19 OK checks (latencies 10..190) + 1 failed check (2000ms) -> 95.0% achieved, 100% of 5% budget used -> warning
      for (let i = 1; i <= 19; i++) {
        await db.repo.recordCheck({
          monitorId: monId,
          ok: true,
          statusCode: 200,
          latencyMs: i * 10,
          dnsMs: 3,
          connectMs: 7,
          tlsMs: 12,
          ttfbMs: 20,
        });
      }
      await db.repo.recordCheck({
        monitorId: monId,
        ok: false,
        statusCode: 503,
        latencyMs: 2000,
        dnsMs: 4,
        connectMs: 8,
        tlsMs: 14,
        ttfbMs: 1995,
        error: "Expected 200, got 503",
      });

      const detail = await call(ownerCookie, "GET", `/monitors/${monId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.stats.p50).toBeTypeOf("number");
      expect(detail.body.stats.p95).toBeTypeOf("number");
      expect(detail.body.stats.p99).toBeTypeOf("number");
      expect(detail.body.stats.p50).toBeLessThanOrEqual(detail.body.stats.p95);
      expect(detail.body.stats.p95).toBeLessThanOrEqual(detail.body.stats.p99);
      expect(detail.body.stats.p95_7d).toBe(detail.body.stats.p95);
      expect(detail.body.results[0]).toMatchObject({ dnsMs: 4, connectMs: 8, tlsMs: 14, ttfbMs: 1995 });
      expect(detail.body.slo).toMatchObject({
        targetPct: 95,
        totalChecks: 20,
        successfulChecks: 19,
        failedChecks: 1,
        achievedPct: 95,
        errorBudgetAllowedFailures: 1,
        errorBudgetUsedPct: 100,
        errorBudgetRemainingPct: 0,
        status: "warning",
      });

      // Trigger one more failure -> 90.48% achieved vs 95% target -> exhausted
      await db.repo.recordCheck({ monitorId: monId, ok: false, statusCode: 500, latencyMs: 300, error: "500" });
      const exhausted = await call(ownerCookie, "GET", `/monitors/${monId}/slo?windowDays=30`);
      expect(exhausted.status).toBe(200);
      expect(exhausted.body).toMatchObject({ totalChecks: 21, failedChecks: 2, status: "exhausted" });
      expect(exhausted.body.errorBudgetUsedPct).toBeGreaterThan(100);
      expect(exhausted.body.errorBudgetRemainingPct).toBe(0);

      // CSV export neutralizes leading '=' formula
      const csvRes = await call(ownerCookie, "GET", `/monitors/${monId}/slo?windowDays=30&format=csv`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get("content-type")).toContain("text/csv");
      expect(csvRes.text).toContain("'=CMD|'/C calc'!A0");

      // Public status-page showLatency verification (plus domain component stays null)
      const domRes = await call(ownerCookie, "POST", "/monitors", { name: "Domain", type: "domain", target: "example.com" });
      expect(domRes.status).toBe(201);
      await db.repo.recordCheck({ monitorId: domRes.body.id, ok: true, latencyMs: 50 });

      const pageRes = await call(ownerCookie, "POST", "/status-pages", {
        slug: `latency-${crypto.randomUUID().slice(0, 8)}`,
        title: "Latency Status",
        showLatency: true,
        monitorIds: [monId, domRes.body.id],
      });
      expect(pageRes.status).toBe(201);
      const pubOn = await call("", "GET", `/public/status/${pageRes.body.slug}`);
      expect(pubOn.status).toBe(200);
      expect(pubOn.body.page.showLatency).toBe(true);
      const httpComp = pubOn.body.components.find((c: any) => c.id === monId);
      const domComp = pubOn.body.components.find((c: any) => c.id === domRes.body.id);
      expect(httpComp.latencyMs).toBeTypeOf("number");
      expect(httpComp.latencyP95Ms).toBeTypeOf("number");
      expect(domComp.latencyMs).toBeNull();

      // Turning showLatency off omits component latency fields
      expect((await call(ownerCookie, "PATCH", `/status-pages/${pageRes.body.id}`, { showLatency: false })).status).toBe(200);
      const pubOff = await call("", "GET", `/public/status/${pageRes.body.slug}`);
      expect(pubOff.status).toBe(200);
      expect(pubOff.body.components.find((c: any) => c.id === monId).latencyMs).toBeUndefined();
    } finally {
      await db.close(2);
    }
  }, 60_000);
});
