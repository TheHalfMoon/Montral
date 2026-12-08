import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Monitor, Scope, TimeCoverage } from "@montral/repo";
import type { Db } from "./client";
import * as schema from "./schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Bound application clock skew by the database clock and read the latest observation fence in one round trip. */
async function observationClockAndLatest(
  tx: Tx,
  monitorId: string,
  completedAt: Date,
): Promise<{ at: Date; last: { observedAt: Date; state: string; validUntil: Date | null; revision: number } | null }> {
  const rows = await tx.execute<{
    db_at: Date | string;
    has_last: boolean;
    observed_at: Date | string | null;
    state: string | null;
    valid_until: Date | string | null;
    revision: number | null;
  }>(sql`
    select clock_timestamp() as db_at, (lo.id is not null) as has_last,
      lo.observed_at, lo.state, lo.valid_until, lo.revision
    from (select 1) as _
    left join lateral (
      select id, observed_at, state, valid_until, revision
      from monitor_observation
      where monitor_id = ${monitorId}::uuid
      order by observed_at desc, id desc
      limit 1
    ) lo on true
  `);
  const head = rows[0];
  let dbAt = new Date(head.db_at);
  let last = head.has_last && head.observed_at != null
    ? {
        observedAt: new Date(head.observed_at),
        state: head.state!,
        validUntil: head.valid_until ? new Date(head.valid_until) : null,
        revision: Number(head.revision),
      }
    : null;
  if (last && last.observedAt.getTime() > dbAt.getTime()) {
    await tx.update(schema.monitorObservation).set({
      observedAt: dbAt,
      validUntil: sql`case when ${schema.monitorObservation.validUntil} is null then null else ${schema.monitorObservation.validUntil} - (${schema.monitorObservation.observedAt} - ${dbAt.toISOString()}::timestamptz) end`,
    }).where(and(eq(schema.monitorObservation.monitorId, monitorId), gt(schema.monitorObservation.observedAt, dbAt)));
    const [repaired] = await tx.select({
      observedAt: schema.monitorObservation.observedAt,
      state: schema.monitorObservation.state,
      validUntil: schema.monitorObservation.validUntil,
      revision: schema.monitorObservation.revision,
    }).from(schema.monitorObservation)
      .where(eq(schema.monitorObservation.monitorId, monitorId))
      .orderBy(desc(schema.monitorObservation.observedAt), desc(schema.monitorObservation.id))
      .limit(1);
    last = repaired ?? null;
  }
  return {
    at: new Date(Math.max(Math.min(completedAt.getTime(), dbAt.getTime()), last?.observedAt.getTime() ?? 0)),
    last,
  };
}

/** Bound application clock skew by the database clock; repair impossible future events on the next write. */
export async function coverageTime(tx: Tx, monitorId: string, completedAt = new Date()): Promise<Date> {
  return (await observationClockAndLatest(tx, monitorId, completedAt)).at;
}

export async function recordObservation(db: Db, snapshot: Monitor, result: { ok: boolean; latencyMs?: number | null }, options: { generation?: number; heartbeatPing?: boolean } = {}): Promise<boolean> {
  return !!(await appendObservation(db, snapshot, result, options));
}

/** A ping is evidence for the current configuration and renews its deadline in the same transaction. */
export function recordHeartbeatObservation(db: Db, snapshot: Monitor, onAccepted?: (tx: Tx) => Promise<void>): Promise<Monitor | null> {
  return appendObservation(db, snapshot, { ok: true }, { heartbeatPing: true, onAccepted });
}

/** Store the configuration that actually produced the observation. Never re-interpret old data with today's config. */
async function appendObservation(
  db: Db,
  snapshot: Monitor,
  result: { ok: boolean; latencyMs?: number | null },
  options: { generation?: number; heartbeatPing?: boolean; onAccepted?: (tx: Tx) => Promise<void> } = {},
): Promise<Monitor | null> {
  // Capture completion before waiting on the lock: database congestion must not extend freshness.
  const completedAt = new Date();
  return db.transaction(async (tx) => {
    // Lock order matters: organization first, then monitor. The operator's suspension route
    // locks the organization FOR UPDATE before inserting its row, and deleting a workspace
    // also takes the organization lock before cascading into monitors. KEY SHARE conflicts
    // with FOR UPDATE but stays compatible with ordinary writes and other monitoring checks.
    // Whichever commit wins, an in-flight result cannot be persisted after a suspension.
    const [workspace] = await tx.execute<{ id: string }>(
      sql`select id from organization where id = ${snapshot.organizationId} for key share`,
    );
    if (!workspace) return null;
    const [current] = await tx.select().from(schema.monitor).where(eq(schema.monitor.id, snapshot.id)).for("update");
    // A stale or forged snapshot must never let us check another workspace's monitor.
    if (!current || current.organizationId !== snapshot.organizationId || current.paused
      || (!options.heartbeatPing && current.coverageRevision !== (snapshot.coverageRevision ?? 0))) return null;
    if (options.heartbeatPing && current.type !== "heartbeat") return null;
    const [suspended] = await tx.execute<{ present: number }>(
      sql`select 1 as present from workspace_suspension where organization_id = ${current.organizationId}`,
    );
    if (suspended) return null;
    const generation = options.generation;
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0 || generation > current.runGeneration || generation <= current.coverageGeneration)) return null;
    const { at, last } = await observationClockAndLatest(tx, current.id, completedAt);
    // The ping fence is committed with the observation, not the later mutable lastCheckedAt/incident updates.
    if (current.type === "heartbeat" && !options.heartbeatPing && current.coverageHeartbeatVersion !== (snapshot.coverageHeartbeatVersion ?? 0)) return null;
    // A scheduler may load the new ping version before the ping handler updates nextCheckAt.
    // Check the committed observation under the same lock, not that mutable deadline.
    if (current.type === "heartbeat" && !options.heartbeatPing && !result.ok
      && last?.revision === current.coverageRevision && (last.state === "up" || last.state === "degraded")
      && last.validUntil && last.validUntil > at) return null;
    const durationMs = current.type === "heartbeat"
      ? (current.intervalSec + current.graceSec) * 1000
      : current.intervalSec * 1000 + current.timeoutMs + 60_000;
    const windows = await tx.select({ endsAt: schema.maintenanceWindow.endsAt }).from(schema.maintenanceWindow).where(and(
      eq(schema.maintenanceWindow.organizationId, current.organizationId),
      current.projectId ? or(isNull(schema.maintenanceWindow.projectId), eq(schema.maintenanceWindow.projectId, current.projectId)) : isNull(schema.maintenanceWindow.projectId),
      lte(schema.maintenanceWindow.startsAt, at), gt(schema.maintenanceWindow.endsAt, at),
      or(sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${current.id} = any(${schema.maintenanceWindow.monitorIds})`),
    ));
    const maintenanceUntil = windows.length ? new Date(Math.max(...windows.map((w) => w.endsAt.getTime()))) : null;
    await tx.insert(schema.monitorObservation).values({
      monitorId: current.id, observedAt: at,
      state: !result.ok ? "down" : result.latencyMs != null && result.latencyMs > current.slowThresholdMs ? "degraded" : "up",
      validUntil: new Date(at.getTime() + durationMs), maintenanceUntil,
      revision: current.coverageRevision, generation, intervalSec: current.intervalSec, graceSec: current.graceSec, timeoutMs: current.timeoutMs,
    });
    if (options.heartbeatPing) {
      const [updated] = await tx.update(schema.monitor).set({
        coverageHeartbeatVersion: current.coverageHeartbeatVersion + 1,
        consecutiveSuccesses: sql`least(${schema.monitor.consecutiveSuccesses} + 1, ${schema.monitor.recoveryThreshold})`,
        consecutiveFailures: 0, lastCheckedAt: at,
        nextCheckAt: sql`clock_timestamp() + make_interval(secs => ${schema.monitor.intervalSec} + ${schema.monitor.graceSec})`,
        status: current.status === "down" ? "down" : "up",
        ...(current.status !== "down" && current.status !== "up" ? { statusChangedAt: at } : {}),
      }).where(eq(schema.monitor.id, current.id)).returning();
      if (updated && options.onAccepted) await options.onAccepted(tx);
      return updated;
    }
    // Run coalescing: the runs claimed before this check STARTED (beginRuns stamped run_started_through_generation
    // under the row lock claimDue also takes; a manual check started from a snapshot loaded just before it). One of
    // them that starts later would only repeat this check, so beginRuns skips it. A check that started before a claim
    // never covers it, however late it finishes: a slow previous run cannot swallow the next interval's run.
    // The check's start time goes with it: it supersedes a claimed run only for half an interval (see beginRuns).
    const latestStarted = generation !== undefined && generation === current.lastRunGeneration;
    const startedThrough = Math.min(current.runGeneration, generation === undefined ? (snapshot.runGeneration ?? 0)
      : latestStarted ? current.runStartedThroughGeneration : generation);
    // a manual check's start is not stored: the database clock now (its completion) stands in for it. It is later than
    // the real start by at most the check's worst-case duration, so the stand-in is slightly looser, not stricter;
    // the database clock, like run_started_at, because beginRuns compares it with now()
    const startedAt = generation === undefined ? sql`now()` : latestStarted ? current.runStartedAt : null;
    const covers = startedThrough > current.checkedThroughGeneration && startedAt !== null;
    if (generation !== undefined || covers) await tx.update(schema.monitor).set({
      ...(generation !== undefined ? { coverageGeneration: generation } : {}),
      ...(covers ? { checkedThroughGeneration: startedThrough, checkedStartedAt: startedAt } : {}),
    }).where(eq(schema.monitor.id, current.id));
    return current;
  });
}

/** Aggregate in PostgreSQL, avoiding a month's raw observations in Worker memory. */
export async function timeCoverage(db: Db, orgId: string, monitorId: string, scope: Scope, days: 7 | 30, now = new Date()): Promise<TimeCoverage | null> {
  if (days !== 7 && days !== 30) throw new Error("Coverage window must be 7 or 30 days");
  const [m] = await db.select({ id: schema.monitor.id }).from(schema.monitor).where(and(eq(schema.monitor.id, monitorId), eq(schema.monitor.organizationId, orgId), scope ? inArray(schema.monitor.projectId, scope) : undefined));
  if (!m) return null;
  const from = new Date(now.getTime() - days * 86_400_000);
  const values = await db.execute(sql`
    with events as (
      (select * from monitor_observation where monitor_id = ${monitorId} and observed_at < ${from.toISOString()} order by observed_at desc, id desc limit 1)
      union all
      (select * from monitor_observation where monitor_id = ${monitorId} and observed_at >= ${from.toISOString()} and observed_at < ${now.toISOString()})
    ), spans as (
      select state, maintenance_until, greatest(observed_at, ${from.toISOString()}::timestamptz) as lo,
        least(lead(observed_at, 1, ${now.toISOString()}::timestamptz) over (order by observed_at, id), coalesce(valid_until, ${now.toISOString()}::timestamptz), ${now.toISOString()}::timestamptz) as hi
      from events
    ) select state, coalesce(sum(greatest(0, extract(epoch from (hi-lo)) * 1000)), 0)::double precision as ms,
      coalesce(sum(case when maintenance_until is not null then greatest(0, extract(epoch from (least(hi, maintenance_until)-lo)) * 1000) else 0 end), 0)::double precision as maintenance_ms
      from spans group by state`);
  const totalMs = now.getTime() - from.getTime();
  const states = { up: 0, down: 0, degraded: 0, paused: 0, unknown: 0 };
  let observedMaintenanceMs = 0;
  for (const row of values) {
    const state = String(row.state);
    if (state === "up" || state === "down" || state === "degraded" || state === "paused") states[state] = Number(row.ms);
    observedMaintenanceMs += Number(row.maintenance_ms);
  }
  // Everything without a still-valid observation is unknown, including time before this feature was deployed.
  states.unknown = Math.max(0, totalMs - states.up - states.down - states.degraded - states.paused);
  return { from: from.toISOString(), to: now.toISOString(), totalMs, states, observedMaintenanceMs, policy: "bounded-observation-v1" };
}
