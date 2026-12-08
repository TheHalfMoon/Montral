import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { openDatabase } from "@montral/db-pg";
import type { Database, OpenDatabase } from "@montral/repo";
import nodemailer from "nodemailer";
import sirv from "sirv";
import { createApp } from "./app";
import { configureEmail, setMailTransport } from "./email";
import { configureApns } from "./apns";
import { configureNetGuard } from "./netguard";
import { configureDns } from "./dns";
import { configureBrowserChecks } from "./browser-check";
import { configureManagedProbeRuntime, configureProbes, invalidateManagedProbeCache } from "./probes";
import type { Edition } from "./edition";
import { montralEdition } from "./montral-edition";
import { loadPlanCatalog } from "./plan-catalog";
import { runMontralMaintenance } from "./montral-maintenance";
import { subscriptionCatalogDrift } from "./montral-billing";
import { migrateMontralSchema } from "./schema-migrate";
import { applyWebSecurityHeaders } from "./web-security-headers";
import type { Bindings } from "./env";
import { processCheckMessage, runDueChecks } from "./scheduler";
import { createLocalCheckQueue, claimsForUnstarted } from "./local-check-queue";
import { scrubUntrustedForwarding } from "./node-proxy-peer";
import { createNodeTickGate } from "./node-tick-gate";
import { appHosts, lookupCustomDomain, recheckCustomDomains } from "./custom-domain";
import { recheckSsoDomains } from "./sso-domains";
import { routeCustomDomain, STATUS_DOMAIN_HEADER } from "./custom-domain-node";
import { auditRetentionDays } from "./audit";
import { fatalMigrationProblem } from "./startup-schema";
import { createFileManagedProbeKekProvider } from "./managed-probe-kek-file-provider";
import { flushPendingManagedProbeRevocations } from "./managed-probe-lifecycle-delivery";
import { managedProbeSignerFromEnv } from "./operator";
import { parseCheckQueueConfig, parseMontralRole } from "./runtime-role";

/**
 * Self-hosted entry point (Docker): one Node process serving the API, the Astro web build and the check
 * scheduler (or split via `MONTRAL_ROLE=api|worker`), against a single Postgres pool.
 */
const env = process.env as unknown as Bindings & Record<string, string | undefined>;
const role = parseMontralRole(env.MONTRAL_ROLE);
const queueConfig = parseCheckQueueConfig(env);
const need = (k: string) => {
  if (!env[k]) throw new Error(`${k} is required`);
  return env[k]!;
};
const port = Number(env.PORT ?? 8080);
const databaseUrl = need("DATABASE_URL");
// the placeholder from .env.docker.example must never reach production: it would let anyone forge sessions
for (const k of ["BETTER_AUTH_SECRET", "CRON_SECRET"] as const) {
  const v = env[k];
  if (v && (/^change-me/i.test(v) || v.length < 16)) throw new Error(`${k} is a placeholder or too short: generate one with \`openssl rand -hex 32\``);
}
need("BETTER_AUTH_SECRET");
env.BETTER_AUTH_URL ||= env.WEB_ORIGIN || `http://localhost:${port}`;
env.WEB_ORIGIN ||= env.BETTER_AUTH_URL;
// SSR pages of the web build call the API over loopback
process.env.API_ORIGIN ||= `http://127.0.0.1:${port}`;
// tells the web build's SSR that this router strips and sets the custom-domain header (custom-domain-node.ts)
process.env.MONTRAL_STATUS_DOMAINS = "node";

// The plan catalog of a metered deployment is operator configuration kept out of the repository (plan-catalog.ts). The
// file is read once here; an unreadable or invalid one stops the server instead of metering with a guess.
// Logs contain only safe catalog metadata and missing-field paths, never plan names, prices or allowances.
if (env.MONTRAL_METERING_ENABLED === "true" && env.MONTRAL_PLAN_CONFIG?.trim()) {
  if (env.MONTRAL_PLAN_CONFIG_JSON?.trim()) throw new Error("Set either MONTRAL_PLAN_CONFIG or MONTRAL_PLAN_CONFIG_JSON, not both");
  try {
    env.MONTRAL_PLAN_CONFIG_JSON = readFileSync(env.MONTRAL_PLAN_CONFIG.trim(), "utf8");
  } catch {
    throw new Error("MONTRAL_PLAN_CONFIG: the plan catalog file could not be read");
  }
}
if (env.MONTRAL_METERING_ENABLED === "true") {
  const catalog = await loadPlanCatalog(env);
  console.log(`metering: plan catalog ${catalog.version} (${catalog.source}, ${catalog.plans.size} plans)`);
}

// SMTP (any provider; RESEND_API_KEY is a shortcut for Resend): either one SMTP_URL (smtps://user:pass@host:465, smtp://host:587?...) or discrete SMTP_HOST/PORT/USER/PASS/SECURE
const smtpConfig = env.SMTP_URL
  ? env.SMTP_URL
  : env.RESEND_API_KEY && !env.SMTP_HOST
    ? { host: "smtp.resend.com", port: 465, secure: true, auth: { user: "resend", pass: env.RESEND_API_KEY } } // Resend's SMTP relay
  : env.SMTP_HOST
    ? {
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT ?? (env.SMTP_SECURE === "true" ? 465 : 587)),
        secure: env.SMTP_SECURE === "true", // true = implicit TLS (465); false = STARTTLS when offered (587/25)
        ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS ?? "" } } : {}),
      }
    : undefined;
if (smtpConfig) {
  if (!env.EMAIL_FROM) console.warn("SMTP is configured but EMAIL_FROM is not set: emails will only be logged");
  else {
    const smtp = nodemailer.createTransport(smtpConfig);
    setMailTransport((m) => smtp.sendMail({ from: { name: m.fromName, address: m.from }, to: m.to, subject: m.subject, html: m.html, text: m.text, headers: m.headers }));
    // report a bad host/credentials at startup instead of on the first invitation; never fatal
    smtp.verify().then(
      () => console.log("smtp: connection verified"),
      () => console.warn("smtp: connection verification failed; outbound emails are unavailable"),
    );
  }
}
configureEmail(env);
configureNetGuard(env);
configureDns(env);
configureBrowserChecks(env);
configureProbes(env);
configureApns(env);

const database: Database = openDatabase(databaseUrl, { max: Number(env.DB_POOL_MAX) || 10 });
/** The app opens and closes a database per request (Workers); here every request shares the one pool. */
const shared: OpenDatabase = () => ({ ...database, close: async () => {} });
/** The edition: self-hosted is the open-source one, unmetered. */
const edition: Edition = montralEdition;
const entitlements = edition.entitlements({ database, env: env as never });
const managedProbeKekDirectory = env.MONTRAL_MANAGED_PROBE_KEK_DIR?.trim();
const managedProbeKekProvider = managedProbeKekDirectory
  ? createFileManagedProbeKekProvider(managedProbeKekDirectory)
  : undefined;
configureManagedProbeRuntime({
  enabled: env.MANAGED_PROBE_ACTIVATION_ENABLED === "true" && Boolean(managedProbeKekProvider),
  kekProvider: managedProbeKekProvider,
});
const app = createApp(shared, { edition, managedProbeKekProvider });

const runIngress = role === "all" || role === "api";
const runWorker = role === "all" || role === "worker";

// In-process Cloudflare Queue substitute. Reserve every delayed, ready and
// running task inside one finite, atomically accepting backpressure budget.
// On rejection runDueChecks releases the entire unsent batch's DB claims.
const queue = runWorker
  ? createLocalCheckQueue(
      (message) => processCheckMessage(database.repo, message, entitlements),
      queueConfig,
    )
  : undefined;

// the web build is optional so the API can also run on its own
const webDist = resolve(env.WEB_DIST ?? "web");
type NodeHandler = (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
let astro: NodeHandler | undefined;
let assets: NodeHandler | undefined;
if (runIngress) {
  try {
    astro = (await import(pathToFileURL(`${webDist}/server/entry.mjs`).href)).handler;
    assets = sirv(`${webDist}/client`, { etag: true, maxAge: 0 }) as NodeHandler;
  } catch {
    console.warn("web build unavailable; serving the API only");
  }
}

const honoListener = getRequestListener((req) => app.fetch(req, env));
const isApi = (url = "") => /^\/(api|hooks|internal|health|\.well-known)(\/|\?|$)/.test(url);

const ownHosts = appHosts(env);
const finish = (res: ServerResponse) => (err?: unknown) => {
  res.statusCode = err ? 500 : 404;
  res.end(err ? "Internal error" : "Not found");
};
/** The app itself: API routes to Hono, everything else to the web build. */
function serveApp(req: IncomingMessage, res: ServerResponse) {
  if (isApi(req.url) || !astro || !assets) return void honoListener(req, res);
  applyWebSecurityHeaders(req.url, res);
  // hashed /_astro files are immutable; sirv answers other static files and falls through for SSR routes
  assets(req, res, () => astro!(req, res, finish(res)));
}

const server = createServer((req, res) => {
  if (!runIngress) {
    if (req.url === "/health" || req.url === "/api/health") return void honoListener(req, res);
    res.statusCode = 404;
    res.end("Not found");
    return;
  }
  const trustedPeer = scrubUntrustedForwarding(req, env); // Fail closed on direct/unpinned ingress
  delete req.headers[STATUS_DOMAIN_HEADER]; // only the custom-domain router below may set it
  // A verified status page domain serves that page and nothing else; any other host is the app.
  routeCustomDomain(req, res, {
    trustedPeer,
    ownHosts,
    lookup: (host) => lookupCustomDomain((sql, params) => database.query(sql, params), host),
    api: (q, s) => void honoListener(q, s),
    page: (q, s) => (astro ? astro(q, s, finish(s)) : finish(s)()),
    asset: (q, s) => (assets ? assets(q, s, () => finish(s)()) : finish(s)()),
  }).then(
    (handled) => { if (!handled) serveApp(req, res); },
    () => { if (!res.headersSent) finish(res)(true); },
  );
});

/**
 * After switching billing to catalog variants (or editing the catalog), warn when live subscriptions name plan ids the
 * catalog no longer defines, or variants it no longer lists. Counts and plan ids only. Never fatal.
 */
async function warnBillingCatalogDrift() {
  try {
    const drift = await subscriptionCatalogDrift(database, env as never);
    if (!drift) return;
    if (drift.missingPlans.length) {
      console.warn(`billing: live subscriptions name plan ids missing from the plan catalog (they get the default plan): ${drift.missingPlans.map((m) => `${m.plan}=${m.count}`).join(", ")}`);
    }
    if (drift.unmappedVariants > 0) {
      console.warn(`billing: ${drift.unmappedVariants} live subscription(s) use a provider variant the ${drift.source === "catalog" ? "plan catalog" : "environment"} does not map; their plan is kept, plan changes by that variant are refused`);
    }
  } catch {
    console.warn("billing: the subscription catalog check could not run; private diagnostics suppressed");
  }
}

// retry: on a fresh `docker compose up` Postgres may still be starting
for (let attempt = 1; ; attempt++) {
  try {
    const applied = await migrateMontralSchema(database, edition);
    if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`);
    await warnBillingCatalogDrift();
    break;
  } catch (error) {
    // A database migrated by a newer (or another) build: retrying cannot help, so refuse at once, before listening.
    const fatal = fatalMigrationProblem(error);
    if (fatal) {
      console.error(`montral: ${fatal}`);
      await database.close(1).catch(() => {});
      process.exit(1);
    }
    if (attempt >= 30) throw new Error("Database connection/migration unavailable after bounded startup retries");
    console.warn("database connection/migration unavailable; retrying");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

server.listen(port, env.BIND_HOST || "0.0.0.0", () => console.log(`montral: server listening on port ${port} (role=${role})`));

// A tick normally takes well under a second, and a failing one (database down) ends quickly with an error. One that
// never ends is a hung database call: it would block every later tick while /health keeps answering. Nothing else can
// recover that, so exit and let the container's restart policy bring the process back. State lives in Postgres.
const TICK_STUCK_MS = 5 * 60_000;
let stopping = false; // set once by stop(); timers check it before starting new work
let tickStartedAt = 0; // 0 = no tick running
let lastHookPruneAt = 0; // successful Montral maintenance completion only
const tickGate = createNodeTickGate();
const tick = runWorker ? setInterval(() => {
  tickGate.start(async () => {
    tickStartedAt = Date.now();
    try {
      try {
        await runDueChecks(database.repo, queue!, entitlements, { monthlyReportsPaused: env.MONTRAL_MONTHLY_REPORTS_PAUSED === "true", auditRetentionDays: auditRetentionDays(env) });
      } catch {
        console.error("monitor scheduler failed; private diagnostic suppressed");
      }
      // Cleanup is independent of monitor checks: a broken monitor job may not
      // delay seven-day webhook expiry or orphaned sandbox checkout nonce cleanup.
      if (Date.now() - lastHookPruneAt >= 5 * 60_000) {
        try {
          const signer = managedProbeSignerFromEnv(env);
          await runMontralMaintenance(
            database,
            signer ? () => flushPendingManagedProbeRevocations({ repo: database.repo, ...signer }) : undefined,
            async () => {
              const expired = await (database.repo.expireManagedProbeCredentials?.() ?? Promise.resolve(0));
              if (expired > 0) invalidateManagedProbeCache();
              return expired;
            },
          );
          lastHookPruneAt = Date.now();
        } catch {
          console.error("montral maintenance failed; private diagnostic suppressed");
          // No timestamp update: try again on the next scheduled tick.
        }
      }
    } finally {
      tickStartedAt = 0;
    }
  });
}, 30_000) : undefined;
// Verified custom domains keep proving control of their TXT record (policy in custom-domain.ts). On its own timer,
// outside the monitor tick: slow or blackholed DNS must never delay checks. Rows are claimed in the database, so
// several servers share the work; one run at a time per process, bounded by the policy's time budget.
let domainRecheckRunning = false;
const domainRecheck = runWorker ? setInterval(() => {
  if (domainRecheckRunning || stopping) return;
  domainRecheckRunning = true;
  recheckCustomDomains((sql, params) => database.query(sql, params), {
    shouldContinue: () => !stopping,
    transaction: database.transaction
      ? (work) => database.transaction!((scoped) => work((sql, params) => scoped.query(sql, params)))
      : undefined,
  })
    .then((r) => { if (r.withdrawn) console.error(`custom domains: verification withdrawn for ${r.withdrawn} domain(s) whose TXT record is gone`); })
    .catch(() => { if (!stopping) console.error("custom domain re-check failed; private diagnostic suppressed"); })
    // verified single sign-on email domains follow the same policy (sso-domains.ts)
    .then(() => (stopping ? null : recheckSsoDomains((sql, params) => database.query(sql, params), { shouldContinue: () => !stopping })))
    .then((r) => { if (r?.withdrawn) console.error(`sso domains: verification withdrawn for ${r.withdrawn} domain(s) whose TXT record is gone`); })
    .catch(() => { if (!stopping) console.error("sso domain re-check failed; private diagnostic suppressed"); })
    .finally(() => { domainRecheckRunning = false; });
}, 5 * 60_000) : undefined;
domainRecheck?.unref();
const watchdog = runWorker ? setInterval(() => {
  // The scheduler tick can complete while local queue handlers remain hung.
  // Restart rather than silently exhausting all buffered reservations.
  // In-flight work is not durable; this is availability detection, not
  // exactly-once delivery or multi-replica qualification.
  if (queue!.oldestRunningAgeMs() > TICK_STUCK_MS) {
    console.error("scheduler: local check queue worker stalled; exiting so the container restarts");
    process.exit(1);
  }
  if (tickStartedAt && Date.now() - tickStartedAt > TICK_STUCK_MS) {
    console.error(`scheduler: a tick has been running for over ${TICK_STUCK_MS / 60_000} minutes; exiting so the container restarts`);
    process.exit(1);
  }
}, 30_000) : undefined;
watchdog?.unref();

const stop = () => {
  if (stopping) return; // SIGTERM followed by SIGINT must not close the DB twice.
  stopping = true;
  if (tick) clearInterval(tick);
  if (watchdog) clearInterval(watchdog);
  if (domainRecheck) clearInterval(domainRecheck);
  const activeTick = tickGate.stopAndWait();
  const closedServer = new Promise<boolean>((resolve) => {
    server.close((err) => resolve(!err));
  }); // wait for admitted HTTP requests before closing their database
  const unstarted = queue ? queue.stopAndTakeUnstarted() : [];
  // A hard bound avoids an indefinitely hung worker blocking container shutdown.
  const hardStop = setTimeout(() => {
    console.error("shutdown: deadline exceeded; exiting for container recovery");
    process.exit(1);
  }, 8000);
  void (async () => {
    let healthy = true;
    const claims = claimsForUnstarted(unstarted);
    if (claims.length) {
      try { await database.repo.releaseClaims(claims); }
      catch { healthy = false; console.error("shutdown: unstarted claims could not be released"); }
    }
    const [tickResult, drainResult, ingressResult] = await Promise.allSettled([
      activeTick, queue ? queue.waitForRunning(5000) : Promise.resolve(true), closedServer,
    ]);
    if (tickResult.status !== "fulfilled" || ingressResult.status !== "fulfilled" || !ingressResult.value) {
      healthy = false;
      console.error("shutdown: active scheduler tick or HTTP ingress did not settle");
    }
    if (drainResult.status !== "fulfilled" || !drainResult.value) {
      healthy = false;
      console.error("shutdown: running check handler did not drain before deadline");
    }
    await database.close(2);
    return healthy;
  })().then(
    (healthy) => { clearTimeout(hardStop); process.exit(healthy ? 0 : 1); },
    () => { clearTimeout(hardStop); console.error("shutdown: graceful stop failed"); process.exit(1); },
  );
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
