#!/usr/bin/env node
/**
 * End-to-end Montral v0.1.0 Community self-host qualification journey.
 * Uses local disposable PostgreSQL databases, loopback HTTP target, loopback SMTP
 * sink, and loopback Standard Webhooks receiver. Zero external network calls.
 *
 * Requires: TEST_DATABASE_URL (local postgres://.../montral_test_... base URL),
 *           built apps/web/dist and apps/api/dist/server.mjs, plus pg_dump/pg_restore/psql in PATH.
 */
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const baseConn = process.env.TEST_DATABASE_URL;
if (!baseConn) throw new Error("TEST_DATABASE_URL is required");
const parsedBase = new URL(baseConn);
if (!["127.0.0.1", "localhost"].includes(parsedBase.hostname) || !/^\/montral_(?:ci|test_[a-zA-Z0-9_]+)$/.test(parsedBase.pathname)) {
  throw new Error("Refusing v0.1.0 journey qualification on nonlocal or nondisposable database");
}

const pidSuffix = `${process.pid}_${Date.now().toString().slice(-4)}`;
const primaryDb = `montral_test_v010_${pidSuffix}`;
const restoreDb = `montral_test_v010_restore_${pidSuffix}`;
const primaryUrl = new URL(baseConn);
primaryUrl.pathname = `/${primaryDb}`;
const restoreUrl = new URL(baseConn);
restoreUrl.pathname = `/${restoreDb}`;
const adminUrl = new URL(baseConn);
adminUrl.pathname = "/postgres";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const pgEnv = {
  ...process.env,
  PGHOST: parsedBase.hostname,
  PGPORT: parsedBase.port || "5432",
  PGUSER: decodeURIComponent(parsedBase.username || "postgres"),
  PGPASSWORD: decodeURIComponent(parsedBase.password || ""),
};

function psqlExec(connStr, sqlText) {
  execFileSync("psql", [connStr, "-w", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", sqlText], {
    env: pgEnv,
    timeout: 30_000,
  });
}

async function getFreePort() {
  return await new Promise((done, fail) => {
    const s = createTcp();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => done(p));
    });
  });
}

function slotOf(id) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 6;
}

function verifyStandardWebhookSignature(rawBody, headers, secret) {
  const id = headers["webhook-id"];
  const ts = headers["webhook-timestamp"];
  const sigHeader = headers["webhook-signature"];
  if (!id || !ts || !sigHeader) return false;
  const keyBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice(6), "base64")
    : Buffer.from(secret, "utf8");
  const expectedMac = createHmac("sha256", keyBytes).update(`${id}.${ts}.${rawBody}`).digest("base64");
  const expectedSig = `v1,${expectedMac}`;
  return String(sigHeader).split(/\s+/).includes(expectedSig);
}

const tempDir = mkdtempSync(join(tmpdir(), "montral-v010-"));
const dumpPath = join(tempDir, "montral-v010.dump");

// Loopback target server (healthy 200 initially, switchable to 500)
let targetHealthy = true;
const targetServer = createHttp((_req, res) => {
  if (targetHealthy) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  } else {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "simulated outage" }));
  }
});

// Loopback webhook receiver capturing raw body + headers
const webhookSecret = `whsec_${randomBytes(24).toString("base64")}`;
const receivedWebhooks = [];
const webhookServer = createHttp((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const validSig = verifyStandardWebhookSignature(rawBody, req.headers, webhookSecret);
    receivedWebhooks.push({ headers: req.headers, rawBody, validSig });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ received: true, validSig }));
  });
});

// Loopback SMTP sink
const smtpMessages = [];
const smtpServer = createTcp((socket) => {
  socket.setEncoding("utf8");
  let buf = "";
  let inData = false;
  let dataLines = [];
  let rcpt = "";
  socket.write("220 localhost Montral v0.1.0 SMTP sink\r\n");
  socket.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const idx = buf.indexOf("\r\n");
      if (idx < 0) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (inData) {
        if (line === ".") {
          smtpMessages.push({ to: rcpt, raw: dataLines.join("\n") });
          dataLines = [];
          inData = false;
          socket.write("250 2.0.0 OK\r\n");
        } else {
          dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        }
        continue;
      }
      const cmd = line.split(" ")[0].toUpperCase();
      if (cmd === "EHLO" || cmd === "HELO") socket.write("250-localhost\r\n250 PIPELINING\r\n");
      else if (cmd === "MAIL") { rcpt = ""; socket.write("250 OK\r\n"); }
      else if (cmd === "RCPT") {
        rcpt = line.slice(line.indexOf("<") + 1, line.lastIndexOf(">")).toLowerCase();
        socket.write("250 OK\r\n");
      } else if (cmd === "DATA") { inData = true; socket.write("354 End with .\r\n"); }
      else if (cmd === "QUIT") socket.end("221 Bye\r\n");
      else socket.write("250 OK\r\n");
    }
  });
});

await new Promise((done) => targetServer.listen(0, "127.0.0.1", done));
await new Promise((done) => webhookServer.listen(0, "127.0.0.1", done));
await new Promise((done) => smtpServer.listen(0, "127.0.0.1", done));

const targetPort = targetServer.address().port;
const hookPort = webhookServer.address().port;
const smtpPort = smtpServer.address().port;
const runtimeAuthSecret = randomBytes(32).toString("hex");
const runtimeCronSecret = randomBytes(24).toString("hex");

function bootServer(dbUrl, port) {
  const baseUrl = `http://127.0.0.1:${port}`;
  let logs = "";
  const proc = spawn(process.execPath, [resolve("apps/api/dist/server.mjs")], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PORT: String(port),
      BIND_HOST: "127.0.0.1",
      WEB_ORIGIN: baseUrl,
      BETTER_AUTH_URL: baseUrl,
      WEB_DIST: resolve("apps/web/dist"),
      BETTER_AUTH_SECRET: runtimeAuthSecret,
      CRON_SECRET: runtimeCronSecret,
      ALLOW_PRIVATE_TARGETS: "true",
      TRUST_PROXY: "true",
      SMTP_URL: "",
      RESEND_API_KEY: "",
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(smtpPort),
      SMTP_SECURE: "false",
      SMTP_USER: "",
      SMTP_PASS: "",
      EMAIL_FROM: "alerts@example.test",
      MONTRAL_BILLING_ENABLED: "false",
      MONTRAL_METERING_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [proc.stdout, proc.stderr]) {
    s.setEncoding("utf8");
    s.on("data", (d) => { logs = (logs + d).slice(-6000); });
  }
  return { proc, baseUrl, getLogs: () => logs };
}

async function waitHealthy(server, requireSmtp = false) {
  for (let i = 0; i < 120; i++) {
    if (server.proc.exitCode !== null) {
      throw new Error(`Server exited early (${server.proc.exitCode}): ${server.getLogs()}`);
    }
    try {
      const r = await fetch(`${server.baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok && (await r.json()).ok) {
        if (!requireSmtp || server.getLogs().includes("smtp: connection verified")) return;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error(`Server did not become healthy cleanly: ${server.getLogs()}`);
}

async function stopServer(server) {
  if (!server || server.proc.exitCode !== null) return;
  server.proc.kill("SIGTERM");
  await Promise.race([new Promise((done) => server.proc.once("exit", done)), sleep(3000)]);
  if (server.proc.exitCode === null) server.proc.kill("SIGKILL");
}

let activeServer = null;
try {
  psqlExec(adminUrl.href, `CREATE DATABASE "${primaryDb}"`);
  psqlExec(adminUrl.href, `CREATE DATABASE "${restoreDb}"`);
  const port1 = await getFreePort();
  activeServer = bootServer(primaryUrl.href, port1);
  await waitHealthy(activeServer, true);

  let cookie = "";
  const apiCall = async (baseUrl, method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        origin: baseUrl,
        "x-forwarded-for": "198.51.100.42",
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const setCookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    if (setCookie) cookie = setCookie;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed, text };
  };

  // 1. OpenAPI check + Sign up
  const openapi = await apiCall(activeServer.baseUrl, "GET", "/api/openapi.json");
  if (openapi.status !== 200 || !String(openapi.body?.openapi || "").startsWith("3.1")) {
    throw new Error(`OpenAPI check failed: ${openapi.status}`);
  }

  const email = `v010-${Date.now()}@example.test`;
  const signup = await apiCall(activeServer.baseUrl, "POST", "/api/auth/sign-up/email", {
    email,
    name: "Release Qualifier",
    password: "correct horse battery",
  });
  if (signup.status !== 200) throw new Error(`Signup failed ${signup.status}: ${signup.text}`);

  // 2. Channels: Email + Signed Webhook
  const emailChan = await apiCall(activeServer.baseUrl, "POST", "/api/channels", {
    name: "v010 Email",
    type: "email",
    config: { to: "ops-alert@example.test" },
  });
  if (emailChan.status !== 201) throw new Error(`Email channel failed: ${emailChan.text}`);

  const hookChan = await apiCall(activeServer.baseUrl, "POST", "/api/channels", {
    name: "v010 Signed Webhook",
    type: "webhook",
    config: { url: `http://127.0.0.1:${hookPort}/webhook`, secret: webhookSecret },
  });
  if (hookChan.status !== 201) throw new Error(`Webhook channel failed: ${hookChan.text}`);

  // 3. Create HTTP monitor in hash slot 0 for fast deterministic scheduled run
  let monitor = null;
  for (let i = 0; i < 30; i++) {
    const candidate = await apiCall(activeServer.baseUrl, "POST", "/api/monitors", {
      name: `v010 API Monitor ${i}`,
      type: "http",
      target: `http://127.0.0.1:${targetPort}/health`,
      intervalSec: 60,
      failureThreshold: 1,
      recoveryThreshold: 1,
      sloTargetPct: 99.9,
      sloWindowDays: 30,
      channelIds: [emailChan.body.id, hookChan.body.id],
    });
    if (candidate.status !== 201) throw new Error(`Create monitor failed: ${candidate.text}`);
    if (!monitor || slotOf(candidate.body.id) < slotOf(monitor.id)) monitor = candidate.body;
    if (slotOf(monitor.id) === 0) break;
  }

  // 4. Create public status page with showLatency=true
  const slug = `v010-status-${Date.now().toString().slice(-5)}`;
  const statusPage = await apiCall(activeServer.baseUrl, "POST", "/api/status-pages", {
    slug,
    title: "Montral v0.1.0 Qualification Status",
    showLatency: true,
    monitorIds: [monitor.id],
  });
  if (statusPage.status !== 201) throw new Error(`Status page create failed: ${statusPage.text}`);

  // 5. Run healthy check -> UP
  psqlExec(primaryUrl.href, `UPDATE monitor SET next_check_at = now() - interval '3 seconds' WHERE id = '${monitor.id}'`);
  const runUp = await fetch(`${activeServer.baseUrl}/internal/run-checks`, {
    method: "POST",
    headers: { "x-cron-secret": runtimeCronSecret },
  });
  if (runUp.status !== 200) throw new Error(`run-checks healthy failed: ${runUp.status}`);

  for (let i = 0; i < 60; i++) {
    const m = await apiCall(activeServer.baseUrl, "GET", `/api/monitors/${monitor.id}`);
    if (m.body?.status === "up") break;
    if (i === 59) throw new Error(`Monitor did not transition to UP: ${m.text}`);
    await sleep(200);
  }

  // 6. Flip target to 500 -> DOWN + Auto-Incident + Email & Signed Webhook deliveries
  targetHealthy = false;
  psqlExec(primaryUrl.href, `UPDATE monitor SET next_check_at = now() - interval '3 seconds' WHERE id = '${monitor.id}'`);
  const runDown = await fetch(`${activeServer.baseUrl}/internal/run-checks`, {
    method: "POST",
    headers: { "x-cron-secret": runtimeCronSecret },
  });
  if (runDown.status !== 200) throw new Error(`run-checks down failed: ${runDown.status}`);

  let openIncident = null;
  for (let i = 0; i < 80; i++) {
    const m = await apiCall(activeServer.baseUrl, "GET", `/api/monitors/${monitor.id}`);
    const incs = await apiCall(activeServer.baseUrl, "GET", "/api/incidents");
    const smtpDown = smtpMessages.filter((msg) => msg.to === "ops-alert@example.test" && /is down/i.test(msg.raw));
    const hookValid = receivedWebhooks.filter((h) => h.validSig);
    openIncident = (incs.body || []).find((x) => x.monitorId === monitor.id && x.auto === true && x.status === "investigating");
    if (m.body?.status === "down" && openIncident && smtpDown.length >= 1 && hookValid.length >= 1) break;
    if (i === 79) {
      throw new Error(`Outage journey incomplete: status=${m.body?.status} incident=${Boolean(openIncident)} smtp=${smtpDown.length} hooks=${receivedWebhooks.length} validHooks=${hookValid.length}`);
    }
    await sleep(250);
  }

  // 7. Public status page JSON + RSS + Atom
  const pubJson = await apiCall(activeServer.baseUrl, "GET", `/api/public/status/${slug}`);
  if (
    pubJson.status !== 200 ||
    pubJson.body?.page?.showLatency !== true ||
    pubJson.body?.components?.length !== 1 ||
    typeof pubJson.body?.components?.[0]?.latencyMs !== "number"
  ) {
    throw new Error(`Public status JSON invalid: ${pubJson.status} ${pubJson.text}`);
  }
  const rss = await apiCall(activeServer.baseUrl, "GET", `/api/public/status/${slug}/rss.xml`);
  if (rss.status !== 200 || !rss.text.includes("<rss")) throw new Error(`RSS feed failed: ${rss.status}`);
  const atom = await apiCall(activeServer.baseUrl, "GET", `/api/public/status/${slug}/atom.xml`);
  if (atom.status !== 200 || !atom.text.includes("<feed")) throw new Error(`Atom feed failed: ${atom.status}`);

  // 8. Stop server -> pg_dump -> pg_restore into restoreDb -> restart -> verify persistence
  await stopServer(activeServer);
  activeServer = null;

  execFileSync("pg_dump", ["-Fc", "-f", dumpPath, primaryUrl.href], { env: pgEnv, timeout: 30_000 });
  execFileSync("pg_restore", ["--no-owner", "-d", restoreUrl.href, dumpPath], { env: pgEnv, timeout: 30_000 });

  const port2 = await getFreePort();
  activeServer = bootServer(restoreUrl.href, port2);
  await waitHealthy(activeServer, true);

  const restoredMon = await apiCall(activeServer.baseUrl, "GET", `/api/monitors/${monitor.id}`);
  const restoredIncs = await apiCall(activeServer.baseUrl, "GET", "/api/incidents");
  const restoredPub = await apiCall(activeServer.baseUrl, "GET", `/api/public/status/${slug}`);
  if (restoredMon.status !== 200 || restoredMon.body?.status !== "down") {
    throw new Error(`Restored monitor state mismatch: ${restoredMon.status} ${restoredMon.text}`);
  }
  if (!(restoredIncs.body || []).some((x) => x.id === openIncident.id && x.status === "investigating")) {
    throw new Error(`Restored incident missing: ${restoredIncs.text}`);
  }
  if (restoredPub.status !== 200 || restoredPub.body?.components?.length !== 1 || restoredPub.body?.incidents?.length !== 1) {
    throw new Error(`Restored public status page mismatch: ${restoredPub.text}`);
  }

  console.log(JSON.stringify({
    status: "V010_JOURNEY_PASS",
    primaryDb,
    restoreDb,
    monitorId: monitor.id,
    incidentId: openIncident.id,
    smtpDelivered: smtpMessages.length,
    webhooksDelivered: receivedWebhooks.length,
    webhooksHmacVerified: receivedWebhooks.filter((h) => h.validSig).length,
    feedsChecked: ["/api/openapi.json", `/api/public/status/${slug}`, `/api/public/status/${slug}/rss.xml`, `/api/public/status/${slug}/atom.xml`],
  }, null, 2));
} finally {
  await stopServer(activeServer);
  await new Promise((done) => targetServer.close(done));
  await new Promise((done) => webhookServer.close(done));
  await new Promise((done) => smtpServer.close(done));
  rmSync(tempDir, { recursive: true, force: true });
  psqlExec(adminUrl.href, `DROP DATABASE IF EXISTS "${primaryDb}" WITH (FORCE)`);
  psqlExec(adminUrl.href, `DROP DATABASE IF EXISTS "${restoreDb}" WITH (FORCE)`);
}
