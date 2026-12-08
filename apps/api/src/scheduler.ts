import { PlanCatalogError } from "./plan-catalog";
import type { Monitor, Repo } from "@montral/repo";
import { dispatchAlert, reconcileIncidentAlerts, retryDeliveries, sendEscalations, sendMaintenanceReminders, sendReminders, sweepDeliveries, wasDelivered } from "./alerts";
import type { CheckOutcome } from "./checker";
import { sendMonthlyReports } from "./reports";
import { deactivatedRegions, measure, type Measured } from "./probes";
import { AUTO, effectiveRegions, PROBE_TYPES, withinPlanRegions } from "./regions";
import { creditCost, unmetered, type Entitlements } from "./entitlements";
import { certificateIncidentTitle } from "./certificate";
import { BROWSER_BUSY, BROWSER_UNCHECKED_AFTER, browserAvailable, browserCheckWorstCaseMs, browserProbeDue } from "./browser-check";
import { sendEmail } from "./email";
import { AUDIT_RETENTION_DEFAULT_DAYS } from "./audit";

/** Monitors that watch an expiry date (domain registration, TLS certificate) rather than whether a service answers. */
const expiryCheck = (m: Pick<Monitor, "type">) => m.type === "domain" || m.type === "certificate";

const CONCURRENCY = 20;

/** Monitors per queue message. One message = 3 billable queue operations, so pack many. */
export const MESSAGE_SIZE = 25;
const CLAIM_LIMIT = 1000;
const MAX_ROUNDS = 10;
/** Without a queue the checks run inside the cron invocation; stay under the Free plan's 50 subrequests. */
const INLINE_LIMIT = 40;

/** Checks of one cron tick are spread over this many delay slots so they don't all hit the network in the same second. */
const SLOTS = 6;
const SLOT_SECONDS = 8;
/** Stable per-monitor slot: a monitor keeps the same second-offset within the minute on every run. */
export function slotOf(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % SLOTS;
}

/**
 * `at` holds the leased deadlines for heartbeat validation. `generations` names runs independently of interval
 * changes, so an old redelivery cannot repeat a check or advance the monitor after a newer run.
 */
export type CheckMessage = { ids: string[]; at?: string[]; generations?: number[] };
export type CheckQueue = { sendBatch(messages: { body: CheckMessage; delaySeconds?: number }[]): Promise<unknown> };

/**
 * Cron entry point. Leases every due monitor and either fans the work out to the queue
 * (production) or runs the checks inline (local dev / no queue bound). Returns how many were due.
 */
export type SchedulerOptions = Readonly<{ monthlyReportsPaused?: boolean; /** days workspace audit events are kept (see audit.ts) */ auditRetentionDays?: number; authSecret?: string }>;
export async function runDueChecks(repo: Repo, queue?: CheckQueue, entitlements: Entitlements = unmetered, options: SchedulerOptions = {}) {
  let total = 0;
  const limit = queue ? CLAIM_LIMIT : INLINE_LIMIT;
  for (let round = 0; round < (queue ? MAX_ROUNDS : 1); round++) {
    const due = await repo.claimDue(limit);
    total += due.length;
    if (queue) {
      const claimed = new Map(due.map((m) => [m.id, m.nextCheckAt] as const));
      const generations = new Map(due.map((m) => [m.id, m.runGeneration] as const));
      const messages: { body: CheckMessage; delaySeconds: number }[] = [];
      for (let slot = 0; slot < SLOTS; slot++) {
        const ids = due.filter((m) => slotOf(m.id) === slot).map((m) => m.id);
        for (let i = 0; i < ids.length; i += MESSAGE_SIZE) {
          const part = ids.slice(i, i + MESSAGE_SIZE);
          const times = part.map((id) => claimed.get(id));
          const body: CheckMessage = times.every(Boolean) ? { ids: part, at: times.map((t) => t!.toISOString()) } : { ids: part };
          const runs = part.map((id) => generations.get(id));
          if (body.at && runs.every((g) => g !== undefined && Number.isSafeInteger(g) && g > 0)) body.generations = runs as number[];
          messages.push({ body, delaySeconds: slot * SLOT_SECONDS });
        }
      }
      // sendBatch accepts at most 100 messages per call
      for (let i = 0; i < messages.length; i += 100) {
        const chunk = messages.slice(i, i + 100);
        try {
          await queue.sendBatch(chunk);
        } catch (e) {
          // Claimed but not queued: without this the monitors would sit idle until their next interval. Hand back everything
          // of this round that was not sent and stop; the next tick picks it up again.
          console.error("could not queue checks, releasing them");
          const unsent = messages.slice(i).flatMap((m) => m.body.ids.map((id) => ({ id, token: claimed.get(id)! }))).filter((r) => r.token);
          await repo.releaseClaims(unsent).catch(() => console.error("could not release claims"));
          total -= unsent.length;
          return housekeeping(repo, queue, total, entitlements, options);
        }
      }
    } else {
      await checkMany(repo, due, entitlements, { authSecret: options.authSecret });
    }
    if (due.length < limit) break;
  }
  return housekeeping(repo, queue, total, entitlements, options);
}

/** Each housekeeping failure is isolated and logged by a fixed diagnostic only.
 * Provider/DB exceptions can contain bearer URLs, SMTP credentials, or raw monitor targets. */
const step = async (what: string, run: () => Promise<unknown>) => {
  try { await run(); } catch { console.error(`${what} failed`); }
};

async function housekeeping(repo: Repo, queue: CheckQueue | undefined, total = 0, entitlements: Entitlements = unmetered, options: SchedulerOptions = {}) {
  // committed automatic incident opens/resolves whose queue write lost its DB response or never committed
  await step("alert reconciliation", () => reconcileIncidentAlerts(repo, entitlements, queue ? 10 : 3));
  // alerts a dead worker left half-sent go back in line before the retries are picked up
  await step("delivery sweep", () => sweepDeliveries(repo));
  // failed incident alerts get another attempt (a few per tick; fewer when everything runs inline)
  await step("alert retry", () => retryDeliveries(repo, queue ? 10 : 3, entitlements));
  // incidents nobody has acknowledged: repeat the alert, escalate to the next level
  await step("alert reminders", () => sendReminders(repo, entitlements, queue ? 10 : 3));
  await step("alert escalations", () => sendEscalations(repo, entitlements, queue ? 10 : 3));
  // browser monitors that went unchecked: one digest per workspace to its owners and admins, at most one an hour
  await step("unchecked digests", () => sendUncheckedDigests(repo, entitlements));
  // active dual-window SLO burn-rate alerts across opted-in monitors
  await step("slo burn alerts", () => evaluateSloBurnAlerts(repo, entitlements));
  // cheap housekeeping once an hour
  if (new Date().getMinutes() === 0) await step("expired monitor purge", () => repo.purgeExpired());
  // audit events past their retention go through the database's prune function (the table refuses other deletes)
  if (new Date().getMinutes() === 0 && repo.pruneAuditEvents) await step("audit retention", () => repo.pruneAuditEvents!(options.auditRetentionDays ?? AUDIT_RETENTION_DEFAULT_DAYS));
  // reminders and reports are claimed in the database before they are sent, so a coarse cadence is enough
  if (new Date().getMinutes() % 5 === 0) {
    await sendMaintenanceReminders(repo, entitlements).catch(() => console.error("maintenance reminders failed"));
    // Controlled transition/incident kill-switch. This only blocks NEW monthly
    // legacy claims in this scheduler invocation; it does not stop ongoing
    // sends already in flight or alter critical monitor/incident housekeeping.
    // Deliberately does NOT start the staged outbox worker.
    if (!options.monthlyReportsPaused)
      await sendMonthlyReports(repo, new Date(), entitlements).catch(() => console.error("monthly reports failed"));
  }
  return total;
}

/**
 * Queue consumer: run the checks for one message. Throws (so the message is retried) only if the monitors cannot be
 * loaded or the runs cannot be marked as started, which happens before anything is checked or billed.
 *
 * Queues deliver at least once. A run is therefore started at most once: it is marked first, then billed and checked, so a
 * redelivery is dropped instead of charging again. The price is that a worker dying in between loses that single check.
 */
export async function processCheckMessage(repo: Repo, msg: CheckMessage, entitlements: Entitlements = unmetered, options: { authSecret?: string } = {}) {
  // Queue payloads may be stale or malformed. Reject them before touching the repo:
  // an undefined/invalid lease token must never accidentally start an unleased run.
  if (!Array.isArray(msg.ids) || msg.ids.length === 0 || msg.ids.length > MESSAGE_SIZE ||
      new Set(msg.ids).size !== msg.ids.length ||
      !msg.ids.every((id) => typeof id === "string" && id.length > 0) ||
      (msg.at !== undefined && (!Array.isArray(msg.at) || msg.at.length !== msg.ids.length ||
        !msg.at.every((at) => typeof at === "string" && Number.isFinite(Date.parse(at))))) ||
      (msg.generations !== undefined && (!Array.isArray(msg.generations) || !msg.at ||
        msg.generations.length !== msg.ids.length ||
        !msg.generations.every((g) => Number.isSafeInteger(g) && g > 0)))) {
    throw new Error("Invalid check message");
  }
  const monitors = await repo.monitorsByIds(msg.ids);
  const token = new Map(msg.at ? msg.ids.map((id, i) => [id, new Date(msg.at![i])] as const) : []);
  const generation = new Map(msg.generations ? msg.ids.map((id, i) => [id, msg.generations![i]] as const) : []);
  // a heartbeat that was pinged after it was claimed has a new due time and is not missing anything
  const pinged = (m: Monitor) => m.type === "heartbeat" && token.has(m.id) && m.nextCheckAt.getTime() !== token.get(m.id)!.getTime();
  const open = monitors.filter((m) => !m.paused && !pinged(m));
  const runs = open.filter((m) => token.has(m.id)).map((m) => ({ id: m.id, token: token.get(m.id)!, ...(generation.has(m.id) ? { generation: generation.get(m.id)! } : {}) }));
  const started = new Set(runs.length ? await repo.beginRuns(runs) : []);
  await checkMany(repo, open.filter((m) => !token.has(m.id) || started.has(m.id)).map((m) => ({
    ...m, runGeneration: generation.get(m.id),
  })), entitlements, { authSecret: options.authSecret });
}

/**
 * The monitors a workspace's remaining credits cover, in the order given; the others are left out for this round.
 * They were already leased, so they come due again after their interval and run once credits are back.
 */
/** At most one line a minute naming the cause, so a long outage is visible to the operator without flooding the log. */
let lastMeteringLog = 0;
function meteringFailed(e: unknown) {
  console.error("credits unavailable");
  if (Date.now() - lastMeteringLog < 60_000) return;
  lastMeteringLog = Date.now();
  console.error(`metering unavailable: ${e instanceof PlanCatalogError ? "the plan catalog is invalid" : "the usage ledger could not be reached"}; metered checks are being skipped`);
}

export async function withinCredits(
  monitors: Monitor[], entitlements: Entitlements,
  onPlanSkipped?: (skipped: Monitor[]) => Promise<unknown>,
  onReserved?: (monitor: Monitor, credits: number, chargedAt: Date, operationKey?: string) => void,
  deactivated: ReadonlySet<string> = new Set(),
): Promise<Monitor[]> {
  const byWorkspace = new Map<string, Monitor[]>();
  for (const m of monitors) byWorkspace.set(m.organizationId, [...(byWorkspace.get(m.organizationId) ?? []), m]);
  const allowed = new Map<string, Monitor>();
  await Promise.all([...byWorkspace].map(async ([workspaceId, due]) => {
    const planned = await withinPlanRegions(due, workspaceId, entitlements, onPlanSkipped);
    const list = planned.map((m) => {
      if (!deactivated.size || !(PROBE_TYPES as readonly string[]).includes(m.type)) return m;
      const activeRegions = effectiveRegions(m).filter((r) => r === AUTO || !deactivated.has(r));
      return activeRegions.length === effectiveRegions(m).length ? m : { ...m, regions: activeRegions.length ? activeRegions : [AUTO] };
    });
    const wanted = list.reduce((n, m) => n + creditCost(m), 0);
    const chargedAt = new Date();
    // A heartbeat has no outbound region charge. It must remain eligible even
    // when a metered deployment cannot perform persistent reservation I/O.
    for (const m of list.filter((item) => creditCost(item) === 0)) {
      allowed.set(m.id, m);
      onReserved?.(m, 0, chargedAt);
    }
    // Metered region checks use a durable scheduler generation as the operation
    // identity. The reservation and monthly credit debit commit in one database
    // transaction, so retries after a process restart cannot charge twice.
    if (wanted > 0 && entitlements.failClosed && (!entitlements.reserveRegionUsage || !entitlements.settleRegionUsage)) {
      meteringFailed(new Error("persistent region metering unavailable"));
      return;
    }
    if (wanted > 0 && entitlements.failClosed && entitlements.reserveRegionUsage) {
      const reservable = list.filter((m) => creditCost(m) > 0 && Number.isSafeInteger(m.runGeneration) && m.runGeneration! > 0);
      const missingGeneration = list.filter((m) => creditCost(m) > 0 && !reservable.includes(m));
      if (missingGeneration.length) meteringFailed(new Error("scheduled generation unavailable"));
      const operations = reservable.map((m) => ({
        operationKey: `scheduled:${m.id}:${m.runGeneration}`,
        monitorId: m.id,
        regions: effectiveRegions(m),
      }));
      if (operations.length === 0) return;
      try {
        const reservations = await entitlements.reserveRegionUsage(workspaceId, operations, chargedAt);
        const byKey = new Map(reservations.map((r) => [r.operationKey, r]));
        for (const m of list) {
          const cost = creditCost(m);
          if (cost === 0) continue;
          if (!reservable.includes(m)) continue;
          const operationKey = `scheduled:${m.id}:${m.runGeneration}`;
          const reservation = byKey.get(operationKey);
          if (!reservation?.granted) continue;
          allowed.set(m.id, m);
          onReserved?.(m, cost, chargedAt, operationKey);
        }
      } catch (e) {
        meteringFailed(e);
      }
      return;
    }
    let actuallyCharged = false;
    // A failing ledger: self-hosted (unmetered) runs the checks and logs the gap, so monitoring is never silenced; a
    // metered deployment grants nothing (failClosed), so a ledger or catalog failure never runs unmetered checks. The
    // skipped checks come due again; heartbeats (cost 0) are unaffected. The log names the cause for the operator.
    const granted = wanted === 0 ? 0 : await entitlements.spendCredits(workspaceId, wanted, chargedAt)
      .then((n) => { actuallyCharged = true; return n; })
      .catch((e) => (meteringFailed(e), entitlements.failClosed ? 0 : wanted));
    // A malformed successful metering response must not overauthorize paid probes.
    // Zero-credit heartbeat monitors remain eligible, and an actual ledger outage
    // retains the existing monitoring-availability fallback above.
    const valid = Number.isSafeInteger(granted) && granted >= 0 && granted <= wanted;
    if (!valid) console.error("credit allowance invalid");
    let left = valid ? granted : 0;
    for (const m of list) {
      const cost = creditCost(m);
      if (cost <= left) {
        left -= cost;
        allowed.set(m.id, m);
        // A self-hosted ledger outage runs checks unmetered: do not refund a charge
        // that was never booked. Successful metered reservations can be settled
        // after the actual region checks have returned.
        onReserved?.(m, actuallyCharged ? cost : 0, chargedAt);
      }
    }
    // An allowance can grant part of a batch that cannot cover the next full
    // monitor. Return the unused remainder, instead of silently charging it.
    if (actuallyCharged && valid && left > 0) await refundCredits(workspaceId, left, entitlements, chargedAt);
  }));
  return monitors.flatMap((m) => (allowed.has(m.id) ? [allowed.get(m.id)!] : []));
}

/** Wall time one queue task may spend on a workspace's browser checks (well under the 5-minute stall watchdog). */
export const BROWSER_TASK_BUDGET_MS = 120_000;
/**
 * What one browser check can take at most (browser-check.ts): slot wait, an availability probe if one is due, start-up,
 * its journey, shutdown and the runner call's grace. The longest journey (60 s) through the runner comes to 120 s.
 */
export const browserCheckCeilingMs = (m: Pick<Monitor, "browser">) => browserCheckWorstCaseMs((m.browser as { timeoutMs?: number } | null)?.timeoutMs ?? 30_000);
/** Workspaces whose browser checks a queue task of this process is running: at most one task (queue slot) each. */
const browserTasksRunning = new Set<string>();

export type CheckManyOptions = { browserBudgetMs?: number; now?: () => number; authSecret?: string };

export async function checkMany(repo: Repo, due: Monitor[], entitlements: Entitlements, opts: CheckManyOptions = {}) {
  // Browser monitors are charged one by one just before their journey is launched (browserTask), the rest up front.
  const regionReservations = new Map<string, { credits: number; chargedAt: Date; settlementKey: string }>();
  const browser = due.filter((m) => m.type === "browser");
  const deactivated = await deactivatedRegions(repo);
  // a multi-region monitor skipped because a metered plan could not be read counts on its deferral streak
  const others = await withinCredits(
    due.filter((m) => m.type !== "browser"), entitlements,
    (skipped) => Promise.all(skipped.map((m) => step("plan deferral", () => notePlanDeferral(repo, m)))),
    (m, credits, chargedAt, operationKey) => regionReservations.set(m.id, { credits, chargedAt, settlementKey: operationKey ?? crypto.randomUUID() }),
    deactivated,
  );
  if (others.length + browser.length < due.length) console.warn(`credits exhausted: skipped ${due.length - others.length - browser.length} of ${due.length} checks`);
  // Browser checks run one per workspace at a time (browser-check.ts). Started all at once, a workspace's second and
  // third due browser monitors would wait at that gate and be deferred every cycle; instead each workspace's browser
  // monitors form one task that checks them one after another, within BROWSER_TASK_BUDGET_MS. Every other check is its
  // own task.
  // a rejected error can hold private targets or tokens: only the monitor id is logged
  const tasks: (() => Promise<void>)[] = others.map((m) => () => checkOne(repo, m, entitlements, true, async (measured) => {
    const reservation = regionReservations.get(m.id);
    if (!reservation || reservation.credits === 0) return;
    if (entitlements.settleRegionUsage && entitlements.failClosed) {
      await entitlements.settleRegionUsage(m.organizationId, reservation.settlementKey, measured.results.map((r) => ({
        region: r.region, ok: r.ok, statusCode: r.statusCode, latencyMs: r.latencyMs,
      })), reservation.chargedAt);
      return;
    }
    const refund = unusedRegionCredits(reservation.credits, measured);
    if (refund > 0) await refundRegionCredits(m.organizationId, refund, entitlements, reservation.chargedAt, reservation.settlementKey);
  }, opts.authSecret).then(() => {}, () => console.error(`check failed for ${m.id}`)));
  const byWorkspace = new Map<string, Monitor[]>();
  for (const m of browser) (byWorkspace.get(m.organizationId) ?? byWorkspace.set(m.organizationId, []).get(m.organizationId)!).push(m);
  for (const [workspace, list] of byWorkspace) tasks.push(() => browserTask(repo, workspace, list, entitlements, opts));
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      // one failing check must not take the rest down with it; a rejected error can hold private targets or tokens
      try { await task(); } catch { console.error("check task failed; private diagnostic suppressed"); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, worker));
}

/**
 * One workspace's due browser monitors, one after another. A check starts only while its worst case still fits in the
 * task's budget; the rest are deferred (retried within a minute or two, like a busy server), so a task never comes near
 * the stall watchdog and never holds its queue slot for long. If another task of this process is already running this
 * workspace's browser checks, this one defers its monitors instead of taking a second slot.
 */
async function browserTask(repo: Repo, workspace: string, list: Monitor[], entitlements: Entitlements, opts: CheckManyOptions) {
  const now = opts.now ?? Date.now;
  const budget = opts.browserBudgetMs ?? BROWSER_TASK_BUDGET_MS;
  if (browserTasksRunning.has(workspace)) {
    for (const m of list) await step("browser deferral", () => deferBrowserCheck(repo, m, BROWSER_BUSY));
    return;
  }
  browserTasksRunning.add(workspace);
  const started = now();
  try {
    // a due availability probe runs first, on this task's clock, so no check has to fit one into its own worst case
    if (browserProbeDue()) await browserAvailable().catch(() => false);
    for (const m of list) {
      if (now() - started + browserCheckCeilingMs(m) > budget) {
        await step("browser deferral", () => deferBrowserCheck(repo, m, BROWSER_BUSY));
        continue;
      }
      // credits are taken before the journey is launched; without them it does not run (nothing recorded, like any other
      // monitor out of credits: the lease keeps its next due time)
      const spentAt = new Date();
      const credit = await reserveCreditsFor(workspace, m, entitlements, spentAt);
      if (!credit.ok) {
        // A metered ledger or catalog that cannot answer: not run and never recorded as a result, but counted on the
        // monitor's deferral streak, so a long metering outage marks it unchecked (and tells its managers) instead of
        // leaving it silently "healthy". Out of credits stays as before: nothing recorded, the lease keeps its due time.
        if (credit.reason === "unavailable") await step("browser deferral", () => noteMeteringDeferral(repo, m, BROWSER_METERING_UNAVAILABLE));
        continue;
      }
      const charged = credit.charged;
      // browser seconds are reserved at the same instant, for the journey's whole configured timeout
      const seconds = await reserveBrowserSeconds(workspace, m, entitlements, spentAt);
      if (!seconds.ok) {
        if (charged > 0) await refundCredits(workspace, charged, entitlements, spentAt);
        // out of browser time, or the meter could not answer: not run and never recorded as a result; it counts on the
        // monitor's deferral streak (and so marks it unchecked after BROWSER_UNCHECKED_AFTER intervals), keeping its
        // next due time
        await step("browser deferral", () => noteMeteringDeferral(repo, m, seconds.reason === "exhausted" ? BROWSER_QUOTA_EXHAUSTED : BROWSER_METERING_UNAVAILABLE));
        continue;
      }
      const runStarted = now();
      let result: CheckResultKind = "done";
      let threw = false;
      try { result = await checkOne(repo, m, entitlements, true); } catch { threw = true; console.error(`check failed for ${m.id}`); }
      // a check that did not happen (deferred for capacity, or the runtime could not run it) gets its credits back
      if ((result === "deferred" || result === "error") && charged > 0) await refundCredits(workspace, charged, entitlements, spentAt);
      // and the browser seconds it did not use: all of them when it did not happen or failed unexpectedly (as on the
      // manual route); credits of a check that threw stay charged, as before, since it may have run
      await refundBrowserSeconds(workspace, unusedBrowserSeconds(seconds.seconds, now() - runStarted, threw ? "error" : result), entitlements, spentAt);
    }
  } finally {
    browserTasksRunning.delete(workspace);
  }
}

/**
 * Take a browser check's credits before it runs. null: the workspace has none left (a partial grant is given back), so
 * the journey must not run. Otherwise the credits actually taken (0 when the ledger failed: monitoring goes on, as for
 * every other check, and nothing is given back later). `spentAt` is the one instant the charge and any later refund are
 * booked at (the caller keeps it for its refund).
 */
export async function reserveCredits(workspace: string, m: Monitor, entitlements: Entitlements, spentAt: Date = new Date()): Promise<number | null> {
  const r = await reserveCreditsFor(workspace, m, entitlements, spentAt);
  return r.ok ? r.charged : null;
}

export type CreditReservation = { ok: true; charged: number } | { ok: false; reason: "exhausted" | "unavailable" };
/** `reserveCredits`, telling a used-up allowance from a ledger that could not answer (or answered nonsense). */
export async function reserveCreditsFor(workspace: string, m: Monitor, entitlements: Entitlements, spentAt: Date = new Date()): Promise<CreditReservation> {
  const cost = creditCost(m);
  if (cost === 0) return { ok: true, charged: 0 };
  let granted: number;
  // a failing ledger: unmetered deployments run the check uncharged; a metered one does not run it (failClosed)
  try { granted = await entitlements.spendCredits(workspace, cost, spentAt); } catch {
    console.error("credits unavailable");
    return entitlements.failClosed ? { ok: false, reason: "unavailable" } : { ok: true, charged: 0 };
  }
  if (!Number.isSafeInteger(granted) || granted < 0 || granted > cost) { console.error("credit allowance invalid"); return { ok: false, reason: "unavailable" }; }
  if (granted < cost) {
    if (granted > 0) await refundCredits(workspace, granted, entitlements, spentAt);
    console.warn("credits exhausted: skipped 1 browser check");
    return { ok: false, reason: "exhausted" };
  }
  return { ok: true, charged: granted };
}

/**
 * All or nothing: take `cost` credits at `spentAt`, or give back whatever part was granted and answer false (a manual
 * check that cannot be paid in full does not run, and does not keep part of the allowance either).
 */
export async function spendAllOrNothing(workspace: string, cost: number, entitlements: Entitlements, spentAt: Date): Promise<boolean> {
  const granted = await entitlements.spendCredits(workspace, cost, spentAt);
  if (granted >= cost) return true;
  if (granted > 0) await refundCredits(workspace, granted, entitlements, spentAt);
  return false;
}

/** The default journey timeout (browser-steps.ts) when a stored configuration has none. */
const DEFAULT_JOURNEY_TIMEOUT_MS = 30_000;
export const BROWSER_QUOTA_EXHAUSTED = "Browser check time allowance used up for this period; check not run";
export const BROWSER_METERING_UNAVAILABLE = "Usage metering unavailable; check not run";

/** Browser seconds a check reserves: its configured total journey timeout, rounded up to whole seconds. */
export function browserSecondsFor(m: Pick<Monitor, "browser">): number {
  const ms = (m.browser as { timeoutMs?: number } | null)?.timeoutMs;
  return Math.ceil((typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_JOURNEY_TIMEOUT_MS) / 1000);
}

/**
 * Seconds to give back after a reserved run: everything when the check did not happen (deferred, runtime error),
 * otherwise what the run did not use (reserved minus its wall time rounded up), never negative and never more than
 * was reserved.
 */
export function unusedBrowserSeconds(reserved: number, wallMs: number, result: CheckResultKind): number {
  if (!Number.isSafeInteger(reserved) || reserved <= 0) return 0;
  if (result === "deferred" || result === "error") return reserved;
  const used = Number.isFinite(wallMs) && wallMs > 0 ? Math.ceil(wallMs / 1000) : 0;
  return Math.max(0, Math.min(reserved, reserved - used));
}

export type BrowserSecondsReservation = { ok: true; seconds: number } | { ok: false; reason: "exhausted" | "unavailable" };

/**
 * Reserve a browser check's seconds at `spentAt` (the instant its credits were taken), all or nothing: a partial grant
 * is given back. Self-hosted (no `spendMeter`): nothing is counted (0 reserved). A ledger failure: a metered deployment
 * (failClosed) does not run the check; otherwise it runs uncounted. A malformed grant never authorizes a run.
 */
export async function reserveBrowserSeconds(workspace: string, m: Pick<Monitor, "browser">, entitlements: Entitlements, spentAt: Date): Promise<BrowserSecondsReservation> {
  if (!entitlements.spendMeter) return { ok: true, seconds: 0 };
  const wanted = browserSecondsFor(m);
  let granted: number;
  try { granted = await entitlements.spendMeter(workspace, "browserSeconds", wanted, spentAt); } catch {
    console.error("browser seconds unavailable");
    return entitlements.failClosed ? { ok: false, reason: "unavailable" } : { ok: true, seconds: 0 };
  }
  if (!Number.isSafeInteger(granted) || granted < 0 || granted > wanted) { console.error("browser seconds allowance invalid"); return { ok: false, reason: "unavailable" }; }
  if (granted < wanted) {
    if (granted > 0) await refundBrowserSeconds(workspace, granted, entitlements, spentAt);
    console.warn("browser seconds exhausted: skipped 1 browser check");
    return { ok: false, reason: "exhausted" };
  }
  return { ok: true, seconds: granted };
}

/** Give back browser seconds reserved at `spentAt` to that period's allowance. */
export async function refundBrowserSeconds(workspace: string, seconds: number, entitlements: Entitlements, spentAt: Date) {
  if (!entitlements.refundMeter || !Number.isSafeInteger(seconds) || seconds <= 0) return;
  await entitlements.refundMeter(workspace, "browserSeconds", seconds, spentAt).catch(() => console.error("browser seconds refund failed"));
}

/**
 * A browser check refused by metering (its period's browser time is used up, or the metered ledger could not answer):
 * counted on the deferral streak like a capacity deferral (so a long refusal marks the monitor unchecked and its
 * managers are told), but not retried within a minute: it keeps the due time its lease gave it.
 */
async function noteMeteringDeferral(repo: Repo, m: Monitor, reason: string, now = Date.now()) {
  if (!repo.noteBrowserDeferral) return;
  const { deferredSince } = await repo.noteBrowserDeferral(m.id, m.intervalSec, reason);
  if (deferredTooLong(deferredSince, m.intervalSec, now) && repo.markUnchecked) await repo.markUnchecked(m.id);
}

/**
 * A multi-region check that did not run because a metered deployment could not read the workspace's plan: it starts or
 * continues the monitor's deferral streak (no run row: the check never happened), and once the streak has lasted
 * BROWSER_UNCHECKED_AFTER intervals the monitor is marked unchecked, like a browser check deferred for metering. A
 * single blip marks nothing; the next recorded run ends the streak (`checkOne`).
 */
export async function notePlanDeferral(repo: Repo, m: Monitor, now = Date.now()) {
  if (!repo.noteCheckDeferral) return;
  const { deferredSince } = await repo.noteCheckDeferral(m.id);
  if (deferredTooLong(deferredSince, m.intervalSec, now) && repo.markUnchecked) await repo.markUnchecked(m.id);
}

/** Give back credits taken at `spentAt` (default now) to that period's allowance. */
export async function refundCredits(workspace: string, credits: number, entitlements: Entitlements, spentAt?: Date) {
  if (!entitlements.refundCredits) return;
  await entitlements.refundCredits(workspace, credits, spentAt).catch(() => console.error("credit refund failed"));
}

/** The region-check result settlement may be retried by a caller; its debit reversal must not be applied twice. */
export async function refundRegionCredits(workspace: string, credits: number, entitlements: Entitlements, spentAt: Date, settlementKey: string) {
  if (credits <= 0 || !Number.isSafeInteger(credits) || !entitlements.refundCreditsOnce) {
    if (credits > 0) await refundCredits(workspace, credits, entitlements, spentAt);
    return;
  }
  await entitlements.refundCreditsOnce(workspace, credits, spentAt, settlementKey).catch(() => console.error("credit refund failed"));
}

export type CheckResultKind = "done" | "deferred" | "error" | "skipped";

/**
 * A capacity deferral: no run row per retry (only one 'deferred' run per interval, from the repository), a retry within
 * DEFERRED_RETRY_MS..2x, and the monitor marked unchecked once the streak has lasted BROWSER_UNCHECKED_AFTER intervals,
 * judged from the streak's start on the monitor, not from retained rows.
 */
export async function deferBrowserCheck(repo: Repo, m: Monitor, reason: string, now = Date.now()) {
  await repo.setMonitorState(m.id, { nextCheckAt: new Date(now + DEFERRED_RETRY_MS + Math.floor(Math.random() * DEFERRED_RETRY_MS)) });
  if (!repo.noteBrowserDeferral) return;
  const { deferredSince } = await repo.noteBrowserDeferral(m.id, m.intervalSec, reason);
  if (deferredTooLong(deferredSince, m.intervalSec, now) && repo.markUnchecked) await repo.markUnchecked(m.id);
}

/** Has a deferral streak lasted BROWSER_UNCHECKED_AFTER of the monitor's intervals? */
export const deferredTooLong = (since: Date, intervalSec: number, now = Date.now()) => now - since.getTime() >= BROWSER_UNCHECKED_AFTER * intervalSec * 1000;

/** Credits for planned regions that did not produce a probe result. The scheduler's local
 * fallback/confirmation is a real check and counts once, without exceeding the reservation. */
export function unusedRegionCredits(reserved: number, measured: Pick<Measured, "results">): number {
  if (!Number.isSafeInteger(reserved) || reserved <= 0) return 0;
  return Math.max(0, reserved - Math.min(reserved, measured.results.length));
}

type AlertSink = (send: () => Promise<void>) => Promise<void> | void;

export async function checkOne(
  repo: Repo, m: Monitor, entitlements: Entitlements = unmetered, scheduled = false,
  onMeasured?: (measured: Measured) => Promise<void>,
  authSecret?: string,
): Promise<CheckResultKind> {
  // a due heartbeat monitor means no ping arrived in time
  const measured: Measured =
    m.type === "heartbeat"
      ? { out: { ok: false, error: "Heartbeat missed" } as CheckOutcome, results: [{ region: "auto", ok: false, error: "Heartbeat missed" }], note: undefined as string | undefined }
      : await measure(m, repo, authSecret);
  const out = measured.out;
  // Settle the reserved region credits at their original charge timestamp after
  // the probes have returned. A thrown measurement remains charged conservatively:
  // network attempts may have run and their outcome is unknown.
  if (onMeasured) await onMeasured(measured);
  const alerts: Array<() => Promise<void>> = [];
  const enqueueAlert: AlertSink = (send) => { alerts.push(send); };
  const persistOutcome = async (): Promise<CheckResultKind> => {
    // A browser check that did not happen (capacity full, runner unreachable or refusing, Chromium not starting, no report)
    // says nothing about the target, but it must not leave the monitor silently blind: it is recorded as a visible run,
    // and after BROWSER_UNCHECKED_AFTER in a row the monitor is marked unchecked and its owners and admins are told, once
    // per streak. The monitor's status stays what it was; the API and dashboard show it as unchecked.
    if (m.type === "browser" && out.inconclusive && out.browser && repo.recordBrowserRun) {
      const run = out.browser;
      if (run.kind === "deferred") {
        // capacity: retried soon, counted on the monitor's deferral streak, no run row per retry
        await step("browser deferral", () => deferBrowserCheck(repo, m, out.error ?? BROWSER_BUSY));
        return "deferred";
      }
      // the runtime failed: one visible error run per scheduled check; 3 in a row mark the monitor unchecked
      await step("browser run", () => repo.recordBrowserRun!({ monitorId: m.id, ok: false, kind: "error", usedSecrets: run.usedSecrets ?? false, failedStep: null, error: out.error ?? null, durationMs: 0, steps: [], blockedRequests: 0, peakRssMb: null, cpuMs: null }));
      if (repo.clearBrowserDeferral) await step("deferral clear", () => repo.clearBrowserDeferral!(m.id));
      const recent = repo.recentBrowserRunKinds ? await repo.recentBrowserRunKinds(m.id, 50).catch(() => []) : [];
      if (shouldMarkUnchecked(recent, m.intervalSec) && repo.markUnchecked) await step("unchecked mark", () => repo.markUnchecked!(m.id));
      return "error";
    }
    const { results, note: regionNote } = measured;
    // the prober itself had no connectivity: the check says nothing about the monitor, so nothing is recorded or counted
    if (out.inconclusive) {
      console.warn(`check for ${m.id} discarded: probe unavailable`);
      return "skipped";
    }
    // a region that failed without the monitor going down leaves a trace, so a skipped change can be explained
    if (regionNote && out.ok) console.info(`monitor ${m.id}: no change, some regions unavailable`);
    if (!(await repo.recordObservation(m, out, { generation: scheduled ? m.runGeneration : undefined }))) return "skipped";
    if (out.domainExpiry) {
      if (!(await repo.acceptDomainExpiry(m, out.domainExpiry))) return "skipped";
      m = { ...m, domainExpiry: out.domainExpiry };
    }
    const inMaintenance = await repo.underMaintenance(m);
    // one region is one row; several are rows per region that count as a single run in the rollup
    if (results.length === 1) await repo.recordCheck({ monitorId: m.id, region: results[0].region, ok: out.ok, statusCode: out.statusCode, latencyMs: out.latencyMs, dnsMs: out.dnsMs, connectMs: out.connectMs, tlsMs: out.tlsMs, ttfbMs: out.ttfbMs, error: out.error });
    else await repo.recordRegionResults(m.id, results, { ok: out.ok, latencyMs: out.latencyMs });
    // a recorded run ends a deferral streak (plan unavailable) and an unchecked mark; browser runs clear theirs below
    if (!out.browser && (m.deferredSince || m.uncheckedSince)) {
      if (repo.clearUnchecked) await step("unchecked clear", () => repo.clearUnchecked!(m.id));
      if (repo.clearBrowserDeferral) await step("deferral clear", () => repo.clearBrowserDeferral!(m.id));
    }
    // a browser check also keeps its run: step timings, the failing step, what it measured and (if asked) a screenshot
    const run = out.browser;
    if (run && repo.recordBrowserRun) {
      await step("browser run", () => repo.recordBrowserRun!({
        monitorId: m.id, ok: run.ok, kind: "run", usedSecrets: run.usedSecrets ?? false, secretsVersion: m.browserSecretsVersion ?? 0, failedStep: run.failedStep, error: run.error, durationMs: run.durationMs, steps: run.steps,
        blockedRequests: run.blockedRequests, peakRssMb: run.peakRssMb ?? null, cpuMs: run.cpuMs ?? null, screenshot: run.screenshotPng ?? null,
      }));
      // the journey ran: the monitor is checked again (conditional in the database, whatever this snapshot of it says)
      if (repo.clearUnchecked) await step("unchecked clear", () => repo.clearUnchecked!(m.id));
      if (repo.clearBrowserDeferral) await step("deferral clear", () => repo.clearBrowserDeferral!(m.id));
    }
    // Concurrent manual/scheduled checks must advance the latest streak atomically. A failure that
    // completed while this check was in flight cannot be overwritten by its old success count.
    const recovery = await repo.recordRecoveryProgress(m, out.ok);
    if (!recovery) return "skipped";
    // Regular monitors keep the due time the lease gave them (a fixed cadence, whatever the check duration). A heartbeat is
    // due one interval plus grace after this moment.
    const next = m.type === "heartbeat" ? { nextCheckAt: nextAfter(m) } : {};
    // during maintenance keep recording results but leave status, failure count and incidents alone
    if (inMaintenance && !out.ok) {
      console.info(`monitor ${m.id}: ${SUPPRESSED_MAINTENANCE}`);
      await repo.setMonitorState(m.id, { lastCheckedAt: new Date(), ...next });
      return "skipped";
    }
    const failures = out.ok ? 0 : m.consecutiveFailures + 1;
    // expiry checks (domain, certificate) watch a date: their latency says nothing about the service
    const slow = !expiryCheck(m) && out.ok && !!out.latencyMs && out.latencyMs > m.slowThresholdMs;
    // a failed check neither extends nor ends a slow streak
    const slowCount = !out.ok ? m.consecutiveSlow : slow ? m.consecutiveSlow + 1 : 0;
    const status = out.ok ? (m.status === "down" && !recovery.ready ? "down" : slow ? "degraded" : "up") : failures >= m.failureThreshold ? "down" : expiryCheck(m) ? "degraded" : m.status;
    const goingDown = status === "down" && m.status !== "down";
    const recovering = out.ok && m.status === "down" && recovery.ready;
    // a slow streak inside a maintenance window or under a down dependency opens nothing, however long it gets
    const wantsSlowIncident = status !== "down" && slow && m.slowAlertAfter > 0 && slowCount === m.slowAlertAfter;
    const parentDown = (goingDown || wantsSlowIncident || (!out.ok && status === "down")) && (await dependencyDown(repo, m));
    if (wantsSlowIncident && inMaintenance) console.info(`monitor ${m.id}: ${SUPPRESSED_MAINTENANCE} (latency incident)`);
    if ((goingDown || wantsSlowIncident) && parentDown) console.info(`monitor ${m.id}: ${SUPPRESSED_DEPENDENCY}`);
    const slowTrips = wantsSlowIncident && !inMaintenance && !parentDown;
    const slowClears = out.ok && !slow && m.consecutiveSlow > 0;
    // An outage ends any latency incident, so the count starts over.
    const finalSlow = status === "down" ? 0 : slowCount;
    // A change that has to open or resolve an incident is committed only after that worked: if the incident step fails,
    // the stored state still reads as before and the next check takes the same transition again, instead of the outage
    // being recorded in the status but never alerted.
    const opensOutage = goingDown && !parentDown;
    // still failing and down since a dependency's outage muted it, and the dependency is back: nobody was told yet
    // (not when a person already resolved an incident during this outage)
    const hasDeps = !!m.dependsOnMonitorId || (m.parentMonitorIds?.length ?? 0) > 0;
    const lateOpen = !out.ok && !goingDown && status === "down" && m.status === "down" && hasDeps && !parentDown && !(await repo.hasOpenIncident(m.id, false)) && !(await repo.outageHandledByPerson(m.id));
    const pending = opensOutage || recovering || slowTrips || slowClears;
    await repo.setMonitorState(m.id, {
      consecutiveFailures: failures,
      ...(pending ? {} : { status, consecutiveSlow: finalSlow }),
      ...(m.type === "heartbeat" ? {} : { lastCheckedAt: new Date() }),
      ...next,
    });

    if (opensOutage || lateOpen) await openIncident(repo, m, out.error ?? "Check failed", evaluation(m, regionNote, lateOpen), entitlements, enqueueAlert);
    if (recovering && !(await completeRecovery(repo, m, slow ? "degraded" : "up", finalSlow, entitlements, enqueueAlert))) return "skipped";
    if (slowTrips) await openSlowIncident(repo, m, out.latencyMs!, entitlements, enqueueAlert);
    if (slowClears) await resolveIncident(repo, m, true, entitlements, enqueueAlert);
    if (pending && !recovering) await repo.setMonitorState(m.id, { status, consecutiveSlow: finalSlow });
    return "done";
  };
  const persisted = repo.withUnsuspendedWorkspace
    ? await repo.withUnsuspendedWorkspace(m.organizationId, persistOutcome)
    : { suspended: false as const, value: await persistOutcome() };
  if (persisted.suspended) return "skipped";
  for (const send of alerts) await send();
  return persisted.value;
}

async function openSlowIncident(
  repo: Repo, m: Monitor, latencyMs: number, entitlements: Entitlements,
  enqueueAlert: AlertSink = (send) => send(),
) {
  if (await repo.hasOpenIncident(m.id, true)) return;
  const reason = `${m.slowAlertAfter} consecutive checks slower than ${m.slowThresholdMs} ms (latest ${latencyMs} ms).`;
  const inc = await repo.openAutoIncident(
    { organizationId: m.organizationId, monitorId: m.id, title: `${m.name} is responding slowly`, auto: true, severity: "minor", evaluationNote: `${m.slowAlertAfter} consecutive slow checks` },
    { status: "investigating", body: reason },
  );
  if (!inc) return; // a concurrent check opened it
  // the follow-up clocks are set before the alert goes out, so a slow channel cannot delay them
  await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId ?? null));
  await enqueueAlert(() => dispatchAlert(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason, slow: true }, m.channelIds, entitlements));
}

const SUPPRESSED_MAINTENANCE = "suppressed: maintenance";
const SUPPRESSED_DEPENDENCY = "suppressed: the monitor it depends on is down";

/** Are the monitor's upstream DAG dependencies failing right now (`any` or `all` quorum, up to 10 hops)? */
async function dependencyDown(repo: Repo, m: Monitor): Promise<boolean> {
  const hasAnyRef = !!m.dependsOnMonitorId || (m.parentMonitorIds?.length ?? 0) > 0;
  if (!hasAnyRef) return false;
  if (!repo.monitorDependencySubgraph) {
    if (!m.dependsOnMonitorId) return false;
    const [parent] = await repo.monitorsByIds([m.dependsOnMonitorId]);
    // Registration and certificate dates (including expired or unknown dates) do not prove the service is unavailable.
    return !!parent && !expiryCheck(parent) && parent.status === "down";
  }
  const graph = await repo.monitorDependencySubgraph(m.organizationId, m.id, 10);
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const parentsByChild = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = parentsByChild.get(edge.childMonitorId) ?? [];
    list.push(edge.parentMonitorId);
    parentsByChild.set(edge.childMonitorId, list);
  }
  // Fallback if only legacy dependsOnMonitorId is populated without an edge row
  if ((parentsByChild.get(m.id)?.length ?? 0) === 0 && m.dependsOnMonitorId) {
    parentsByChild.set(m.id, [m.dependsOnMonitorId]);
    if (!nodeById.has(m.dependsOnMonitorId)) {
      const [legacyParent] = await repo.monitorsByIds([m.dependsOnMonitorId]);
      if (legacyParent) {
        nodeById.set(legacyParent.id, {
          id: legacyParent.id,
          status: legacyParent.status,
          type: legacyParent.type,
          paused: legacyParent.paused,
          dependencyMode: legacyParent.dependencyMode === "all" ? "all" : "any",
        });
      }
    }
  }
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const isSuppressed = (nodeId: string, depth: number): boolean => {
    if (memo.has(nodeId)) return memo.get(nodeId)!;
    if (visiting.has(nodeId) || depth > 10) return false;
    const parentIds = parentsByChild.get(nodeId) ?? [];
    if (!parentIds.length) {
      memo.set(nodeId, false);
      return false;
    }
    visiting.add(nodeId);
    const mode = nodeById.get(nodeId)?.dependencyMode ?? (nodeId === m.id && m.dependencyMode === "all" ? "all" : "any");
    const parentFailing = (pid: string): boolean => {
      const pNode = nodeById.get(pid);
      if (pNode && pNode.type !== "domain" && pNode.type !== "certificate" && pNode.status === "down") {
        return true;
      }
      return isSuppressed(pid, depth + 1);
    };
    const result = mode === "all" ? parentIds.every(parentFailing) : parentIds.some(parentFailing);
    visiting.delete(nodeId);
    memo.set(nodeId, result);
    return result;
  };
  return isSuppressed(m.id, 0);
}

/** Evaluates opt-in dual-window (1h+5m fast, 6h+30m slow) SLO burn-rate alerts with hysteresis auto-resolve. */
export async function evaluateSloBurnAlerts(repo: Repo, entitlements: Entitlements = unmetered) {
  if (!repo.monitorsEnabledForSloBurnAlerts || !repo.sloBurnMetricsForMonitor || !repo.openBurnIncidentsForMonitor) return;
  const monitors = await repo.monitorsEnabledForSloBurnAlerts();
  for (const m of monitors) {
    if (m.paused || m.sloTargetPct == null || !m.sloBurnAlertsEnabled) continue;
    try {
      const windowDays = m.sloWindowDays ?? 30;
      const windowHours = windowDays * 24;
      const fastThreshold = m.sloFastBurnThreshold ?? (0.02 * windowHours);
      const slowThreshold = m.sloSlowBurnThreshold ?? ((0.05 * windowHours) / 6);
      const metrics = await repo.sloBurnMetricsForMonitor(m.id, m.sloTargetPct, windowDays);
      const openBurns = await repo.openBurnIncidentsForMonitor(m.id);
      const openFast = openBurns.find((i) => i.kind === "slo_burn_fast");
      const openSlow = openBurns.find((i) => i.kind === "slo_burn_slow");

      const fastTriggered =
        m.intervalSec <= 300 &&
        metrics.n5m >= 2 &&
        metrics.fail5m >= 2 &&
        metrics.n1h >= 5 &&
        (metrics.burnRate1h ?? 0) >= fastThreshold &&
        (metrics.burnRate5m ?? 0) >= fastThreshold;

      const slowTriggered =
        m.intervalSec <= 900 &&
        metrics.n30m >= 3 &&
        metrics.fail30m >= 3 &&
        metrics.n6h >= 10 &&
        (metrics.burnRate6h ?? 0) >= slowThreshold &&
        (metrics.burnRate30m ?? 0) >= slowThreshold;

      const [inMaintenance, hasOutage] = await Promise.all([
        repo.underMaintenance(m),
        repo.hasOpenIncident(m.id, false),
      ]);

      const runUnsuspended = async <T>(work: () => Promise<T>): Promise<T | null> => {
        if (!repo.withUnsuspendedWorkspace) return work();
        const res = await repo.withUnsuspendedWorkspace(m.organizationId, work);
        return res.suspended ? null : res.value;
      };

      if (!inMaintenance && !hasOutage) {
        if (fastTriggered && !openFast) {
          const reason = `1h burn rate ${metrics.burnRate1h}x and 5m burn rate ${metrics.burnRate5m}x exceeded fast threshold ${fastThreshold.toFixed(2)}x (${windowDays}d SLO ${m.sloTargetPct}%).`;
          const inc = await runUnsuspended(() => repo.openAutoIncident(
            {
              organizationId: m.organizationId,
              monitorId: m.id,
              projectId: m.projectId ?? null,
              title: `${m.name}: fast SLO burn rate (${metrics.burnRate1h}x)`,
              severity: "major",
              kind: "slo_burn_fast",
              auto: true,
              evaluationNote: `SLO fast burn ${metrics.burnRate1h}x (5m: ${metrics.burnRate5m}x)`,
            },
            { status: "investigating", body: reason },
          ));
          if (inc) {
            await step("slo fast burn followups", () => repo.scheduleFollowUps(inc, m.projectId ?? null));
            await dispatchAlert(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason }, m.channelIds, entitlements);
          }
        } else if (!fastTriggered && !openFast && slowTriggered && !openSlow) {
          const reason = `6h burn rate ${metrics.burnRate6h}x and 30m burn rate ${metrics.burnRate30m}x exceeded slow threshold ${slowThreshold.toFixed(2)}x (${windowDays}d SLO ${m.sloTargetPct}%).`;
          const inc = await runUnsuspended(() => repo.openAutoIncident(
            {
              organizationId: m.organizationId,
              monitorId: m.id,
              projectId: m.projectId ?? null,
              title: `${m.name}: slow SLO burn rate (${metrics.burnRate6h}x)`,
              severity: "minor",
              kind: "slo_burn_slow",
              auto: true,
              evaluationNote: `SLO slow burn ${metrics.burnRate6h}x (30m: ${metrics.burnRate30m}x)`,
            },
            { status: "investigating", body: reason },
          ));
          if (inc) {
            await step("slo slow burn followups", () => repo.scheduleFollowUps(inc, m.projectId ?? null));
            await dispatchAlert(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason }, m.channelIds, entitlements);
          }
        }
      }

      // Hysteresis auto-resolve when burn falls back below threshold / 0.5*short threshold
      const resolveBurn = async (openInc: typeof openBurns[number], msg: string) => {
        const res = await runUnsuspended(async () => {
          if (repo.resolveIncidentWithUpdate) return repo.resolveIncidentWithUpdate(openInc.id, msg);
          const resolved = await repo.resolveIncident(openInc.id, msg);
          return { resolved, resolvedAt: undefined as Date | undefined, updateId: undefined as string | undefined };
        });
        if (res?.resolved && !(await alertHistory(repo, openInc)).muted) {
          await dispatchAlert(
            repo,
            m.organizationId,
            { kind: "incident.resolved", incident: { ...openInc, resolvedAt: res.resolvedAt ?? new Date(), alertUpdateId: res.updateId }, monitor: m },
            m.channelIds,
            entitlements,
          );
        }
      };
      if (openFast && metrics.n1h > 0 && (((metrics.burnRate5m ?? 0) < 0.5 * fastThreshold) || (metrics.burnRate1h ?? 0) < fastThreshold)) {
        await resolveBurn(openFast, `Fast SLO error-budget burn subsided (1h: ${metrics.burnRate1h ?? 0}x, 5m: ${metrics.burnRate5m ?? 0}x).`);
      }
      if (openSlow && metrics.n6h > 0 && (((metrics.burnRate30m ?? 0) < 0.5 * slowThreshold) || (metrics.burnRate6h ?? 0) < slowThreshold)) {
        await resolveBurn(openSlow, `Slow SLO error-budget burn subsided (6h: ${metrics.burnRate6h ?? 0}x, 30m: ${metrics.burnRate30m ?? 0}x).`);
      }
    } catch {
      console.error(`slo burn evaluation failed for ${m.id}`);
    }
  }
}

/** The short "why did this open" line stored on an incident. */
function evaluation(m: Monitor, regionNote: string | undefined, lateOpen: boolean) {
  const base = lateOpen ? "still failing after the monitor it depends on recovered" : `${consecutive(m)} consecutive failed checks`;
  return regionNote ? `${base}; ${regionNote}` : base;
}

/** An outage that resolved this recently is reopened by a new failure instead of becoming a second incident. */
export const REOPEN_WINDOW_MS = 10 * 60_000;

async function openIncident(
  repo: Repo, m: Monitor, reason: string, evaluationNote: string, entitlements: Entitlements,
  enqueueAlert: AlertSink = (send) => send(),
) {
  // an outage is not blocked by a latency incident: that one is superseded (resolved without a recovery alert)
  for (const slow of await repo.openIncidents(m.id, true)) await repo.resolveIncident(slow.id, "Superseded: the monitor is down.");
  if (await repo.hasOpenIncident(m.id, false)) return;
  // failing again right after a recovery is the same outage: reopen it (an incident a person resolved stays resolved)
  const reopened = await repo.reopenIncident(m.id, new Date(Date.now() - REOPEN_WINDOW_MS), `Failing again. ${reason}`, `reopened: failed again within ${REOPEN_WINDOW_MS / 60_000} minutes of resolving; ${evaluationNote}`);
  if (reopened) {
    // it starts over as unacknowledged: its reminders and escalation are scheduled again and people are told it is back,
    // unless the first alert was muted as flapping
    const history = await alertHistory(repo, reopened);
    // the follow-up clocks restart either way: a muted incident that lasts is still escalated
    await step("reminder schedule", () => repo.scheduleFollowUps({ ...reopened, startedAt: new Date() }, m.projectId ?? null));
    if (history.muted && !history.openedAt) return;
    // A monitor that keeps flipping gets at most one alert per window for the same incident, but only while no recovery
    // went out in between: people who were told it recovered must be told it is down again. When the recovery was muted
    // (or never sent) they were not told it recovered, so the "again" alert is skipped and the next recovery is muted too.
    const recoveryWentOut = history.resolvedAt > history.openedAt;
    if (!recoveryWentOut && history.openedAt && Date.now() - history.openedAt < FLAP_WINDOW_MS) {
      if (!history.muted) await markMuted(repo, m, reopened.id, "Another alert for this incident went out in the last 15 minutes");
      return;
    }
    await enqueueAlert(() => dispatchAlert(repo, m.organizationId, { kind: "incident.opened", incident: reopened, monitor: m, reason, reopened: true }, m.channelIds, entitlements));
    return;
  }
  // a monitor that flaps (down, up, down…) gets one down alert per window, not one per flip
  const recent = await repo.hadIncidentSince(m.id, new Date(Date.now() - FLAP_WINDOW_MS));
  const inc = await repo.openAutoIncident(
    { organizationId: m.organizationId, monitorId: m.id, title: m.type === "domain" ? `${m.name}: ${m.domainExpiry?.state === "unknown" ? "domain expiry unknown" : m.domainExpiry?.state === "expired" ? "registration date passed" : "domain renewal needed"}` : m.type === "certificate" ? certificateIncidentTitle(m.name, reason) : `${m.name} is down`, auto: true, evaluationNote },
    { status: "investigating", body: `${consecutive(m)} consecutive failed checks. ${reason}` },
  );
  if (!inc) return; // a concurrent check opened it
  if (recent) {
    // remember the incident was muted so its recovery mail is skipped too
    await markMuted(repo, m, inc.id, "Another incident for this monitor started in the last 15 minutes");
    // it is still followed up: if it lasts, the project's reminders and escalations tell people it is down
    await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId ?? null));
    return;
  }
  await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId ?? null));
  await enqueueAlert(() => dispatchAlert(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason }, m.channelIds, entitlements));
}

const FLAP_WINDOW_MS = 15 * 60_000;

/** Records that an incident's alerts were held back as flapping; its recovery alert is skipped while this is the latest word. */
async function markMuted(repo: Repo, m: Monitor, incidentId: string, why: string) {
  await repo.logDeliveries([{
    organizationId: m.organizationId, projectId: m.projectId ?? null, channelId: null, channelName: "Muted (flapping)", channelType: "none",
    kind: "incident.muted", incidentId, monitorName: m.name, ok: true, status: "skipped", error: why, statusMessage: `suppressed: flapping, ${why[0].toLowerCase()}${why.slice(1)}`,
  }]);
}

type History = { openedAt: number; resolvedAt: number; muted: boolean };
const NO_HISTORY: History = { openedAt: 0, resolvedAt: 0, muted: false };

/**
 * When an incident last alerted (down, recovered), and whether its alerts are muted now: a mute marker newer than the
 * last alert. A later alert (the window passed) lifts the mute, so its recovery goes out. Skipped and failed rows are not
 * alerts. A history that cannot be read counts as "nothing known": alerts are sent rather than lost.
 */
async function alertHistory(repo: Repo, inc: { id: string; organizationId: string }): Promise<History> {
  try {
    const rows = await repo.incidentDeliveries(inc.organizationId, inc.id);
    const latest = (kind: string, delivered: boolean) => rows.reduce((t, r) => (r.kind === kind && (!delivered || wasDelivered(r)) ? Math.max(t, r.createdAt.getTime()) : t), 0);
    const openedAt = latest("incident.opened", true);
    return { openedAt, resolvedAt: latest("incident.resolved", true), muted: latest("incident.muted", false) > openedAt };
  } catch (e) {
    console.error("alert history unavailable, alerting anyway");
    return NO_HISTORY;
  }
}

const consecutive = (m: Monitor) => m.failureThreshold;

/** Commit the recovery decision with its incidents before sending any recovery notifications. */
export async function completeRecovery(
  repo: Repo, m: Monitor, status: "up" | "degraded", consecutiveSlow: number,
  entitlements: Entitlements = unmetered,
  enqueueAlert: AlertSink = (send) => send(),
) {
  const resolved = await repo.completeRecovery(m, status, consecutiveSlow);
  for (const inc of resolved ?? []) {
    if ((await alertHistory(repo, inc)).muted) continue;
    await enqueueAlert(() => dispatchAlert(repo, m.organizationId, { kind: "incident.resolved", incident: inc, monitor: m }, m.channelIds, entitlements));
  }
  return resolved !== null;
}

/** Resolve a monitor's open incidents: its outage ones, or with `slow` only the automatic latency ones. */
export async function resolveIncident(
  repo: Repo, m: Monitor, slow = false, entitlements: Entitlements = unmetered,
  enqueueAlert: AlertSink = (send) => send(),
) {
  for (const inc of await repo.openIncidents(m.id, slow)) {
    // false: a concurrent check resolved it first and sent the recovery alert
    const msg = slow ? "Response time is back under the threshold." : "Checks are passing again.";
    const res = repo.resolveIncidentWithUpdate
      ? await repo.resolveIncidentWithUpdate(inc.id, msg)
      : { resolved: await repo.resolveIncident(inc.id, msg) };
    if (!res.resolved) continue;
    if ((await alertHistory(repo, inc)).muted) continue;
    await enqueueAlert(() => dispatchAlert(repo, m.organizationId, { kind: "incident.resolved", incident: { ...inc, resolvedAt: res.resolvedAt ?? new Date(), alertUpdateId: res.updateId }, monitor: m, ...(slow ? { slow: true as const } : {}) }, m.channelIds, entitlements));
  }
}


/** A deferred browser check is retried after this (plus up to as much jitter), instead of a whole interval later. */
export const DEFERRED_RETRY_MS = 30_000;
/** Digests of unchecked browser monitors per workspace: at most this many per hour. */
export const UNCHECKED_DIGESTS_PER_HOUR = 1;

/**
 * Is a browser monitor unchecked because of runtime errors? Its latest runs (newest first) that did not happen form the
 * streak; BROWSER_UNCHECKED_AFTER errors in it mark the monitor. Capacity deferrals are judged separately, by how long
 * the monitor's deferral streak has lasted (deferredTooLong).
 */
export function shouldMarkUnchecked(recent: { kind: string; createdAt: Date }[], _intervalSec?: number): boolean {
  const end = recent.findIndex((r) => r.kind === "run");
  const streak = end === -1 ? recent : recent.slice(0, end);
  return streak.filter((r) => r.kind === "error").length >= BROWSER_UNCHECKED_AFTER;
}

const escapeHtml = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" } as Record<string, string>)[c]);

/**
 * One e-mail per workspace (to each owner and admin, within the workspace's e-mail allowance) listing every
 * monitor that went unchecked and why (browser runtime errors or deferred non-browser checks); at most UNCHECKED_DIGESTS_PER_HOUR per hour per workspace
 * (counted in the database, shared by every server). Monitors that go unchecked meanwhile wait for the next digest.
 * Every recipient is logged in the alert log (monitor.unchecked).
 */
export async function sendUncheckedDigests(repo: Repo, entitlements: Entitlements = unmetered) {
  if (!repo.pendingUncheckedDigests || !repo.markUncheckedNotified) return;
  for (const d of await repo.pendingUncheckedDigests()) {
    // Preserve the existing shared rate-limit key on upgrade; using a new key
    // would allow a second digest within the same hour during a rolling deploy.
    if (!(await repo.withinLimit(`browser-unchecked-digest:${d.organizationId}`, UNCHECKED_DIGESTS_PER_HOUR, 3600))) continue;
    const emails = repo.managerEmails ? await repo.managerEmails(d.organizationId) : [];
    const granted = emails.length ? await entitlements.spendEmails(d.organizationId, emails.length).catch(() => (entitlements.failClosed ? 0 : emails.length)) : 0;
    const allowed = Number.isSafeInteger(granted) ? Math.max(0, Math.min(granted, emails.length)) : 0;
    // Keep existing browser-only wording. A failed usage-plan read can also leave
    // HTTP, TCP and other region-backed monitors unchecked; never call those browser monitors.
    const browserOnly = d.monitors.every((m) => !m.type || m.type === "browser");
    const kind = browserOnly ? "browser monitors" : "monitors";
    const names = d.monitors.map((m) => `- ${m.name}: ${m.reason ?? ((!m.type || m.type === "browser") ? "browser check did not run" : "check did not run")}`).join("\n");
    const subject = d.monitors.length === 1 ? `${d.monitors[0].name}: ${browserOnly ? "browser checks" : "checks"} are not running` : `${d.monitors.length} ${kind} are not being checked`;
    const details = browserOnly ? "The browser runtime's state is on each monitor's page." : "Details are on each monitor's page.";
    const text = `These ${kind} have not been checked for a while and are shown as unchecked until a check runs again:\n\n${names}\n\n${details} You get at most one such e-mail per hour for this workspace.`;
    const html = `<p>${escapeHtml(text).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</p>`;
    // the e-mail (to managers, who see every project) lists everything; the alert log gets one row per project, naming
    // only that project's monitors, so a member scoped to one project never reads another project's monitor names
    const outcomes: { status: "sent" | "failed" | "skipped"; error: string | null; label: string }[] = [];
    for (const [i, to] of emails.entries()) {
      if (i >= allowed) { outcomes.push({ status: "skipped", error: "e-mail allowance used up", label: "skipped: e-mail allowance used up" }); continue; }
      let ok = true;
      try { await sendEmail({ to, subject, text, html }, true); } catch { ok = false; }
      outcomes.push(ok ? { status: "sent", error: null, label: "sent" } : { status: "failed", error: "email not sent", label: "failed: email not sent" });
    }
    if (!outcomes.length) outcomes.push({ status: "skipped", error: "no owner or admin address", label: "skipped: no owner or admin address" });
    const byProject = new Map<string | null, typeof d.monitors>();
    for (const m of d.monitors) (byProject.get(m.projectId) ?? byProject.set(m.projectId, []).get(m.projectId)!).push(m);
    const rows = [];
    for (const [projectId, mons] of byProject) {
      const summary = mons.map((m) => `${m.name} (${m.reason ?? "did not run"})`).join(", ").slice(0, 400);
      const projectHasNonBrowser = mons.some((m) => m.type && m.type !== "browser");
      const base = { organizationId: d.organizationId, projectId, channelId: null, channelName: "Owners and admins (email)", channelType: "email", kind: "monitor.unchecked", incidentId: null, monitorName: mons.length === 1 ? mons[0].name : `${mons.length} ${projectHasNonBrowser ? "monitors" : "browser monitors"}` };
      for (const o of outcomes) rows.push({ ...base, ok: o.status === "sent", status: o.status, error: o.error, statusMessage: `${o.label}; unchecked: ${summary}` });
    }
    await repo.logDeliveries(rows);
    await repo.markUncheckedNotified(d.monitors.map((m) => m.id));
  }
}

/** Heartbeats are due again one interval plus the grace period after the last expected ping. */
export function nextAfter(m: Pick<Monitor, "intervalSec" | "graceSec" | "type">, from = Date.now()) {
  return new Date(from + (m.intervalSec + (m.type === "heartbeat" ? m.graceSec : 0)) * 1000);
}
