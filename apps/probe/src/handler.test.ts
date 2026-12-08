import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, PROBE_VALIDATION_TYPE, probeCredentialProofBody, signProbe, verifyProbe } from "../../api/src/probe-protocol";
import { configureNetGuard } from "../../api/src/netguard";
import { handleProbe, parseCheck } from "./handler";

const secret = "s3cret";
const check = { type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 2000, keyword: null, keywordMode: "contains", headers: {} };

async function signed(body: unknown, o: { secret?: string; ts?: number } = {}) {
  const text = JSON.stringify(body);
  const ts = o.ts ?? Math.floor(Date.now() / 1000);
  return new Request("http://probe/api/probe/eu-central", {
    method: "POST",
    headers: { [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: await signProbe(o.secret ?? secret, ts, text) },
    body: text,
  });
}

describe("probe handler", () => {
  it("answers a health GET without credentials", async () => {
    const res = await handleProbe(new Request("http://probe/"), { secret, region: "fra1" });
    expect(await res.json()).toMatchObject({ ok: true, region: "fra1", capabilities: ["http-request-body-v1", "http-json-assertion-v1", "http-header-redirect-v1", "http-assertions-v2"] });
  });

  it("proves possession of the configured key for a fresh, region-bound validation challenge", async () => {
    const challenge = "a".repeat(64);
    const req = await signed({ type: PROBE_VALIDATION_TYPE, challenge });
    const timestamp = req.headers.get(TIMESTAMP_HEADER)!;
    const res = await handleProbe(req, { secret, region: "eu-central" });
    const proof = await res.json() as { ok: boolean; region: string; challenge: string; capabilities: string[]; signature: string };
    expect(res.status).toBe(200);
    expect(proof).toMatchObject({ ok: true, region: "eu-central", challenge, capabilities: ["http-request-body-v1", "http-json-assertion-v1", "http-header-redirect-v1", "http-assertions-v2"] });
    expect(await verifyProbe(secret, { timestamp, signature: proof.signature, body: probeCredentialProofBody(proof.region, challenge, proof.capabilities) })).toBe(true);
    expect(await verifyProbe(secret, { timestamp, signature: proof.signature, body: probeCredentialProofBody("other-region", challenge, proof.capabilities) })).toBe(false);
    expect(await verifyProbe(secret, { timestamp, signature: proof.signature, body: probeCredentialProofBody(proof.region, "b".repeat(64), proof.capabilities) })).toBe(false);
  });

  it("rejects malformed credential challenges without running a target check", async () => {
    expect((await handleProbe(await signed({ type: PROBE_VALIDATION_TYPE, challenge: "short" }), { secret, region: "eu-central" })).status).toBe(400);
    expect((await handleProbe(await signed({ type: PROBE_VALIDATION_TYPE, challenge: "a".repeat(64), target: "https://example.com" }), { secret, region: "eu-central" })).status).toBe(400);
  });

  it("is not an open proxy: unsigned, wrongly signed and stale requests are refused", async () => {
    const unsigned = await handleProbe(new Request("http://probe/", { method: "POST", body: JSON.stringify(check) }), { secret });
    expect(unsigned.status).toBe(401);
    expect((await handleProbe(await signed(check, { secret: "other" }), { secret })).status).toBe(401);
    expect((await handleProbe(await signed(check, { ts: Math.floor(Date.now() / 1000) - 600 }), { secret })).status).toBe(401);
  });

  it("refuses everything when no secret is configured, even if an old secret is supplied", async () => {
    expect((await handleProbe(await signed(check), { secret: undefined })).status).toBe(503);
    expect((await handleProbe(await signed(check), { secret: undefined, previousSecret: secret })).status).toBe(503);
  });

  it("accepts both signing keys only during explicit rollover and rejects stale or other signatures", async () => {
    const next = "new-rotated-probe-signature-secret-2026";
    const validUntil = new Date(Date.now() + 5 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const expiredAt = new Date(Date.now() - 5_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const invalidCheck = { ...check, type: "not-supported" };
    // A recognized signature reaches request validation (400); an invalid signature stays 401.
    expect((await handleProbe(await signed(invalidCheck), { secret: next, previousSecret: secret, previousExpiresAt: validUntil })).status).toBe(400);
    expect((await handleProbe(await signed(invalidCheck, { secret: next }), { secret: next, previousSecret: secret, previousExpiresAt: validUntil })).status).toBe(400);
    expect((await handleProbe(await signed(invalidCheck, { secret: "unrelated-secret" }), { secret: next, previousSecret: secret, previousExpiresAt: validUntil })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck, { ts: Math.floor(Date.now() / 1000) - 601 }), { secret: next, previousSecret: secret, previousExpiresAt: validUntil })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck), { secret: next })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck), { secret: next, previousSecret: secret })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck), { secret: next, previousSecret: secret, previousExpiresAt: "not-a-date" })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck), { secret: next, previousSecret: secret, previousExpiresAt: "2027-02-30T12:00:00Z" })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck), { secret: next, previousSecret: secret, previousExpiresAt: expiredAt })).status).toBe(401);
    expect((await handleProbe(await signed(invalidCheck, { secret: next }), { secret: next, previousSecret: secret, previousExpiresAt: expiredAt })).status).toBe(400);
  });

  it("only runs http, tcp and websocket checks", async () => {
    expect((await handleProbe(await signed({ ...check, type: "postgres", target: "postgres://u:p@db.example.com/x" }), { secret })).status).toBe(400);
    expect(parseCheck({ ...check, type: "websocket", target: "wss://example.com/socket", wsMessage: "ping" })).toMatchObject({ input: { type: "websocket", wsMessage: "ping" } });
    expect(parseCheck({ ...check, type: "websocket", target: "wss://example.com/socket" })).toMatchObject({ input: { wsMessage: null } });
    expect(parseCheck({ ...check, type: "websocket", wsMessage: 5 })).toHaveProperty("error");
    expect(parseCheck({ ...check, type: "websocket", wsMessage: "x".repeat(2001) })).toHaveProperty("error");
    expect(parseCheck({ ...check, timeoutMs: 999_999 })).toHaveProperty("error");
    expect(parseCheck({ ...check, headers: { a: 1 } })).toHaveProperty("error");
    expect(parseCheck({ ...check, expectedLocation: 5 })).toHaveProperty("error");
    expect(parseCheck({ ...check, expectedStatus: 301, expectedLocation: "/new" })).toMatchObject({ input: { expectedLocation: "/new" } });
  });

  it("validates HTTP body semantics before running a check", () => {
    expect(parseCheck({ ...check, method: "PATCH", requestBody: '{"ok":true}' })).toMatchObject({ input: { method: "PATCH", requestBody: '{"ok":true}' } });
    expect(parseCheck({ ...check, requestBody: "secret" })).toHaveProperty("error");
    expect(parseCheck({ ...check, method: "POST", requestBody: "你".repeat(5462) })).toHaveProperty("error");
    expect(parseCheck({ ...check, method: "POST", requestBody: 123 })).toHaveProperty("error");
    expect(parseCheck({ ...check, type: "tcp", method: "POST", requestBody: "secret" })).toHaveProperty("error");
  });

  it("carries a JSON assertion through and refuses one it could not run", () => {
    expect(parseCheck({ ...check, jsonPath: "data.items[0].state", jsonExpected: "ready", jsonMatch: "contains" })).toMatchObject({ input: { jsonPath: "data.items[0].state", jsonExpected: "ready", jsonMatch: "contains" } });
    expect(parseCheck(check)).toMatchObject({ input: { jsonPath: null, jsonExpected: null, jsonMatch: "equals" } });
    for (const bad of [{ jsonPath: "a[*]" }, { jsonPath: 5 }, { jsonPath: "a", jsonMatch: "regex" }, { jsonPath: "a", jsonExpected: "x".repeat(501) }, { jsonPath: "a", jsonExpected: 1 }]) {
      expect(parseCheck({ ...check, ...bad })).toHaveProperty("error");
    }
  });

  it("will not be aimed at a private address", async () => {
    configureNetGuard({});
    const res = await handleProbe(await signed({ ...check, target: "http://169.254.169.254/latest/meta-data" }), { secret });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("target_not_allowed");
  });

  describe("running a check", () => {
    let server: Server;
    let url = "";
    beforeAll(async () => {
      // a loopback target is private; this suite opts in the way a self-hoster would
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
      server = createServer((req, res) => {
        res.statusCode = req.url === "/down" ? 503 : 200;
        res.end("hello from the target");
      });
      // just enough of a WebSocket server: accept the handshake and send one text frame
      server.on("upgrade", (req, socket) => {
        const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        const text = Buffer.from("hello over websocket");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
        socket.on("data", () => {});
        socket.on("error", () => {});
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      configureNetGuard({});
      server.close();
    });

    it("returns the outcome of an http check", async () => {
      const up = await (await handleProbe(await signed({ ...check, target: `${url}/` }), { secret })).json() as { ok: boolean; statusCode: number; latencyMs: number };
      expect(up).toMatchObject({ ok: true, statusCode: 200 });
      expect(typeof up.latencyMs).toBe("number");
      const down = await (await handleProbe(await signed({ ...check, target: `${url}/down` }), { secret })).json() as { ok: boolean; statusCode: number };
      expect(down).toMatchObject({ ok: false, statusCode: 503 });
    });

    it("returns the outcome of a tcp check", async () => {
      const port = new URL(url).port;
      const res = await (await handleProbe(await signed({ ...check, type: "tcp", target: `127.0.0.1:${port}` }), { secret })).json() as { ok: boolean };
      expect(res.ok).toBe(true);
    });

    it("returns the outcome of a websocket check", async () => {
      const target = url.replace("http:", "ws:") + "/socket";
      const up = await (await handleProbe(await signed({ ...check, type: "websocket", target, keyword: "over websocket" }), { secret })).json() as { ok: boolean; statusCode: number };
      expect(up).toMatchObject({ ok: true, statusCode: 101 });
      const miss = await (await handleProbe(await signed({ ...check, type: "websocket", target, keyword: "nope" }), { secret })).json() as { ok: boolean; error: string };
      expect(miss).toMatchObject({ ok: false, error: 'Keyword "nope" not found in the first message' });
    });
  });
});
