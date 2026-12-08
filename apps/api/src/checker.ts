import { checkUserAgent, dialEach, guardedFetch, hostPort, pingHost, readCapped, targetIsPrivate } from "./netguard";
import type { PinnedTlsOptions } from "./pinnedfetch";
import { networkLevelError, proberOnline, proberSideError } from "./selfcheck";
import { dnsCheck, dnsUsesPrivateResolver } from "./dns";
import { grpcCheck } from "./grpc";
import { runHttpChain } from "./http-chain";
import { resolveProbeCredentialForCheck } from "./probe-credentials";
import { requestBodyProblem } from "./http-request";
import type { DomainExpiry, HttpChainConfig, MonitorAssertion, Repo } from "@montral/repo";
import { domainCheck } from "./domain-expiry";
import { websocketCheck } from "./websocket";
import { certificateCheck } from "./certificate";
import { pingCheck } from "./ping";
import { browserCheck, type BrowserOutcome } from "./browser-check";
import { clip, evaluateAssertions, jsonAssertionError } from "./json-assertion";

export type CheckInput = {
  type: "http" | "tcp" | "dns" | "heartbeat" | "postgres" | "mysql" | "redis" | "websocket" | "domain" | "certificate" | "ping" | "browser" | "grpc" | "http_chain";
  target: string;
  /** browser/probe_credential: workspace the monitor belongs to. */
  organizationId?: string;
  browser?: unknown;
  browserSecrets?: Record<string, string> | null;
  /** domain and certificate: fail when the expiry date is this many days away or closer (default 30). */
  domainExpiryWarnDays?: number;
  method: string;
  requestBody?: string | null;
  expectedStatus: number;
  timeoutMs: number;
  keyword?: string | null;
  keywordMode?: string;
  /** http: path of one value in a JSON response body (see json-assertion.ts); null or empty = no JSON assertion. */
  jsonPath?: string | null;
  /** http: text the value must equal or contain; ignored by "exists". */
  jsonExpected?: string | null;
  jsonMatch?: string | null;
  /** http/http_chain: structured multi-assertion array. */
  assertions?: MonitorAssertion[] | null;
  /** http_chain: 1-5 step declarative sequence. */
  httpChain?: HttpChainConfig | null;
  /** grpc: service name & TLS mode. */
  grpcService?: string | null;
  grpcTls?: boolean;
  /** optional attached workspace probe_credential UUID + pre-resolved auth bundle */
  probeCredentialId?: string | null;
  probeCredentialAuth?: { headers?: Record<string, string>; tls?: PinnedTlsOptions };
  /** With a redirect status expected: where the redirect must lead (an absolute URL, or a path on the target's own site). */
  expectedLocation?: string | null;
  /** http: optional expected response header name (case-insensitive). */
  expectedHeaderName?: string | null;
  /** http: optional exact trimmed header value required when expectedHeaderName is set. */
  expectedHeaderValue?: string | null;
  /** http: optional redirect hop cap (0-10); null uses deployment default. */
  maxRedirects?: number | null;
  headers?: Record<string, string>;
  /** websocket: text sent once the connection is open; the reply must arrive (and match the keyword, when one is set). */
  wsMessage?: string | null;
  dnsRecordType?: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS";
  dnsExpectedValue?: string | null;
  dnsMatchMode?: "exact" | "contains";
};
export type CheckOutcome = {
  domainExpiry?: DomainExpiry;
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  error?: string;
  /** The check could not be carried out from here (the prober itself is offline): nothing to record about the target. */
  inconclusive?: boolean;
  /** browser: step timings, failing step, measured resources and an optional screenshot, stored as a run. */
  browser?: BrowserOutcome;
};

/**
 * How much of a response is read when looking for a keyword or a JSON value. A larger body is not downloaded further;
 * with a JSON assertion it fails the check, since a cut-off document cannot be parsed.
 */
export const MAX_BODY_BYTES = 1_000_000;

export async function runCheck(m: CheckInput, repo?: Repo, authSecret?: string): Promise<CheckOutcome> {
  const started = Date.now();
  try {
    let auth = m.probeCredentialAuth;
    if (!auth && m.probeCredentialId && (m.type === "http" || m.type === "http_chain" || m.type === "grpc")) {
      const secretKey = authSecret ?? (typeof process !== "undefined" ? process.env.BETTER_AUTH_SECRET : undefined);
      if (!repo?.getProbeCredential || !m.organizationId || !secretKey) {
        return { ok: false, error: "Probe credential vault is unavailable for this check" };
      }
      const cred = await repo.getProbeCredential(m.organizationId, m.probeCredentialId, null);
      if (!cred) {
        return { ok: false, error: "Attached probe credential could not be loaded" };
      }
      auth = await resolveProbeCredentialForCheck(secretKey, cred, m.timeoutMs);
    }
    switch (m.type) {
      case "domain": return await domainCheck(repo, m);
      case "http": return await httpCheck(m, started, auth);
      case "http_chain": return m.httpChain ? await runHttpChain(m.httpChain, m.timeoutMs, started, auth) : { ok: false, error: "httpChain configuration is missing" };
      case "grpc": return await grpcCheck(m, started, auth?.tls);
      case "dns": return await dnsCheck(m, started);
      case "tcp": return await tcpCheck(m, started);
      case "postgres": return await postgresCheck(m, started);
      case "mysql": return await mysqlCheck(m, started);
      case "redis": return await redisCheck(m, started);
      case "websocket": return await websocketCheck(m, started);
      case "certificate": return await certificateCheck(m, started);
      case "ping": return await pingCheck(m, started);
      case "browser": return await browserCheck(m);
      default: return { ok: true };
    }
  } catch (e) {
    const failed: CheckOutcome = { ok: false, latencyMs: Date.now() - started, error: describe(e) };
    return (await proberFault(m, e)) ? { ...failed, inconclusive: true } : failed;
  }
}

/** The host a check dials, or null when it has none of its own (dns checks ask a public resolver, not the target). */
function dialedHost(m: CheckInput): string | null {
  try {
    if (m.type === "http" || m.type === "websocket" || m.type === "browser") return new URL(m.target).hostname;
    if (m.type === "dns" || m.type === "heartbeat" || m.type === "http_chain") return null;
    if (m.type === "ping") return pingHost(m.target);
    return hostPort(m.target, 1)?.hostname ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a thrown failure is the prober's fault: its own network stack refused on every address tried (no IPv6 route…),
 * or it cannot reach any well-known site. Internal targets, judged by the addresses they resolve to, are never doubted
 * this way: a private network can be fine while the internet is not.
 */
async function proberFault(m: CheckInput, e: unknown): Promise<boolean> {
  if (!networkLevelError(e)) return false;
  if (proberSideError(e)) return true;
  if (m.type === "dns" && dnsUsesPrivateResolver()) return false;
  const host = dialedHost(m);
  if (host && (await targetIsPrivate(host))) return false;
  return !(await proberOnline());
}

/** Statuses that send the client elsewhere: when one of them is expected, the redirect itself is what gets checked. */
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/** Where `location` leads from `base`, as an absolute URL; null when it cannot be read as one. */
function resolveUrl(location: string, base: string): string | null {
  if (!location) return null; // an empty reference would resolve to the base itself
  try { return new URL(location, base).href; } catch { return null; }
}

async function httpCheck(
  m: CheckInput,
  started: number,
  auth?: { headers?: Record<string, string>; tls?: PinnedTlsOptions },
): Promise<CheckOutcome> {
  const problem = requestBodyProblem(m);
  if (problem) return { ok: false, error: problem };
  const headers = new Headers({ "user-agent": checkUserAgent(), accept: "*/*", ...m.headers, ...(auth?.headers ?? {}) });
  // The runtime owns framing: user-provided lengths can disagree with UTF-8 bytes.
  headers.delete("content-length");
  const expectRedirect = REDIRECT_STATUSES.includes(m.expectedStatus);
  const { res, url, timings } = await guardedFetch(
    m.target,
    { method: m.method, body: m.requestBody || undefined, signal: AbortSignal.timeout(m.timeoutMs), headers },
    { follow: !expectRedirect, protectBody: true, maxRedirects: m.maxRedirects, tls: auth?.tls },
  );
  // when redirects were followed, say where we ended up: a 404 usually comes from the final hop, not the URL typed
  const where = url !== m.target ? ` at ${url}` : "";
  const statusOk = res.status === m.expectedStatus || (m.expectedStatus === 200 && res.status >= 200 && res.status < 300);
  if (statusOk && expectRedirect && m.expectedLocation) {
    const got = resolveUrl(res.headers.get("location") ?? "", url);
    const want = resolveUrl(m.expectedLocation, m.target);
    if (got !== want) {
      await res.body?.cancel();
      return { ok: false, statusCode: res.status, latencyMs: Date.now() - started, ...(timings ?? {}), error: got ? `Redirects to ${got}, expected ${want ?? m.expectedLocation}` : `Expected a redirect to ${want ?? m.expectedLocation}, but there is no Location header` };
    }
  }
  if (statusOk && m.expectedHeaderName) {
    const gotHeader = res.headers.get(m.expectedHeaderName);
    if (gotHeader === null) {
      await res.body?.cancel();
      return { ok: false, statusCode: res.status, latencyMs: Date.now() - started, ...(timings ?? {}), error: `Expected response header "${m.expectedHeaderName}" not present` };
    }
    if (m.expectedHeaderValue != null && m.expectedHeaderValue !== "" && gotHeader.trim() !== m.expectedHeaderValue.trim()) {
      await res.body?.cancel();
      return { ok: false, statusCode: res.status, latencyMs: Date.now() - started, ...(timings ?? {}), error: `Expected header "${m.expectedHeaderName}" to equal "${clip(m.expectedHeaderValue.trim())}", got "${clip(gotHeader.trim())}"` };
    }
  }
  const hasBodyAssertion = Boolean(
    m.keyword || m.jsonPath || m.assertions?.some((a) => a.source === "body" || a.source === "json"),
  );
  // HEAD has no body to assert on: only status, redirect, headers, and non-body assertions count
  if (!hasBodyAssertion || m.method === "HEAD") {
    await res.body?.cancel();
    const latencyMs = Date.now() - started;
    if (!statusOk) {
      return { ok: false, statusCode: res.status, latencyMs, ...(timings ?? {}), error: `Expected ${m.expectedStatus}, got ${res.status}${where}` };
    }
    if (m.assertions?.length) {
      const nonBodyErr = evaluateAssertions(
        m.assertions.filter((a) => a.source !== "body" && a.source !== "json"),
        { status: res.status, latencyMs, headers: res.headers },
      );
      if (nonBodyErr) return { ok: false, statusCode: res.status, latencyMs, ...(timings ?? {}), error: nonBodyErr };
    }
    return { ok: true, statusCode: res.status, latencyMs, ...(timings ?? {}) };
  }
  const wantsJson = Boolean(m.jsonPath || m.assertions?.some((a) => a.source === "json"));
  // one byte past the cap tells a body that fits from one that was cut off (which JSON.parse could not read)
  const body = await readCapped(res, wantsJson ? MAX_BODY_BYTES + 1 : MAX_BODY_BYTES);
  const latencyMs = Date.now() - started;
  if (!statusOk) return { ok: false, statusCode: res.status, latencyMs, ...(timings ?? {}), error: `Expected ${m.expectedStatus}, got ${res.status}${where}` };
  const fail = (error: string): CheckOutcome => ({ ok: false, statusCode: res.status, latencyMs, ...(timings ?? {}), error });
  // every configured assertion must pass; the first one that does not is reported
  if (m.keyword) {
    const found = body.includes(m.keyword);
    const wantFound = m.keywordMode !== "absent";
    if (found !== wantFound) return fail(wantFound ? `Keyword "${m.keyword}" not found in response` : `Unexpected keyword "${m.keyword}" found in response`);
  }
  if (wantsJson && new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) {
    return fail(
      m.jsonPath
        ? `Response is larger than ${MAX_BODY_BYTES} bytes; JSON path ${m.jsonPath} not checked`
        : `Response is larger than ${MAX_BODY_BYTES} bytes; JSON assertion not checked`,
    );
  }
  if (m.jsonPath) {
    const error = jsonAssertionError(body, { jsonPath: m.jsonPath, jsonMatch: m.jsonMatch, jsonExpected: m.jsonExpected });
    if (error) return fail(error);
  }
  if (m.assertions?.length) {
    let parsedJson: unknown;
    let jsonParseError = false;
    if (m.assertions.some((a) => a.source === "json")) {
      try { parsedJson = JSON.parse(body); } catch { jsonParseError = true; }
    }
    const error = evaluateAssertions(m.assertions, {
      status: res.status,
      latencyMs,
      headers: res.headers,
      body,
      parsedJson,
      jsonParseError,
    });
    if (error) return fail(error);
  }
  return { ok: true, statusCode: res.status, latencyMs, ...(timings ?? {}) };
}

/** Cloudflare's socket API. The import fails anywhere else (Node, tests), whatever the runtime words the error as. */
type WorkerSockets = { connect(o: { hostname: string; port: number }): { opened: Promise<unknown>; close(): Promise<void>; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } };
let sockets: Promise<WorkerSockets | null> | undefined;
const workerSockets = () => (sockets ??= import(/* @vite-ignore */ "cloudflare:sockets" as string).then((m) => m as WorkerSockets, () => null));

async function tcpCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const hp = hostPort(m.target, 0);
  if (!hp) return { ok: false, error: "Target must be host:port" };
  const { port } = hp;
  const until = Date.now() + m.timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Connection timed out")), m.timeoutMs); });
  const once = async (hostname: string, signal: AbortSignal) => {
    const cf = await workerSockets();
    if (cf) {
      const socket = cf.connect({ hostname, port });
      signal.addEventListener("abort", () => { void socket.close().catch(() => {}); }, { once: true });
      await socket.opened;
      await socket.close();
      return;
    }
    // Node
    const net = await import("node:net");
    await new Promise<void>((resolve, reject) => {
      const s = net.connect({ host: hostname, port }, () => { s.end(); resolve(); });
      s.on("error", reject);
      // the address's slice of the time is over: stop dialling instead of leaving the socket to linger
      signal.addEventListener("abort", () => { s.destroy(); reject(new Error("Connection timed out")); }, { once: true });
    });
  };
  // every validated address is tried in turn: the check is up when any of them answers
  try {
    await Promise.race([dialEach(hp.hostname, once, until), timeout]);
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, latencyMs: Date.now() - started };
}

// ---- Database probes -------------------------------------------------------------------------------------------------
// These speak just enough of each wire protocol, without credentials, to prove a real server answers (not merely that
// a port is open). Auth failures therefore count as "up": the server is alive and talking. A bad or missing password
// cannot be detected here.

type Conn = { write(b: Uint8Array): Promise<void>; read(): Promise<Uint8Array | null>; close(): void };

async function open(hostname: string, port: number, signal?: AbortSignal): Promise<Conn> {
  const cf = await workerSockets();
  if (cf) {
    const socket = cf.connect({ hostname, port });
    signal?.addEventListener("abort", () => { void socket.close().catch(() => {}); }, { once: true });
    await socket.opened;
    const w = socket.writable.getWriter();
    const r = socket.readable.getReader();
    return {
      write: (b) => w.write(b),
      read: async () => { const x = await r.read(); return x.done ? null : (x.value as Uint8Array); },
      close: () => { void socket.close().catch(() => {}); },
    };
  }
  // Node
  const net = await import("node:net");
  const sock = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const s = net.connect({ host: hostname, port }, () => resolve(s));
    s.once("error", reject);
    signal?.addEventListener("abort", () => { s.destroy(); reject(new Error("Connection timed out")); }, { once: true });
  });
  const queue: Uint8Array[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  sock.on("data", (d) => { queue.push(new Uint8Array(d)); wake?.(); });
  sock.on("close", () => { ended = true; wake?.(); });
  sock.on("error", () => { ended = true; wake?.(); });
  return {
    write: (b) => new Promise((res, rej) => sock.write(b, (err) => (err ? rej(err) : res()))),
    read: async () => {
      while (!queue.length && !ended) await new Promise<void>((r) => { wake = r; });
      return queue.shift() ?? null;
    },
    close: () => sock.destroy(),
  };
}

/** Protocol handshakes are tiny. A malicious/misconfigured server must not
 * grow an unbounded buffer while withholding the Redis line terminator. */
export const MAX_PROTOCOL_REPLY_BYTES = 64 * 1024;

/** Connect, optionally send bytes, read until `done(bytes)` says the reply is complete; bounded by time AND bytes. */
async function exchange(m: CheckInput, port: number, send: Uint8Array | null, done: (b: Uint8Array) => boolean): Promise<Uint8Array> {
  const hp = hostPort(m.target, port);
  if (!hp) throw new Error("Target must be host or host:port");
  const until = Date.now() + m.timeoutMs;
  let conn: Conn | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Connection timed out")), m.timeoutMs); });
  const run = async () => {
    // a connection that comes up after the exchange is over (or after its address's slice) is closed, not leaked
    const dialled = await dialEach(hp.hostname, (hostname, signal) => open(hostname, hp.port, signal), until, (late) => late.close());
    if (finished) { dialled.close(); throw new Error("Connection timed out"); }
    conn = dialled;
    if (send) await conn.write(send);
    let buf = new Uint8Array(0);
    while (!done(buf)) {
      const chunk = await conn.read();
      if (!chunk) break;
      // Check before allocating/concatenating: even a single oversized read
      // is untrusted and must not be copied into a larger process buffer.
      if (chunk.byteLength > MAX_PROTOCOL_REPLY_BYTES - buf.byteLength)
        throw new Error("Probe response exceeds byte budget");
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf); next.set(chunk, buf.length);
      buf = next;
    }
    return buf;
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    finished = true;
    clearTimeout(timer);
    try { conn?.close(); } catch { /* already closed */ }
  }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** SSLRequest: any real PostgreSQL server answers with a single 'S' (TLS available) or 'N'. */
async function postgresCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const ssl = new Uint8Array([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
  const reply = await exchange(m, 5432, ssl, (b) => b.length >= 1);
  const latencyMs = Date.now() - started;
  const c = reply[0];
  if (c === 0x53 /* S */ || c === 0x4e /* N */) return { ok: true, latencyMs };
  if (c === 0x45 /* E */) return { ok: true, latencyMs }; // ErrorResponse: still a PostgreSQL server
  return { ok: false, latencyMs, error: reply.length ? "Not a PostgreSQL server (unexpected reply)" : "Connection closed without a reply" };
}

/** The MySQL/MariaDB server speaks first: a handshake packet whose payload starts with protocol version 10. */
async function mysqlCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const reply = await exchange(m, 3306, null, (b) => b.length >= 5);
  const latencyMs = Date.now() - started;
  if (reply.length < 5) return { ok: false, latencyMs, error: "Connection closed without a handshake" };
  if (reply[4] === 0x0a) return { ok: true, latencyMs };
  if (reply[4] === 0xff) return { ok: false, latencyMs, error: `Server refused the connection: ${text(reply.slice(7)).replace(/[^\x20-\x7e]/g, "").slice(0, 200) || "error packet"}` };
  return { ok: false, latencyMs, error: "Not a MySQL server (unexpected handshake)" };
}

/** Inline PING: +PONG, or -NOAUTH / -WRONGPASS when a password is required (still a live Redis). */
async function redisCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const reply = await exchange(m, 6379, new TextEncoder().encode("PING\r\n"), (b) => b.includes(10));
  const latencyMs = Date.now() - started;
  const line = text(reply).split("\r\n")[0].slice(0, 200);
  if (line.startsWith("+PONG") || line.startsWith("-NOAUTH") || line.startsWith("-WRONGPASS")) return { ok: true, latencyMs };
  return { ok: false, latencyMs, error: line ? `Unexpected Redis reply: ${line}` : "Connection closed without a reply" };
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError") return "Request timed out";
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? e.message;
}
