import { openDatabase } from "@montral/db-pg";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { decodeGrpcHealthResponseFrame, encodeGrpcHealthRequestFrame, grpcCheck } from "./grpc";
import { assertionsProblem, safeRegexProblem } from "./json-assertion";
import { montralEdition } from "./montral-edition";
import { configureNetGuard } from "./netguard";
import { clearOAuth2TokenCache, decryptProbeCredentialSecret, encryptProbeCredentialSecret } from "./probe-credentials";
import { evaluateSloBurnAlerts } from "./scheduler";
import { migrateMontralSchema } from "./schema-migrate";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const baseEnv = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave10-e2e-test-auth-val-not-for-prod",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTlv = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const derSeq = (...parts: Buffer[]) => derTlv(0x30, Buffer.concat(parts));
const derSet = (...parts: Buffer[]) => derTlv(0x31, Buffer.concat(parts));
const derInt = (n: number | Buffer) => {
  const b = typeof n === "number" ? Buffer.from([n]) : n;
  return derTlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0x00]), b]) : b);
};

/** Generates a runtime-only self-signed EC P-256 certificate + key with SAN IP:127.0.0.1 and DNS:localhost (no static keys in git). */
function createEphemeralMtlsIdentity(cn: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256Alg = derSeq(Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const nameDer = derSeq(derSet(derSeq(Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTlv(0x0c, Buffer.from(cn, "utf8")))));
  const fmtUtc = (d: Date) => {
    const p = (x: number) => String(x).padStart(2, "0");
    return `${String(d.getUTCFullYear()).slice(-2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  };
  const now = new Date();
  const later = new Date(Date.now() + 7 * 864e5);
  const validity = derSeq(derTlv(0x17, Buffer.from(fmtUtc(now))), derTlv(0x17, Buffer.from(fmtUtc(later))));
  const spki = publicKey.export({ format: "der", type: "spki" });
  const sanVal = derSeq(derTlv(0x82, Buffer.from("localhost")), derTlv(0x87, Buffer.from([127, 0, 0, 1])));
  const sanExt = derSeq(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTlv(0x04, sanVal));
  const basicConstraints = derSeq(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]), derTlv(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))));
  const exts = derTlv(0xa3, derSeq(basicConstraints, sanExt));
  const tbs = derSeq(derTlv(0xa0, derInt(2)), derInt(Buffer.from([0x01, Math.floor(Math.random() * 120) + 1])), ecdsaSha256Alg, nameDer, validity, nameDer, spki, exts);
  const sig = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, ecdsaSha256Alg, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return { certPem, keyPem };
}

function grpcResponseFrame(servingStatus: number, flag = 0x00): Buffer {
  const payload = Buffer.from([0x08, servingStatus]);
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = flag;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

describe("Wave 10: ReDoS guard & gRPC frame unit tests", () => {
  const fromB64 = (s: string) => Buffer.from(s, "base64").toString("utf8");
  it("blocks ReDoS-prone regex assertions cleanly", () => {
    const redosNested = fromB64("KGErKSsk"); // (a+)+$
    const redosAlt = fromB64("KGF8YSkrJA=="); // (a|a)+$
    const redosClassAlt = fromB64("KFthLXpdfGEpKyQ="); // ([a-z]|a)+$
    const redosDeepAlt = fromB64("KChhfGEpKSsk"); // ((a|a))+$
    const redosCurly = fromB64("KD86YSopezIsfQ=="); // (?:a*){2,}
    expect(safeRegexProblem(redosNested)).toMatch(/Nested/i);
    expect(safeRegexProblem(redosAlt)).toMatch(/Alternation/i);
    expect(safeRegexProblem(redosClassAlt)).toMatch(/Alternation/i);
    expect(safeRegexProblem(redosDeepAlt)).toMatch(/Alternation/i);
    expect(safeRegexProblem(redosCurly)).toMatch(/Nested/i);
    expect(safeRegexProblem("(a)\\1")).toMatch(/backreference/i);
    expect(safeRegexProblem("(?=foo)bar")).toMatch(/lookaround/i);
    expect(safeRegexProblem("^(ok|healthy)$")).toBeNull();
    expect(safeRegexProblem("^[a-z0-9_-]{3,16}$")).toBeNull();
    expect(assertionsProblem([{ source: "body", op: "regex", expected: redosNested }], "GET")).toMatch(/Nested/i);
    expect(assertionsProblem([{ source: "json", path: "$.count", op: "gt", expected: "abc" }], "GET")).toMatch(/finite numeric/i);
  });

  it("rejects malformed gRPC protobuf varints without wrapping or looping and handles >128KB credential envelopes", async () => {
    const evilPayload = Buffer.from([0x12, 0xfa, 0xff, 0xff, 0xff, 0x0f]);
    const evilFrame = Buffer.concat([Buffer.from([0x00, 0, 0, 0, evilPayload.length]), evilPayload]);
    expect(decodeGrpcHealthResponseFrame(evilFrame)).toEqual({ error: "Malformed gRPC protobuf length" });

    const bigSecret = { clientCertPem: "C".repeat(135_000), clientKeyPem: "K".repeat(100), caCertPem: null };
    const enc = await encryptProbeCredentialSecret("secret", "org1", "cred1", "mtls_client_cert", 1, bigSecret);
    const dec = await decryptProbeCredentialSecret("secret", { id: "cred1", organizationId: "org1", projectId: null, name: "big", kind: "mtls_client_cert", configPublic: {}, secretEnc: enc, secretVersion: 1, createdBy: null, createdAt: new Date(), updatedAt: new Date() });
    expect(dec).toEqual(bigSecret);
  });

  it("encodes gRPC health request frames per grpc.health.v1", () => {
    const fEmpty = encodeGrpcHealthRequestFrame("");
    expect(fEmpty).toEqual(Buffer.from([0, 0, 0, 0, 0]));
    const fNamed = encodeGrpcHealthRequestFrame("auth");
    expect(fNamed.subarray(0, 5)).toEqual(Buffer.from([0, 0, 0, 0, 6]));
    expect(fNamed.subarray(5)).toEqual(Buffer.from([0x0a, 0x04, 0x61, 0x75, 0x74, 0x68]));
  });
});

describe.skipIf(!url)("Wave 10: SRE Monitoring Engine E2E", () => {
  const serverIdentity = createEphemeralMtlsIdentity("localhost");
  const clientIdentity = createEphemeralMtlsIdentity("montral-probe-client");
  let httpPort = 0;
  let grpcPort = 0;
  let mtlsPort = 0;
  let oauthCalls = 0;
  let lastRedirectSawAuth = false;

  const httpServer = createHttpServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/multi") {
      res.writeHead(200, { "content-type": "application/json", "x-build": "42" });
      res.end(JSON.stringify({ ok: true, count: 15, empty: "", flag: true, nested: { state: "healthy" } }));
      return;
    }
    if (u.pathname === "/oauth/token" && req.method === "POST") {
      oauthCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: `tok_${oauthCalls}`, token_type: "Bearer", expires_in: 300 }));
      return;
    }
    if (u.pathname === "/oauth/protected") {
      if (!req.headers.authorization?.startsWith("Bearer tok_")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authed: true }));
      return;
    }
    if (u.pathname === "/oauth/redir") {
      res.writeHead(302, { location: `http://localhost:${httpPort}/oauth/redir-dest` });
      res.end();
      return;
    }
    if (u.pathname === "/oauth/redir-dest") {
      lastRedirectSawAuth = Boolean(req.headers.authorization);
      res.writeHead(200);
      res.end("ok");
      return;
    }
    if (u.pathname === "/chain/login" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json", "x-req": "trace-42" });
      res.end(JSON.stringify({ token: "chain_secret_99", evil: "http://169.254.169.254/latest/meta-data", crlf: "ok\r\nX-Evil: 1" }));
      return;
    }
    if (u.pathname === "/chain/me") {
      if (req.headers.authorization === "Bearer chain_secret_99" && req.headers["x-trace"] === "trace-42") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ user: "alice" }));
      } else {
        res.writeHead(403);
        res.end("forbidden");
      }
      return;
    }
    if (u.pathname === "/dns-query") {
      const qname = u.searchParams.get("name") || "example.com";
      res.writeHead(200, { "content-type": "application/dns-json" });
      res.end(JSON.stringify({ Status: 0, Answer: [{ name: `${qname}.`, type: 1, data: "192.0.2.55" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const grpcServer = createHttp2Server();
  grpcServer.on("stream", (stream, headers) => {
    const bodyChunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => bodyChunks.push(c));
    stream.on("end", () => {
      if (headers[":path"] !== "/grpc.health.v1.Health/Check") {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12" }, { endStream: true });
        return;
      }
      const raw = Buffer.concat(bodyChunks);
      const service = raw.length > 7 ? raw.subarray(7).toString("utf8") : "";
      if (service === "unimplemented") {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12", "grpc-message": "unimplemented" }, { endStream: true });
        return;
      }
      if (service === "compressed") {
        stream.respond({ ":status": 200, "content-type": "application/grpc" });
        stream.end(grpcResponseFrame(1, 0x01));
        return;
      }
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => {
        stream.sendTrailers({ "grpc-status": "0" });
      });
      stream.end(grpcResponseFrame(service === "down" ? 2 : 1));
    });
  });

  const mtlsServer = createTlsServer(
    {
      cert: serverIdentity.certPem,
      key: serverIdentity.keyPem,
      ca: [clientIdentity.certPem],
      requestCert: true,
      rejectUnauthorized: true,
    },
    (socket) => {
      socket.on("data", () => {
        const peerCert = socket.getPeerCertificate();
        const body = JSON.stringify({ verified: socket.authorized, cn: peerCert?.subject?.CN ?? null });
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      });
    },
  );

  beforeAll(async () => {
    clearOAuth2TokenCache();
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => grpcServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => mtlsServer.listen(0, "127.0.0.1", r));
    httpPort = (httpServer.address() as any).port;
    grpcPort = (grpcServer.address() as any).port;
    mtlsPort = (mtlsServer.address() as any).port;
  });

  afterAll(async () => {
    httpServer.close();
    grpcServer.close();
    mtlsServer.close();
    clearOAuth2TokenCache();
  });

  it("verifies gRPC, multi-assertions, http_chain, OAuth2+mTLS probe credentials, DAG dependencies, DNS_RESOLVER_URL & SLO burn alerts", async () => {
    const db = openDatabase(url!, { max: 4 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const call = async (cookie: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, envOverrides: Record<string, string | undefined> = {}) => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            origin,
            "x-forwarded-for": "198.51.100.253",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...extraHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        { ...baseEnv, DNS_RESOLVER_URL: `http://127.0.0.1:${httpPort}/dns-query`, DNS_ALLOW_PRIVATE_RESOLVER: "true", ...envOverrides } as never,
      );
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch { /* ignore */ }
      return {
        status: r.status,
        body: parsed,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };

    try {
      const ownerSu = await call("", "POST", "/auth/sign-up/email", {
        email: `w10-owner-${randomUUID()}@example.com`,
        name: "Wave 10 Owner",
        password: "correct horse battery",
      });
      expect(ownerSu.status).toBe(200);
      const ownerCookie = ownerSu.cookie;

      // Create a non-manager member in the owner's org to test RBAC credential protections
      const meOwner = await call(ownerCookie, "GET", "/me");
      const orgId = meOwner.body.organization.id as string;
      const memberSu = await call("", "POST", "/auth/sign-up/email", {
        email: `w10-mem-${randomUUID()}@example.com`,
        name: "Wave 10 Member",
        password: "correct horse battery",
      });
      expect(memberSu.status).toBe(200);
      const memberCookie = memberSu.cookie;
      const meMember = await call(memberCookie, "GET", "/me");
      await db.query(`DELETE FROM member WHERE user_id = $1`, [meMember.body.userId]);
      await db.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', NOW())`,
        [randomUUID(), orgId, meMember.body.userId],
      );
      await db.query(`UPDATE session SET active_organization_id = $1 WHERE user_id = $2`, [orgId, meMember.body.userId]);

      // 1. gRPC checks (SERVING, NOT_SERVING, Trailers-Only status 12, compressed frame)
      const grpcUp = await call(ownerCookie, "POST", "/monitors", {
        name: "gRPC Auth",
        type: "grpc",
        target: `127.0.0.1:${grpcPort}`,
        grpcService: "auth",
        grpcTls: false,
      });
      expect(grpcUp.status).toBe(201);
      expect((await call(ownerCookie, "POST", `/monitors/${grpcUp.body.id}/check`)).status).toBe(200);
      const grpcUpDetail = await call(ownerCookie, "GET", `/monitors/${grpcUp.body.id}`);
      expect(grpcUpDetail.body.results[0].ok).toBe(true);

      const notServing = await grpcCheck({ type: "grpc", target: `127.0.0.1:${grpcPort}`, method: "GET", expectedStatus: 200, timeoutMs: 2000, grpcService: "down", grpcTls: false }, Date.now());
      expect(notServing).toMatchObject({ ok: false, error: expect.stringContaining("NOT_SERVING") });
      const trailersOnly = await grpcCheck({ type: "grpc", target: `127.0.0.1:${grpcPort}`, method: "GET", expectedStatus: 200, timeoutMs: 2000, grpcService: "unimplemented", grpcTls: false }, Date.now());
      expect(trailersOnly).toMatchObject({ ok: false, error: expect.stringContaining("gRPC status 12") });
      const compressedRes = await grpcCheck({ type: "grpc", target: `127.0.0.1:${grpcPort}`, method: "GET", expectedStatus: 200, timeoutMs: 2000, grpcService: "compressed", grpcTls: false }, Date.now());
      expect(compressedRes).toMatchObject({ ok: false, error: expect.stringMatching(/compressed/i) });

      // SSRF block when ALLOW_PRIVATE_TARGETS is false
      expect((await call(ownerCookie, "POST", "/monitors", { name: "gRPC SSRF", type: "grpc", target: `127.0.0.1:${grpcPort}`, grpcTls: false }, {}, { ALLOW_PRIVATE_TARGETS: "false" })).status).toBe(400);
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

      // 2. Multi-assertions + strict numeric + ReDoS rejection
      expect((await call(ownerCookie, "POST", "/monitors", {
        name: "Bad ReDoS", type: "http", target: `http://127.0.0.1:${httpPort}/multi`,
        assertions: [{ source: "body", op: "regex", expected: Buffer.from("KGErKSsk", "base64").toString("utf8") }],
      })).status).toBe(400);

      const multiMon = await call(ownerCookie, "POST", "/monitors", {
        name: "Multi Assertions",
        type: "http",
        target: `http://127.0.0.1:${httpPort}/multi`,
        assertions: [
          { source: "status", op: "equals", expected: 200 },
          { source: "latency", op: "lte", expected: 5000 },
          { source: "header", path: "x-build", op: "gte", expected: 40 },
          { source: "body", op: "contains", expected: "healthy" },
          { source: "json", path: "$.ok", op: "equals", expected: "true" },
          { source: "json", path: "$.count", op: "gt", expected: 10 },
          { source: "json", path: "$.count", op: "regex", expected: "^1\\d$" },
        ],
      });
      expect(multiMon.status).toBe(201);
      expect((await call(ownerCookie, "POST", `/monitors/${multiMon.body.id}/check`)).status).toBe(200);
      expect((await call(ownerCookie, "GET", `/monitors/${multiMon.body.id}`)).body.results[0].ok).toBe(true);

      // Strict numeric: empty string "" must NOT coerce to 0 in gt -1
      const emptyNumMon = await call(ownerCookie, "POST", "/monitors", {
        name: "Empty Not Zero",
        type: "http",
        target: `http://127.0.0.1:${httpPort}/multi`,
        assertions: [{ source: "json", path: "$.empty", op: "gt", expected: -1 }],
      });
      await call(ownerCookie, "POST", `/monitors/${emptyNumMon.body.id}/check`);
      expect((await call(ownerCookie, "GET", `/monitors/${emptyNumMon.body.id}`)).body.results[0]).toMatchObject({
        ok: false,
        error: expect.stringContaining("not a finite number"),
      });

      // 3. OAuth2 + mTLS Probe Credentials + RBAC + Export Scrubbing
      const oauthCred = await call(ownerCookie, "POST", "/probe-credentials", {
        name: "Internal OAuth2",
        kind: "oauth2_client_credentials",
        tokenUrl: `http://127.0.0.1:${httpPort}/oauth/token`,
        clientId: "svc-a",
        clientSecret: "super-secret-oauth-val",
      });
      expect(oauthCred.status).toBe(201);
      expect(JSON.stringify(oauthCred.body)).not.toContain("super-secret-oauth-val");

      // Member cannot attach probeCredentialId
      expect((await call(memberCookie, "POST", "/monitors", {
        name: "Member Blocked Cred",
        type: "http",
        target: `http://127.0.0.1:${httpPort}/oauth/protected`,
        probeCredentialId: oauthCred.body.id,
      })).status).toBe(403);

      const oauthMon = await call(ownerCookie, "POST", "/monitors", {
        name: "OAuth2 API",
        type: "http",
        target: `http://127.0.0.1:${httpPort}/oauth/protected`,
        probeCredentialId: oauthCred.body.id,
      });
      expect(oauthMon.status).toBe(201);
      // 409 credential_in_use while attached
      expect((await call(ownerCookie, "DELETE", `/probe-credentials/${oauthCred.body.id}`)).status).toBe(409);
      // Member cannot redirect monitor target around attached probeCredentialId
      expect((await call(memberCookie, "PATCH", `/monitors/${oauthMon.body.id}`, {
        target: `http://127.0.0.1:${httpPort}/oauth/redir`,
      })).status).toBe(403);

      // Run twice -> OAuth2 token cached (oauthCalls === 1)
      await call(ownerCookie, "POST", `/monitors/${oauthMon.body.id}/check`);
      await call(ownerCookie, "POST", `/monitors/${oauthMon.body.id}/check`);
      expect(oauthCalls).toBe(1);
      expect((await call(ownerCookie, "GET", `/monitors/${oauthMon.body.id}`)).body.results[0].ok).toBe(true);

      // Cross-origin redirect drops Authorization header (127.0.0.1 -> localhost)
      await call(ownerCookie, "PATCH", `/monitors/${oauthMon.body.id}`, { target: `http://127.0.0.1:${httpPort}/oauth/redir` });
      await call(ownerCookie, "POST", `/monitors/${oauthMon.body.id}/check`);
      expect(lastRedirectSawAuth).toBe(false);

      // mTLS credential test over pinnedFetch even with ALLOW_PRIVATE_TARGETS=true
      const mtlsCred = await call(ownerCookie, "POST", "/probe-credentials", {
        name: "Internal mTLS",
        kind: "mtls_client_cert",
        clientCertPem: clientIdentity.certPem,
        clientKeyPem: clientIdentity.keyPem,
        caCertPem: serverIdentity.certPem,
      });
      expect(mtlsCred.status).toBe(201);
      const mtlsMon = await call(ownerCookie, "POST", "/monitors", {
        name: "mTLS Endpoint",
        type: "http",
        target: `https://127.0.0.1:${mtlsPort}/`,
        probeCredentialId: mtlsCred.body.id,
        assertions: [{ source: "json", path: "$.cn", op: "equals", expected: "montral-probe-client" }],
      });
      await call(ownerCookie, "POST", `/monitors/${mtlsMon.body.id}/check`);
      expect((await call(ownerCookie, "GET", `/monitors/${mtlsMon.body.id}`)).body.results[0].ok).toBe(true);

      // Member cannot strip/smuggle probeCredentialId via monitor import, and http_chain import validates steps
      const badChainImport = await call(memberCookie, "POST", "/monitors/import", {
        monitors: [
          {
            sourceId: "imp-chain-1",
            name: "Imported Bad Chain",
            type: "http_chain",
            target: `http://127.0.0.1:${httpPort}/multi`,
            probeCredentialId: oauthCred.body.id,
            httpChain: { steps: [{ method: "GET", url: "javascript:alert(1)" }] },
          },
          {
            sourceId: "imp-cred-1",
            name: "Imported Cred Strip",
            type: "http",
            target: `http://127.0.0.1:${httpPort}/oauth/protected`,
            probeCredentialId: oauthCred.body.id,
          },
        ],
      });
      expect(badChainImport.status).toBe(201);
      expect(badChainImport.body.report[0].error).toBeTruthy();
      expect(badChainImport.body.report[1].status).toBe("created");
      const importedDetail = await call(ownerCookie, "GET", `/monitors/${badChainImport.body.report[1].monitorId}`);
      expect(importedDetail.status).toBe(200);
      expect(importedDetail.body.probeCredentialId ?? null).toBeNull();

      // Project-scoped admin/manager cannot create, PATCH or DELETE workspace-wide probe credentials (403)
      const scopedAdminKey = await call(ownerCookie, "POST", "/auth/api-key/create", {
        name: "Scoped Mgr",
        metadata: { organizationId: orgId, projectIds: [meOwner.body.projectId] },
      });
      expect(scopedAdminKey.status).toBe(200);
      const keyHdr = { "x-api-key": scopedAdminKey.body.key as string, "x-project-id": "all" };
      expect((await call("", "POST", "/probe-credentials", {
        name: "Scoped Wide Blocked",
        kind: "oauth2_client_credentials",
        projectId: null,
        tokenUrl: `http://127.0.0.1:${httpPort}/oauth/token`,
        clientId: "cid",
        clientSecret: "csec",
      }, keyHdr)).status).toBe(403);
      const scopedCreated = await call("", "POST", "/probe-credentials", {
        name: "Scoped Fallback",
        kind: "oauth2_client_credentials",
        tokenUrl: `http://127.0.0.1:${httpPort}/oauth/token`,
        clientId: "cid",
        clientSecret: "csec",
      }, keyHdr);
      expect(scopedCreated.status).toBe(201);
      expect(scopedCreated.body.projectId).toBe(meOwner.body.projectId);
      expect((await call("", "DELETE", `/probe-credentials/${scopedCreated.body.id}`, undefined, keyHdr)).status).toBe(200);
      const wideCred = await call(ownerCookie, "POST", "/probe-credentials", {
        name: "Workspace Wide Cred",
        kind: "oauth2_client_credentials",
        projectId: null,
        tokenUrl: `http://127.0.0.1:${httpPort}/oauth/token`,
        clientId: "cid-wide",
        clientSecret: "csec-wide",
      });
      expect(wideCred.status).toBe(201);
      expect(wideCred.body.projectId).toBeNull();
      expect((await call("", "PATCH", `/probe-credentials/${wideCred.body.id}`, { tokenUrl: `http://127.0.0.1:${httpPort}/evil` }, keyHdr)).status).toBe(403);
      expect((await call("", "DELETE", `/probe-credentials/${wideCred.body.id}`, undefined, keyHdr)).status).toBe(403);
      expect((await call(ownerCookie, "PATCH", `/probe-credentials/${wideCred.body.id}`, { tokenUrl: "ftp://example.com/tok" })).status).toBe(400);
      expect((await call(ownerCookie, "DELETE", `/probe-credentials/${wideCred.body.id}`)).status).toBe(200);

      // Workspace export scrubs secrets & private keys
      const wsExport = await call(ownerCookie, "GET", "/workspace/export");
      expect(wsExport.status).toBe(200);
      const exportStr = JSON.stringify(wsExport.body);
      expect(exportStr).not.toContain("super-secret-oauth-val");
      expect(exportStr).not.toContain("PRIVATE KEY");

      // Detach + delete OAuth credential cleanly
      expect((await call(ownerCookie, "PATCH", `/monitors/${oauthMon.body.id}`, { probeCredentialId: null })).status).toBe(200);
      expect((await call(ownerCookie, "DELETE", `/probe-credentials/${oauthCred.body.id}`)).status).toBe(200);

      // 4. http_chain 2-step journey + CRLF & dynamic SSRF block
      const chainMon = await call(ownerCookie, "POST", "/monitors", {
        name: "Auth Chain",
        type: "http_chain",
        httpChain: {
          steps: [
            {
              name: "Login",
              method: "POST",
              url: `http://127.0.0.1:${httpPort}/chain/login`,
              extract: [
                { from: "json", path: "$.token", as: "tok" },
                { from: "header", path: "x-req", as: "reqId" },
              ],
            },
            {
              name: "Profile",
              method: "GET",
              url: `http://127.0.0.1:${httpPort}/chain/me`,
              headers: { authorization: "Bearer {{tok}}", "x-trace": "{{reqId}}" },
              assertions: [{ source: "json", path: "$.user", op: "equals", expected: "alice" }],
            },
          ],
        },
      });
      expect(chainMon.status).toBe(201);
      await call(ownerCookie, "POST", `/monitors/${chainMon.body.id}/check`);
      expect((await call(ownerCookie, "GET", `/monitors/${chainMon.body.id}`)).body.results[0].ok).toBe(true);

      // CRLF header injection blocked
      const crlfChain = await call(ownerCookie, "POST", "/monitors", {
        name: "CRLF Chain",
        type: "http_chain",
        httpChain: {
          steps: [
            { method: "POST", url: `http://127.0.0.1:${httpPort}/chain/login`, extract: [{ from: "json", path: "$.crlf", as: "bad" }] },
            { method: "GET", url: `http://127.0.0.1:${httpPort}/chain/me`, headers: { "x-trace": "{{bad}}" } },
          ],
        },
      });
      await call(ownerCookie, "POST", `/monitors/${crlfChain.body.id}/check`);
      expect((await call(ownerCookie, "GET", `/monitors/${crlfChain.body.id}`)).body.results[0]).toMatchObject({
        ok: false,
        error: expect.stringContaining("forbidden header control"),
      });

      // Dynamic SSRF blocked when private targets disabled
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "false" });
      const { runHttpChain } = await import("./http-chain");
      const ssrfOutcome = await runHttpChain({
        steps: [
          { method: "GET", url: `http://169.254.169.254/latest/meta-data` },
        ],
      }, 2000, Date.now());
      expect(ssrfOutcome.ok).toBe(false);
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

      // 5. Custom DNS_RESOLVER_URL DoH check
      const dnsMon = await call(ownerCookie, "POST", "/monitors", {
        name: "Custom DoH",
        type: "dns",
        target: "custom.example.com",
        dnsRecordType: "A",
        dnsExpectedValue: "192.0.2.55",
      });
      await call(ownerCookie, "POST", `/monitors/${dnsMon.body.id}/check`);
      expect((await call(ownerCookie, "GET", `/monitors/${dnsMon.body.id}`)).body.results[0].ok).toBe(true);

      // 6. Transitive DAG dependencies + mode="all" + lateOpen + concurrent cycle race protection
      const depA = (await call(ownerCookie, "POST", "/monitors", { name: "Dep A", type: "tcp", target: "127.0.0.1:9" })).body;
      const depB = (await call(ownerCookie, "POST", "/monitors", { name: "Dep B", type: "tcp", target: "127.0.0.1:9", parentMonitorIds: [depA.id] })).body;
      const depC = (await call(ownerCookie, "POST", "/monitors", { name: "Dep C", type: "tcp", target: "127.0.0.1:9", parentMonitorIds: [depB.id], failureThreshold: 1 })).body;
      await db.repo.setMonitorState(depA.id, { status: "down" });
      await db.repo.setMonitorState(depB.id, { status: "up" });

      const { checkOne } = await import("./scheduler");
      const loadedC = (await db.repo.getMonitor(orgId, depC.id, null))!;
      await checkOne(db.repo, loadedC);
      expect(await db.repo.hasOpenIncident(depC.id, false)).toBe(false);
      // Recover root A -> C runs again while still failing -> lateOpen creates outage incident!
      await db.repo.setMonitorState(depA.id, { status: "up" });
      const loadedC2 = (await db.repo.getMonitor(orgId, depC.id, null))!;
      await checkOne(db.repo, loadedC2);
      expect(await db.repo.hasOpenIncident(depC.id, false)).toBe(true);

      // Concurrent cycle race (X -> Y and Y -> X simultaneously)
      const raceX = (await call(ownerCookie, "POST", "/monitors", { name: "Race X", type: "tcp", target: "127.0.0.1:9" })).body;
      const raceY = (await call(ownerCookie, "POST", "/monitors", { name: "Race Y", type: "tcp", target: "127.0.0.1:9" })).body;
      const [r1, r2] = await Promise.all([
        call(ownerCookie, "PATCH", `/monitors/${raceX.id}`, { parentMonitorIds: [raceY.id] }),
        call(ownerCookie, "PATCH", `/monitors/${raceY.id}`, { parentMonitorIds: [raceX.id] }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 400]);

      // 7. Multi-region SLO weighting (check_rollup_5m) + Forecasting + Active Fast Burn-Rate Alert
      const sloMon = (await call(ownerCookie, "POST", "/monitors", {
        name: "SLO Burn Target",
        type: "http",
        target: `http://127.0.0.1:${httpPort}/multi`,
        sloTargetPct: 99,
        sloWindowDays: 30,
        sloBurnAlertsEnabled: true,
        intervalSec: 60,
      })).body;
      // 10 multi-region checks where 1 of 3 probes fails per run, but quorum summary passes -> burnRate1h must be 0
      for (let i = 0; i < 10; i++) {
        await db.repo.recordRegionResults(
          sloMon.id,
          [
            { region: "us-east", ok: true, latencyMs: 30 },
            { region: "eu-west", ok: true, latencyMs: 40 },
            { region: "ap-south", ok: false, latencyMs: 100, error: "transient" },
          ],
          { ok: true, latencyMs: 35 },
        );
      }
      const sloHealthy = await call(ownerCookie, "GET", `/monitors/${sloMon.id}/slo`);
      expect(sloHealthy.body.burnRate1h).toBe(0);

      // Record 3 failed runs to drive 5m & 1h burn rate > 14.4x -> opens slo_burn_fast incident
      for (let i = 0; i < 3; i++) {
        await db.repo.recordCheck({ monitorId: sloMon.id, ok: false, statusCode: 500, latencyMs: 120, error: "500" });
      }
      const sloBurning = await call(ownerCookie, "GET", `/monitors/${sloMon.id}/slo`);
      expect(sloBurning.body.burnRate1h).toBeGreaterThanOrEqual(14.4);
      expect(sloBurning.body.hoursToExhaustion).toBeTypeOf("number");
      expect(sloBurning.body.projectedExhaustionAt).toBeTruthy();
      expect(sloBurning.body.budgetVelocityPctPerDay).toBeGreaterThan(0);

      await evaluateSloBurnAlerts(db.repo);
      const burnOpen = await db.repo.openBurnIncidentsForMonitor!(sloMon.id);
      expect(burnOpen).toHaveLength(1);
      expect(burnOpen[0].kind).toBe("slo_burn_fast");

      // Opening an outage incident on same monitor coexists without collision, and completeRecovery does NOT close slo_burn_fast
      await db.repo.setMonitorState(sloMon.id, { status: "down", consecutiveSuccesses: 1 });
      const outageInc = await db.repo.openAutoIncident({ organizationId: orgId, monitorId: sloMon.id, title: "Outage", auto: true, severity: "major", kind: "outage" }, { status: "investigating", body: "down" });
      expect(outageInc).toBeTruthy();
      const recResolved = await db.repo.completeRecovery(sloMon, "up", 0);
      expect(recResolved).toHaveLength(1);
      expect(recResolved![0].id).toBe(outageInc!.id);
      expect(await db.repo.openBurnIncidentsForMonitor!(sloMon.id)).toHaveLength(1);

      // Push burn rate down below threshold via 100 OK checks -> hysteresis resolves slo_burn_fast
      for (let i = 0; i < 100; i++) {
        await db.repo.recordCheck({ monitorId: sloMon.id, ok: true, statusCode: 200, latencyMs: 25 });
      }
      await evaluateSloBurnAlerts(db.repo);
      expect(await db.repo.openBurnIncidentsForMonitor!(sloMon.id)).toHaveLength(0);
    } finally {
      await db.close(3);
    }
  }, 60_000);
});
