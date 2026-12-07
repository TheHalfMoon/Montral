import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCheck } from "./checker";
import { configureNetGuard } from "./netguard";
import { pinnedFetch, type FetchTimings } from "./pinnedfetch";
import { configureProbes, outcomeOf, resetProbeCapabilities, runInRegion } from "./probes";
import { parseCheck } from "../../probe/src/handler";

describe("HTTP phase timings, response headers, and maxRedirects assertions", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "text/plain", "x-service-state": "ready" });
        res.end(req.method === "HEAD" ? undefined : "healthy");
        return;
      }
      if (req.url === "/redir-1") {
        res.writeHead(302, { location: "/redir-2" });
        res.end();
        return;
      }
      if (req.url === "/redir-2") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      if (req.url === "/final") {
        res.writeHead(200, { "content-type": "text/plain", "x-hop-count": "2" });
        res.end("arrived");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "false" });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("records phase timings (connectMs/ttfbMs) and validates case-insensitive header name and trimmed value", async () => {
    const pinnedTimings: FetchTimings = {};
    const pinnedRes = await pinnedFetch(`${baseUrl}/ok`, { method: "GET" }, ["127.0.0.1"], pinnedTimings);
    await pinnedRes.body?.cancel();
    expect(pinnedRes.status).toBe(200);
    expect(typeof pinnedTimings.connectMs).toBe("number");
    expect(pinnedTimings.connectMs!).toBeGreaterThanOrEqual(0);
    expect(typeof pinnedTimings.ttfbMs).toBe("number");
    expect(pinnedTimings.ttfbMs!).toBeGreaterThanOrEqual(0);

    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const passPresence = await runCheck({
      type: "http",
      target: `${baseUrl}/ok`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      expectedHeaderName: "X-Service-State",
    });
    expect(passPresence.ok).toBe(true);
    expect(typeof passPresence.latencyMs).toBe("number");
    expect(typeof passPresence.ttfbMs).toBe("number");
    expect(passPresence.ttfbMs!).toBeGreaterThanOrEqual(0);

    const passExact = await runCheck({
      type: "http",
      target: `${baseUrl}/ok`,
      method: "HEAD",
      expectedStatus: 200,
      timeoutMs: 5000,
      expectedHeaderName: "x-service-state",
      expectedHeaderValue: "  ready  ",
    });
    expect(passExact.ok).toBe(true);

    const failMissing = await runCheck({
      type: "http",
      target: `${baseUrl}/ok`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      expectedHeaderName: "x-missing",
    });
    expect(failMissing.ok).toBe(false);
    expect(failMissing.error).toContain('Expected response header "x-missing" not present');

    const failValue = await runCheck({
      type: "http",
      target: `${baseUrl}/ok`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      expectedHeaderName: "x-service-state",
      expectedHeaderValue: "degraded",
    });
    expect(failValue.ok).toBe(false);
    expect(failValue.error).toContain('to equal "degraded", got "ready"');
  });

  it("enforces per-monitor maxRedirects limit while following redirects", async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const blockedZero = await runCheck({
      type: "http",
      target: `${baseUrl}/redir-1`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      maxRedirects: 0,
    });
    expect(blockedZero.ok).toBe(false);
    expect(blockedZero.error).toContain("Too many redirects");

    const blockedOne = await runCheck({
      type: "http",
      target: `${baseUrl}/redir-1`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      maxRedirects: 1,
    });
    expect(blockedOne.ok).toBe(false);
    expect(blockedOne.error).toContain("Too many redirects");

    const allowedTwo = await runCheck({
      type: "http",
      target: `${baseUrl}/redir-1`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      maxRedirects: 2,
      expectedHeaderName: "x-hop-count",
      expectedHeaderValue: "2",
    });
    expect(allowedTwo.ok).toBe(true);
    expect(allowedTwo.statusCode).toBe(200);
  });

  it("blocks private targets even when maxRedirects is configured and validates probe parseCheck inputs", async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "false" });
    const ssrf = await runCheck({
      type: "http",
      target: `${baseUrl}/ok`,
      method: "GET",
      expectedStatus: 200,
      timeoutMs: 5000,
      maxRedirects: 3,
    });
    expect(ssrf.ok).toBe(false);
    expect(ssrf.error).toContain("private or internal");

    expect(parseCheck({
      type: "http", target: "https://1.1.1.1", method: "GET", expectedStatus: 200, timeoutMs: 5000,
      expectedHeaderName: "X-Check", expectedHeaderValue: "ok", maxRedirects: 2,
    })).toMatchObject({ input: { expectedHeaderName: "X-Check", expectedHeaderValue: "ok", maxRedirects: 2 } });
    expect(parseCheck({
      type: "http", target: "https://1.1.1.1", method: "GET", expectedStatus: 200, timeoutMs: 5000,
      expectedHeaderName: "Bad Header",
    })).toHaveProperty("error");
    expect(parseCheck({
      type: "http", target: "https://1.1.1.1", method: "GET", expectedStatus: 200, timeoutMs: 5000,
      maxRedirects: 11,
    })).toHaveProperty("error");
  });

  it("sanitizes untrusted probe outcome timings/statusCodes and enforces HTTP_ASSERTION_CAPABILITY on remote probes", async () => {
    expect(outcomeOf({
      ok: true, statusCode: 200, latencyMs: 42.9, dnsMs: 1.8, connectMs: 0, tlsMs: 3, ttfbMs: 10.2,
    })).toEqual({
      ok: true, statusCode: 200, latencyMs: 42, dnsMs: 1, connectMs: 0, tlsMs: 3, ttfbMs: 10,
    });
    expect(outcomeOf({
      ok: false, statusCode: 99, latencyMs: -5, dnsMs: Number.NaN, connectMs: Number.POSITIVE_INFINITY,
      tlsMs: 2_147_483_648, ttfbMs: 5, error: "bad",
    })).toEqual({
      ok: false, ttfbMs: 5, error: "bad",
    });
    expect(outcomeOf({ ok: true, statusCode: 600 })).toEqual({ ok: true });
    expect(outcomeOf({ ok: true, statusCode: 200.5 })).toEqual({ ok: true });

    let capabilities = ["http-request-body-v1", "http-json-assertion-v1"];
    let postCount = 0;
    const probeServer = createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, region: "us-east", capabilities }));
        return;
      }
      postCount++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, statusCode: 200, latencyMs: 15, ttfbMs: 9, dnsMs: -1, tlsMs: 2_147_483_999 }));
    });
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const probePort = (probeServer.address() as AddressInfo).port;
    const testProbeKey = "cap-test-probe-signing-key";
    try {
      configureProbes({
        PROBE_REGIONS: JSON.stringify({ "us-east": `http://127.0.0.1:${probePort}/` }),
        PROBE_SECRET: testProbeKey,
      });
      resetProbeCapabilities();

      const missingHeaderCap = await runInRegion("us-east", {
        type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000,
        expectedHeaderName: "x-test",
      });
      expect(missingHeaderCap).toEqual({
        region: "us-east",
        unreachable: "Probe upgrade required for HTTP response header and redirect assertions",
      });

      const missingRedirectCap = await runInRegion("us-east", {
        type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000,
        maxRedirects: 2,
      });
      expect(missingRedirectCap).toEqual({
        region: "us-east",
        unreachable: "Probe upgrade required for HTTP response header and redirect assertions",
      });
      expect(postCount).toBe(0);

      capabilities = ["http-request-body-v1", "http-json-assertion-v1", "http-header-redirect-v1"];
      const capableRun = await runInRegion("us-east", {
        type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000,
        expectedHeaderName: "x-test", maxRedirects: 2,
      });
      expect(postCount).toBe(1);
      expect(capableRun).toEqual({
        region: "us-east",
        outcome: { ok: true, statusCode: 200, latencyMs: 15, ttfbMs: 9 },
      });
    } finally {
      configureProbes({});
      resetProbeCapabilities();
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }
  });
});
