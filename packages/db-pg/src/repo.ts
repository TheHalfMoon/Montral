import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_ALERT_LOG_DAYS,
  AUDIT_PRUNE_BATCH,
  AUDIT_PRUNE_MAX_BATCHES,
  PUSH_DEVICE_STALE_DAYS,
  DEFAULT_CHECK_RETENTION_DAYS,
  DEFAULT_INCIDENT_RETENTION_DAYS,
  MAX_REMINDERS,
  ROLLUP_RETENTION_DAYS,
  encodeMonitorPageCursor,
  decodeMonitorPageCursor,
  personalChannel,
  tagQueueOutcome,
  type ActiveManagedProbeCredentialEnvelope,
  type ActiveManagedProbeRegion,
  type AlertChannel,
  type AlertDelivery,
  type DeliveryRetry,
  type EscalationDue,
  type Incident,
  type Monitor,
  type QueueDeliveriesOutcome,
  type ReminderDue,
  type UnreconciledIncidentAlert,
  type IncidentWithUpdates,
  type PushDevice,
  type Repo,
  type MonitorType,
  type ProbeRegionDrainEvent,
  type ProbeRegionValidationEvent,
  type ProbeRegionLifecycleEvent,
  type ManagedProbeRegistration,
  type ManagedProbeRegistrationEvent,
  type ManagedProbeRegistrationState,
  type ManagedProbeActivationGrantDelivery,
  type ManagedProbeCredentialEvent,
  type ManagedProbeCredentialRewrapRow,
  type ManagedProbeCredentialState,
  type ManagedProbeEnrollmentGrantEvent,
  type ManagedProbeRevocationOutboxEntry,
  type PreparedManagedProbeCredentialEnvelope,
  type ImportResult,
  type PageComponentInput,
  type Scope,
} from "@montral/repo";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db } from "./client";
import * as schema from "./schema";
import { coverageTime, recordHeartbeatObservation, recordObservation, timeCoverage } from "./coverage";
import { publicMonitorStatus } from "./public-monitor-status";
import { oncallRepo } from "./oncall-repo";
import { WorkspaceSuspendedError } from "@montral/repo";

/** Browser-check runs kept per monitor, screenshots kept among them, and the age after which runs are purged. */
export const BROWSER_RUNS_KEPT = 50;
export const BROWSER_SCREENSHOTS_KEPT = 5;
/** Runs that did not happen (deferred once per interval, runtime errors) kept per monitor, apart from real runs. */
export const BROWSER_NOT_RUN_KEPT = 20;
export const BROWSER_RUN_RETENTION_DAYS = 14;
export const BROWSER_SCREENSHOT_MAX_BYTES = 200 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLUP_5M_RETENTION_DAYS = 7;
const PURGE_BATCH_SIZE = 5000;
const PURGE_MAX_BATCHES = 200;
const likeContains = (term: string) => `%${term.replace(/[\\%_]/g, "\\$&")}%`;
/**
 * The workspace is not suspended by a platform operator (docs/OPERATOR.md). Every scheduled claim (checks, alert
 * deliveries and retries, reminders, escalations, maintenance reminders, digests, monthly reports) leaves suspended
 * workspaces out, so nothing runs, is billed or is sent for them; their rows stay due and are picked up after unsuspension.
 */
const notSuspended = (organizationId: SQLWrapper | SQL): SQL =>
  sql`not exists (select 1 from workspace_suspension ws where ws.organization_id = ${organizationId})`;
/** Run coalescing: an earlier run counts as in flight for its timeout plus this long (timeouts are at most 30 s). */
export const RUN_IN_FLIGHT_MARGIN_SEC = 15;
/** A run is stale once its lease deadline (the next run's due time) is this far past: one 30 s tick + the 40 s slot delay. */
export const STALE_RUN_SLACK_SEC = 70;
/**
 * Run coalescing for beginRuns: a generation-based run is superseded (skipped, never checked or billed) when
 *  - a recorded check STARTED after this run was claimed (checked_through_generation, stamped by recordObservation
 *    from run_started_through_generation), and either that check started less than half an interval ago
 *    (checked_started_at), or this run is stale: its lease deadline, the next run's due time, passed more than a tick
 *    plus the slot delay ago. Then this run would only repeat that check: a backlog draining. A monitor that is merely
 *    late on every run (each starting a little after the next claim) is not thinned out: its runs start about an
 *    interval apart and none is that stale, so none is skipped; or
 *  - an earlier run that started AFTER this run was claimed (run_started_through_generation >= this generation) did so
 *    less than its timeout + RUN_IN_FLIGHT_MARGIN_SEC ago and has not recorded yet: it is checking this interval now.
 *    A run that started before this claim never holds it back, however recently it started. The lease (at most 45 s)
 *    only applies to such a newer check, and a run that died without a result blocks nothing once it has passed. A run claimed after the latest check began always starts.
 */
const coalesced = (generation: number, token: Date): SQL => {
  const m = schema.monitor;
  return sql`not (${m.checkedThroughGeneration} >= ${generation} and ${m.checkedStartedAt} is not null
      and (${m.checkedStartedAt} > now() - make_interval(secs => (${m.intervalSec} / 2.0)::double precision)
        or ${token.toISOString()}::timestamptz < now() - make_interval(secs => ${STALE_RUN_SLACK_SEC}::double precision)))
    and not (${m.lastRunGeneration} > ${m.coverageGeneration} and ${m.runStartedThroughGeneration} >= ${generation}
      and ${m.runStartedAt} is not null
      and ${m.runStartedAt} > now() - make_interval(secs => (${m.timeoutMs} / 1000.0 + ${RUN_IN_FLIGHT_MARGIN_SEC}::double precision)::double precision))`;
};

/** `col in (scope)` for a limited API key, nothing otherwise; spread into `and(...)`. */
const inScope = (scope: Scope, col: Parameters<typeof inArray>[0]): SQL | undefined => (scope ? inArray(col, scope) : undefined);
const inScopeOrNull = (scope: Scope, col: Parameters<typeof inArray>[0]): SQL | undefined =>
  scope ? or(isNull(col), scope.length ? inArray(col, scope) : sql`false`) : undefined;

/** True when the last "resolved" update of the incident was written by a person (not by the checks); survives the account being deleted. */
/**
 * Who may be mailed a page's incident and maintenance content: anyone for a public page; for a password page, a
 * subscriber who subscribed under the current access version (changing the password or signing everyone out stops
 * mail to the rest); and always verified members of the page's workspace. A members-only page reaches members only.
 */
const subscriberMayReceive: SQL = sql`(${schema.statusPage.visibility} = 'public'
  or (${schema.statusPage.visibility} = 'password' and ${schema.statusSubscriber.accessVersion} = ${schema.statusPage.accessVersion})
  or exists (
  select 1 from member m join "user" u on u.id = m.user_id
  where m.organization_id = ${schema.statusPage.organizationId} and u.email_verified and lower(u.email) = lower(${schema.statusSubscriber.email})))`;
const resolvedByPerson = (incidentId: Parameters<typeof inArray>[0]): SQL =>
  sql`coalesce((select u.by_person from incident_update u where u.incident_id = ${incidentId} and u.status = 'resolved' order by u.created_at desc limit 1), false)`;

/** Postgres implementation of the storage contract, on drizzle + postgres.js. */
/** Half the scheduler's 30 s tick: a claim never leaves the monitor due again within the tick it was claimed in. */
export const NEXT_RUN_MARGIN_SEC = 15;

type RepoTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Classify a database write error from queuing alert deliveries into definite pre-commit rejection vs ambiguous. */
export function classifyQueueInsertError(error: unknown): "rejected" | "ambiguous" {
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      if (code.startsWith("22") || code.startsWith("23") || code.startsWith("42")) return "rejected";
      return "ambiguous";
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return "ambiguous";
}

export function createRepo(db: Db): Repo {
  const rows = async <T>(q: PromiseLike<unknown>) => (await q) as unknown as T[];

  async function setPageComponentsInTransaction(tx: RepoTransaction, pageId: string, orgId: string, comps: PageComponentInput[], scope: Scope) {
    await tx.delete(schema.statusPageComponent).where(eq(schema.statusPageComponent.statusPageId, pageId));
    if (!comps.length) return;
    const owned = await tx.select({ id: schema.monitor.id }).from(schema.monitor)
      .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.id, comps.map((x) => x.monitorId)), inScope(scope, schema.monitor.projectId)));
    const ok = new Set(owned.map((x) => x.id));
    const list = comps
      .filter((x) => ok.has(x.monitorId))
      .map((x, position) => ({ statusPageId: pageId, monitorId: x.monitorId, position, ...(x.groupName ? { groupName: x.groupName } : {}) }));
    if (list.length) await tx.insert(schema.statusPageComponent).values(list);
  }

  async function ensureDefaultProject(orgId: string) {
    return db.transaction(async (tx) => {
      // serialise first-use creation so parallel first requests end up with exactly one project
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"project:" + orgId}))`);
      const [first] = await tx.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, orgId)).orderBy(asc(schema.project.createdAt)).limit(1);
      if (first) return first.id;
      const [created] = await tx.insert(schema.project).values({ organizationId: orgId, name: "Default" }).returning({ id: schema.project.id });
      return created.id;
    });
  }

  async function pageMonitorIds(pageId: string) {
    const r = await db
      .select({ id: schema.statusPageComponent.monitorId })
      .from(schema.statusPageComponent)
      .where(and(eq(schema.statusPageComponent.statusPageId, pageId), eq(schema.statusPageComponent.visible, true)));
    return r.map((x) => x.id);
  }

  /** The project a page belongs to; a page without one falls back to the workspace's oldest project, as incident numbering does. */
  async function pageProjectId(page: { organizationId: string; projectId: string | null }) {
    if (page.projectId) return page.projectId;
    const [p] = await db.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, page.organizationId)).orderBy(asc(schema.project.createdAt), asc(schema.project.id)).limit(1);
    return p?.id ?? null;
  }

  /** Incidents shown on a page: those of its own monitors, plus manual ones (no monitor) of the page's own project. */
  function pageScope(orgId: string, projectId: string | null, monitorIds: string[] | SQLWrapper) {
    const manual = and(isNull(schema.incident.monitorId), projectId ? eq(schema.incident.projectId, projectId) : isNull(schema.incident.projectId));
    const own = Array.isArray(monitorIds) ? (monitorIds.length ? inArray(schema.incident.monitorId, monitorIds) : undefined) : inArray(schema.incident.monitorId, monitorIds);
    return and(eq(schema.incident.organizationId, orgId), own ? or(manual, own) : manual);
  }

  async function withUpdates(list: (typeof schema.incident.$inferSelect)[]): Promise<IncidentWithUpdates[]> {
    const ids = list.map((i) => i.id);
    const updates = ids.length
      ? await db
          .select()
          .from(schema.incidentUpdate)
          // withUpdates feeds public pages, feeds and subscriber mail only: internal updates never go through here
          .where(and(inArray(schema.incidentUpdate.incidentId, ids), eq(schema.incidentUpdate.visibility, "public")))
          .orderBy(desc(schema.incidentUpdate.createdAt))
      : [];
    return list.map((i) => ({ ...i, updates: updates.filter((u) => u.incidentId === i.id) }));
  }

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

  /**
   * Hands out the next incident number of the incident's project. The counter row is bumped with one UPDATE inside the
   * caller's transaction, so concurrent creators queue on the row lock and never see the same number; a rolled-back
   * insert rolls the counter back with it.
   */
  async function allocateNumber(tx: Tx, inc: { organizationId: string; monitorId?: string | null; projectId?: string | null }) {
    let projectId = inc.projectId ?? null;
    if (inc.monitorId) {
      const [m] = await tx.select({ projectId: schema.monitor.projectId }).from(schema.monitor).where(eq(schema.monitor.id, inc.monitorId));
      projectId = m?.projectId ?? projectId;
    }
    if (!projectId) {
      const [p] = await tx.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, inc.organizationId)).orderBy(asc(schema.project.createdAt), asc(schema.project.id)).limit(1);
      projectId = p?.id ?? null;
    }
    if (!projectId) return { projectId: null, number: null };
    const [p] = await tx
      .update(schema.project)
      .set({ incidentSeq: sql`${schema.project.incidentSeq} + 1` })
      .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, inc.organizationId)))
      .returning({ n: schema.project.incidentSeq });
    return p ? { projectId, number: p.n } : { projectId: null, number: null };
  }

  /** Count one run in the monitor's hourly and 5-minute rollups in one statement. */
  async function foldIntoRollup(executor: Pick<Db, "execute">, monitorId: string, ok: boolean, latencyMs: number | null) {
    const okInc = ok ? 1 : 0;
    const latSum = latencyMs ?? 0;
    const latN = latencyMs == null ? 0 : 1;
    await executor.execute(sql`
      with ts as (select now() as at),
      hr as (
        insert into check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
        select ${monitorId}::uuid, date_trunc('hour', at), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from ts
        on conflict (monitor_id, bucket) do update set
          total = check_rollup.total + 1,
          ok = check_rollup.ok + excluded.ok,
          latency_sum = check_rollup.latency_sum + excluded.latency_sum,
          latency_n = check_rollup.latency_n + excluded.latency_n
      )
      insert into check_rollup_5m (monitor_id, bucket, total, ok, latency_sum, latency_n)
      select ${monitorId}::uuid, date_bin('5 minutes', at, timestamptz '1970-01-01 00:00:00+00'), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from ts
      on conflict (monitor_id, bucket) do update set
        total = check_rollup_5m.total + 1,
        ok = check_rollup_5m.ok + excluded.ok,
        latency_sum = check_rollup_5m.latency_sum + excluded.latency_sum,
        latency_n = check_rollup_5m.latency_n + excluded.latency_n
    `);
  }

  async function attachParents<T extends { id: string }>(
    list: T[],
    executor: Pick<Db, "execute"> = db,
  ): Promise<(T & { parentMonitorIds: string[] })[]> {
    if (!list.length) return [];
    const ids = sql.join(list.map((m) => sql`${m.id}::uuid`), sql`, `);
    const edgeRows = await rows<{ child_monitor_id: string; parent_monitor_id: string }>(
      executor.execute(sql`
        select child_monitor_id, parent_monitor_id
        from monitor_dependency
        where child_monitor_id in (${ids})
        order by created_at asc, parent_monitor_id asc`),
    );
    const byChild = new Map<string, string[]>();
    for (const e of edgeRows) {
      const arr = byChild.get(e.child_monitor_id) ?? [];
      arr.push(e.parent_monitor_id);
      byChild.set(e.child_monitor_id, arr);
    }
    return list.map((m) => Object.assign(m, { parentMonitorIds: byChild.get(m.id) ?? [] }));
  }

  async function syncMonitorDependencies(
    tx: Pick<Db, "execute" | "delete" | "insert" | "select">,
    orgId: string,
    projectId: string | null,
    childId: string,
    parentIds: readonly string[],
  ) {
    const uniqueParents = [...new Set(parentIds)];
    if (uniqueParents.length > 10) {
      throw Object.assign(new Error("A monitor may depend on at most 10 parent monitors"), { code: "dependency_limit" });
    }
    if (uniqueParents.includes(childId)) {
      throw Object.assign(new Error("A monitor cannot depend on itself"), { code: "dependency_self" });
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"dep:" + (projectId ?? orgId)}, 0))`);
    if (uniqueParents.length > 0) {
      const pidLiterals = sql.join(uniqueParents.map((id) => sql`${id}::uuid`), sql`, `);
      const foundParents = await tx
        .select({ id: schema.monitor.id, organizationId: schema.monitor.organizationId, projectId: schema.monitor.projectId })
        .from(schema.monitor)
        .where(inArray(schema.monitor.id, uniqueParents));
      if (
        foundParents.length !== uniqueParents.length ||
        foundParents.some((p) => p.organizationId !== orgId || p.projectId !== projectId)
      ) {
        throw Object.assign(new Error("The monitor it depends on must be another monitor of the same project"), { code: "dependency_not_found" });
      }
      // Check recursively upwards from each parent to ensure adding (child -> parent) creates no cycle and stays within depth 10.
      const cycleOrTooDeep = await rows<{ cycle_hit: boolean; max_depth: number }>(
        tx.execute(sql`
          with recursive anc (node_id, depth, hit_self, path) as (
            select md.parent_monitor_id, 1, (md.parent_monitor_id = ${childId}::uuid), array[md.child_monitor_id, md.parent_monitor_id]
            from monitor_dependency md
            where md.child_monitor_id in (${pidLiterals})
            union all
            select up.parent_monitor_id, a.depth + 1, (a.hit_self or up.parent_monitor_id = ${childId}::uuid), a.path || up.parent_monitor_id
            from anc a
            join monitor_dependency up on up.child_monitor_id = a.node_id
            where not (up.parent_monitor_id = any(a.path)) and a.depth < 11
          )
          select exists (select 1 from anc where hit_self or ${childId}::uuid = any(path)) as cycle_hit,
                 coalesce(max(depth), 0)::int as max_depth
          from anc`),
      );
      if (cycleOrTooDeep[0]?.cycle_hit) {
        throw Object.assign(new Error("That would make the monitors depend on each other"), { code: "dependency_cycle" });
      }
      if (Number(cycleOrTooDeep[0]?.max_depth ?? 0) >= 10) {
        throw Object.assign(new Error("Dependencies are nested too deeply"), { code: "dependency_cycle" });
      }
    }
    await tx.delete(schema.monitorDependency).where(eq(schema.monitorDependency.childMonitorId, childId));
    if (uniqueParents.length > 0) {
      await tx.insert(schema.monitorDependency).values(
        uniqueParents.map((parentMonitorId) => ({ childMonitorId: childId, parentMonitorId, organizationId: orgId })),
      );
    }
  }

  async function sloBurnMetricsQuery(monitorId: string, targetPct: number, windowDays: number) {
    void windowDays;
    const recentRows = await rows<{ n5m: number; fail5m: number; n30m: number; fail30m: number; n1h: number; fail1h: number; n6h: number; fail6h: number }>(db.execute(sql`
      with bounds as (
        select
          date_bin('5 minutes', now(), timestamptz '1970-01-01 00:00:00+00') - interval '5 minutes' as since5m,
          date_bin('5 minutes', now(), timestamptz '1970-01-01 00:00:00+00') - interval '30 minutes' as since30m,
          now() - interval '1 hour' as since1h,
          now() - interval '6 hours' as since6h
      )
      select
        coalesce(sum(total) filter (where bucket >= bounds.since5m), 0)::int as n5m,
        coalesce(sum(total - ok) filter (where bucket >= bounds.since5m), 0)::int as fail5m,
        coalesce(sum(total) filter (where bucket >= bounds.since30m), 0)::int as n30m,
        coalesce(sum(total - ok) filter (where bucket >= bounds.since30m), 0)::int as fail30m,
        coalesce(sum(total) filter (where bucket >= bounds.since1h), 0)::int as n1h,
        coalesce(sum(total - ok) filter (where bucket >= bounds.since1h), 0)::int as fail1h,
        coalesce(sum(total), 0)::int as n6h,
        coalesce(sum(total - ok), 0)::int as fail6h
      from check_rollup_5m, bounds
      where monitor_id = ${monitorId}::uuid and bucket >= bounds.since6h`));
    const r = recentRows[0];
    const n5m = Number(r?.n5m ?? 0);
    const fail5m = Number(r?.fail5m ?? 0);
    const n30m = Number(r?.n30m ?? 0);
    const fail30m = Number(r?.fail30m ?? 0);
    const n1h = Number(r?.n1h ?? 0);
    const fail1h = Number(r?.fail1h ?? 0);
    const n6h = Number(r?.n6h ?? 0);
    const fail6h = Number(r?.fail6h ?? 0);
    const errRate = (100 - targetPct) / 100;
    const rate = (fail: number, n: number) => (errRate > 0 && n > 0 ? Math.round(((fail / n) / errRate) * 100) / 100 : null);
    return {
      n5m, fail5m, n30m, fail30m, n1h, fail1h, n6h, fail6h,
      burnRate5m: rate(fail5m, n5m),
      burnRate30m: rate(fail30m, n30m),
      burnRate1h: rate(fail1h, n1h),
      burnRate6h: rate(fail6h, n6h),
    };
  }

  /** Compute rolling or windowed SLO availability, multi-region weighted burn rates (5m rollups), & budget forecasting. */
  async function computeSloReport(
    m: Pick<typeof schema.monitor.$inferSelect, "id" | "name" | "sloTargetPct" | "sloWindowDays">,
    windowDaysOverride?: number,
  ) {
    const windowDays = windowDaysOverride ?? m.sloWindowDays ?? 30;
    const targetPct = m.sloTargetPct ?? null;
    const sinceWindow = new Date(Date.now() - windowDays * 864e5).toISOString();
    const [windowRows, recent] = await Promise.all([
      rows<{ total: number; ok: number }>(db.execute(sql`
        select coalesce(sum(total), 0)::int as total, coalesce(sum(ok), 0)::int as ok
        from check_rollup where monitor_id = ${m.id} and bucket >= ${sinceWindow}::timestamptz`)),
      targetPct == null ? Promise.resolve(null) : sloBurnMetricsQuery(m.id, targetPct, windowDays),
    ]);
    const totalChecks = Number(windowRows[0]?.total ?? 0);
    const successfulChecks = Number(windowRows[0]?.ok ?? 0);
    const failedChecks = Math.max(0, totalChecks - successfulChecks);
    const achievedPct = totalChecks > 0 ? Math.round((successfulChecks / totalChecks) * 10000) / 100 : null;
    if (targetPct == null) {
      return {
        monitorId: m.id, monitorName: m.name, targetPct: null, windowDays,
        totalChecks, successfulChecks, failedChecks, achievedPct,
        errorBudgetAllowedFailures: null, errorBudgetUsedPct: null, errorBudgetRemainingPct: null,
        burnRate1h: null, burnRate6h: null, burnRate5m: null, burnRate30m: null,
        remainingBudgetHours: null, hoursToExhaustion: null, projectedExhaustionAt: null, budgetVelocityPctPerDay: null,
        status: "unconfigured" as const, generatedAt: new Date(),
      };
    }
    const errRate = (100 - targetPct) / 100;
    const burnRate5m = recent?.burnRate5m ?? null;
    const burnRate30m = recent?.burnRate30m ?? null;
    const burnRate1h = recent?.burnRate1h ?? null;
    const burnRate6h = recent?.burnRate6h ?? null;
    if (totalChecks === 0) {
      return {
        monitorId: m.id, monitorName: m.name, targetPct, windowDays,
        totalChecks: 0, successfulChecks: 0, failedChecks: 0, achievedPct: null,
        errorBudgetAllowedFailures: null, errorBudgetUsedPct: null, errorBudgetRemainingPct: null,
        burnRate1h, burnRate6h, burnRate5m, burnRate30m,
        remainingBudgetHours: null, hoursToExhaustion: null, projectedExhaustionAt: null, budgetVelocityPctPerDay: null,
        status: "insufficient_data" as const, generatedAt: new Date(),
      };
    }
    const allowed = totalChecks * errRate;
    const usedPctRaw = allowed > 0 ? (failedChecks / allowed) * 100 : (failedChecks > 0 ? 100 : 0);
    const remainingPctRaw = Math.max(0, 100 - usedPctRaw);
    const errorBudgetAllowedFailures = Math.round(allowed * 100) / 100;
    const errorBudgetUsedPct = Math.round(usedPctRaw * 100) / 100;
    const errorBudgetRemainingPct = Math.round(remainingPctRaw * 100) / 100;
    const windowHours = windowDays * 24;
    const remainingBudgetHours = Math.round(((remainingPctRaw / 100) * windowHours * errRate) * 1000) / 1000;
    const trailingBurnRate = burnRate6h ?? burnRate1h;
    const hoursToExhaustion = remainingPctRaw <= 0
      ? 0
      : trailingBurnRate != null && trailingBurnRate > 0
        ? Math.round((((remainingPctRaw / 100) * windowHours) / trailingBurnRate) * 100) / 100
        : null;
    const projectedExhaustionAt = hoursToExhaustion != null ? new Date(Date.now() + hoursToExhaustion * 3600_000) : null;
    const budgetVelocityPctPerDay = trailingBurnRate != null ? Math.round((trailingBurnRate * (24 / windowHours) * 100) * 100) / 100 : null;
    const status = failedChecks > allowed
      ? ("exhausted" as const)
      : (usedPctRaw >= 75 || (burnRate1h ?? 0) >= 2 ? ("warning" as const) : ("healthy" as const));
    return {
      monitorId: m.id, monitorName: m.name, targetPct, windowDays,
      totalChecks, successfulChecks, failedChecks, achievedPct,
      errorBudgetAllowedFailures, errorBudgetUsedPct, errorBudgetRemainingPct,
      burnRate1h, burnRate6h, burnRate5m, burnRate30m,
      remainingBudgetHours, hoursToExhaustion, projectedExhaustionAt, budgetVelocityPctPerDay,
      status, generatedAt: new Date(),
    };
  }

  const repo: Repo = {
    ...oncallRepo(db),
    // ── workspaces, users, projects ────────────────────────────────────────────
    async isMember(userId, orgId) {
      const [ok] = await db
        .select({ id: schema.member.id })
        .from(schema.member)
        .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, orgId)))
        .limit(1);
      return !!ok;
    },
    async hasPendingInvitation(email) {
      const [row] = await db
        .select({ id: schema.invitation.id })
        .from(schema.invitation)
        .where(and(sql`lower(${schema.invitation.email}) = ${email.trim().toLowerCase()}`, eq(schema.invitation.status, "pending"), gte(schema.invitation.expiresAt, new Date())))
        .limit(1);
      return !!row;
    },
    async memberRole(userId, orgId) {
      const [m] = await db
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, orgId)))
        .limit(1);
      return m?.role ?? null;
    },
    async anyWorkspaceOf(userId) {
      // A session or grant without an active workspace lands here on every request, so the answer must not change
      // between requests: without ORDER BY, PostgreSQL returns whichever membership row sits first on disk, and a row
      // added later (a second workspace) can take a lower position once deleted rows are vacuumed. The oldest
      // membership (the personal workspace, for a fresh sign-up) stays put as memberships are added.
      const [m] = await db
        .select({ id: schema.member.organizationId })
        .from(schema.member)
        .where(eq(schema.member.userId, userId))
        .orderBy(asc(schema.member.createdAt), asc(schema.member.organizationId))
        .limit(1);
      return m?.id ?? null;
    },
    async hasOAuthConsent(userId, clientId) {
      const [row] = await db
        .select({ id: schema.oauthConsent.id })
        .from(schema.oauthConsent)
        .where(and(eq(schema.oauthConsent.userId, userId), eq(schema.oauthConsent.clientId, clientId)))
        .limit(1);
      return !!row;
    },
    async ensureOAuthResource(identifier, name, scopes) {
      const now = new Date();
      await db
        .insert(schema.oauthResource)
        .values({ id: crypto.randomUUID(), identifier, name, allowedScopes: scopes, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: schema.oauthResource.identifier, set: { allowedScopes: scopes, updatedAt: now }, setWhere: sql`${schema.oauthResource.allowedScopes} is distinct from ${sql.raw(`array[${scopes.map((x) => `'${x.replace(/'/g, "''")}'`).join(",")}]::text[]`)}` });
    },
    async workspacesOf(userId) {
      return db
        .select({ id: schema.organization.id, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(eq(schema.member.userId, userId));
    },
    async organization(orgId) {
      const [o] = await db.select().from(schema.organization).where(eq(schema.organization.id, orgId));
      return o ?? null;
    },
    async userProfile(userId) {
      const [u] = await db
        .select({ name: schema.user.name, email: schema.user.email, locale: schema.user.locale, emailVerified: schema.user.emailVerified, twoFactorEnabled: schema.user.twoFactorEnabled })
        .from(schema.user)
        .where(eq(schema.user.id, userId));
      return u ?? null;
    },
    async setUserLocale(userId, locale) {
      await db.update(schema.user).set({ locale }).where(eq(schema.user.id, userId));
    },
    async onboardingDismissed(userId, orgId) {
      const [entry] = await db.select({ userId: schema.onboardingDismissal.userId })
        .from(schema.onboardingDismissal)
        .where(and(eq(schema.onboardingDismissal.userId, userId), eq(schema.onboardingDismissal.organizationId, orgId)))
        .limit(1);
      return !!entry;
    },
    async dismissOnboarding(userId, orgId) {
      await db.insert(schema.onboardingDismissal)
        .values({ userId, organizationId: orgId })
        .onConflictDoNothing();
    },
    async localeByEmail(email) {
      const [u] = await db.select({ locale: schema.user.locale }).from(schema.user).where(eq(schema.user.email, email.toLowerCase())).limit(1);
      return u?.locale ?? null;
    },
    async ownerLocale(orgId) {
      const [r] = await db
        .select({ locale: schema.user.locale })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner")))
        .limit(1);
      return r?.locale ?? null;
    },
    async exportAccount(uid) {
      const [u] = await db.select().from(schema.user).where(eq(schema.user.id, uid));
      const memberships = await db
        .select({ organizationId: schema.member.organizationId, role: schema.member.role, joinedAt: schema.member.createdAt, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(eq(schema.member.userId, uid));
      const admin = memberships.filter((m) => m.role === "owner" || m.role === "admin").map((m) => m.organizationId);
      const q = <T>(s: SQL) => rows<T>(db.execute(s));
      const workspaces: unknown[] = [];
      for (const m of memberships) {
        const base = { id: m.organizationId, name: m.name, role: m.role, joinedAt: m.joinedAt };
        if (!admin.includes(m.organizationId)) { workspaces.push(base); continue; }
        const id = m.organizationId;
        workspaces.push({
          ...base,
          projects: await q(sql`select id, name, created_at from project where organization_id = ${id}`),
          monitors: await q(sql`select id, project_id, name, type, target, method, expected_status, interval_sec, timeout_ms, failure_threshold, keyword, keyword_mode, json_path, json_expected, json_match, expected_location, headers, request_body, ws_message, tags, slow_threshold_ms, slow_alert_after, created_at from monitor where organization_id = ${id}`),
          channels: await q(sql`select id, project_id, name, type, config, enabled, created_at from alert_channel where organization_id = ${id}`),
          incidents: await q(sql`select id, monitor_id, title, status, severity, auto, started_at, resolved_at from incident where organization_id = ${id}`),
          statusPages: await q(sql`select id, project_id, slug, title, theme, created_at from status_page where organization_id = ${id}`),
          maintenanceWindows: await q(sql`select id, name, starts_at, ends_at from maintenance_window where organization_id = ${id}`),
          members: await q(sql`select u.name, u.email, m.role, m.created_at from member m join "user" u on u.id = m.user_id where m.organization_id = ${id}`),
        });
      }
      const sessions = await q(sql`select ip_address, user_agent, created_at, expires_at from session where user_id = ${uid}`);
      const onboardingDismissals = await db.select({ organizationId: schema.onboardingDismissal.organizationId, dismissedAt: schema.onboardingDismissal.dismissedAt })
        .from(schema.onboardingDismissal).where(eq(schema.onboardingDismissal.userId, uid));
      return {
        user: u ? { id: u.id, name: u.name, email: u.email, emailVerified: u.emailVerified, locale: u.locale, twoFactorEnabled: u.twoFactorEnabled, createdAt: u.createdAt } : null,
        sessions,
        workspaces,
        onboardingDismissals,
      };
    },
    async counts(o, p) {
      const r = await rows<Record<string, number>>(db.execute(sql`select
        (select count(*)::int from monitor where organization_id = ${o} and project_id = ${p}) as monitors,
        (select count(*)::int from incident i left join monitor m on m.id = i.monitor_id
           where i.organization_id = ${o} and i.status <> 'resolved' and (m.project_id = ${p} or i.monitor_id is null)) as incidents,
        (select count(*)::int from status_page where organization_id = ${o} and project_id = ${p}) as "status-pages",
        (select count(*)::int from alert_channel where organization_id = ${o} and (project_id = ${p} or project_id is null)) as alerting`));
      return r[0] as never;
    },

    async cachedRdap(key, load, refreshAheadMs = 0) {
      return db.transaction(async (tx) => {
        // Bound lock waits; a busy registry lookup must not hold another check indefinitely.
        await tx.execute(sql`set local lock_timeout = '3000ms'`);
        // Serialize cache fills across processes; store data only, never request-bound promises.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"rdap:" + key}))`);
        const [hit] = await tx.select().from(schema.rdapCache).where(eq(schema.rdapCache.key, key));
        if (hit && hit.expiresAt.getTime() > Date.now() + ((hit.value as { error?: unknown })?.error ? 0 : refreshAheadMs)) return hit;
        const fresh = await load();
        await tx.insert(schema.rdapCache).values({ key, ...fresh }).onConflictDoUpdate({ target: schema.rdapCache.key, set: fresh });
        return fresh;
      });
    },
    async activeMonitorCount(o) {
      const r = await rows<{ n: number }>(db.execute(sql`select count(*)::int as n from monitor where organization_id = ${o} and status <> 'paused'`));
      return r[0]?.n ?? 0;
    },

    async ownedWorkspaces(userId) {
      const owned = await db
        .select({ id: schema.organization.id, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(and(eq(schema.member.userId, userId), eq(schema.member.role, "owner")));
      const out = [];
      for (const o of owned) {
        const [n] = await db.select({ n: count() }).from(schema.member).where(eq(schema.member.organizationId, o.id));
        out.push({ ...o, members: n.n });
      }
      return out;
    },
    async deleteWorkspaces(ids) {
      // one statement: all of them or none (a suspended workspace makes the whole delete fail: ON DELETE RESTRICT)
      if (ids.length) await db.delete(schema.organization).where(inArray(schema.organization.id, ids));
    },
    async createPersonalWorkspace(w) {
      await db.insert(schema.organization).values({ id: w.id, name: w.name, slug: w.slug, createdAt: new Date() });
      await db.insert(schema.member).values({ id: crypto.randomUUID(), organizationId: w.id, userId: w.ownerId, role: "owner", createdAt: new Date() });
      await ensureDefaultProject(w.id);
    },
    async preferredWorkspace(userId) {
      const mine = await db
        .select({ organizationId: schema.member.organizationId })
        .from(schema.member)
        .where(eq(schema.member.userId, userId))
        .orderBy(desc(schema.member.createdAt));
      const [last] = await db
        .select({ organizationId: schema.session.activeOrganizationId })
        .from(schema.session)
        .where(eq(schema.session.userId, userId))
        .orderBy(desc(schema.session.createdAt))
        .limit(1);
      return (mine.find((x) => x.organizationId === last?.organizationId) ?? mine[0])?.organizationId ?? null;
    },

    listProjects: (orgId, scope) =>
      db
        .select({ id: schema.project.id, name: schema.project.name, createdAt: schema.project.createdAt })
        .from(schema.project)
        .where(and(eq(schema.project.organizationId, orgId), inScope(scope, schema.project.id)))
        .orderBy(asc(schema.project.createdAt)),
    async countProjects(orgId) {
      const [n] = await db.select({ n: count() }).from(schema.project).where(eq(schema.project.organizationId, orgId));
      return n.n;
    },
    async projectOverview(orgId, scope) {
      const list = await db
        .select({ id: schema.project.id, name: schema.project.name })
        .from(schema.project)
        .where(and(eq(schema.project.organizationId, orgId), inScope(scope, schema.project.id)))
        .orderBy(asc(schema.project.createdAt));
      if (!list.length) return [];
      const ids = sql.join(list.map((p) => sql`${p.id}::uuid`), sql`, `);
      const [mon, inc] = await Promise.all([
        rows<{ project_id: string; monitors: number; down: number }>(
          db.execute(sql`select project_id, count(*)::int as monitors, (count(*) filter (where status = 'down'))::int as down
            from monitor where organization_id = ${orgId} and project_id in (${ids}) group by project_id`),
        ),
        // an incident belongs to the project that numbered it; one without falls back to its monitor's project
        rows<{ project_id: string; n: number }>(
          db.execute(sql`select coalesce(i.project_id, m.project_id) as project_id, count(*)::int as n
            from incident i left join monitor m on m.id = i.monitor_id
            where i.organization_id = ${orgId} and i.status <> 'resolved' and coalesce(i.project_id, m.project_id) in (${ids}) group by 1`),
        ),
      ]);
      return list.map((p) => {
        const m = mon.find((x) => x.project_id === p.id);
        return { id: p.id, name: p.name, monitors: m?.monitors ?? 0, down: m?.down ?? 0, openIncidents: inc.find((x) => x.project_id === p.id)?.n ?? 0 };
      });
    },
    async createProject(orgId, name) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx.insert(schema.project).values({ organizationId: orgId, name }).returning();
        return row;
      });
    },
    async renameProject(orgId, id, name) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx
          .update(schema.project)
          .set({ name })
          .where(and(eq(schema.project.id, id), eq(schema.project.organizationId, orgId)))
          .returning();
        return row ?? null;
      });
    },
    async deleteProject(orgId, id) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        // Serialize deletions across replicas so two requests cannot each remove the other's last project.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"project-delete:" + orgId}))`);
        const [used] = await tx.select({ n: count() }).from(schema.project).where(eq(schema.project.organizationId, orgId));
        if (used.n <= 1) return false;
        await tx.delete(schema.project).where(and(eq(schema.project.id, id), eq(schema.project.organizationId, orgId)));
        return true;
      });
    },
    async resolveProject(orgId, wanted) {
      if (wanted && UUID.test(wanted)) {
        const [p] = await db
          .select({ id: schema.project.id })
          .from(schema.project)
          .where(and(eq(schema.project.id, wanted), eq(schema.project.organizationId, orgId)));
        if (p) return p.id;
      }
      const [first] = await db.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, orgId)).orderBy(asc(schema.project.createdAt)).limit(1);
      return first ? first.id : ensureDefaultProject(orgId);
    },
    ensureDefaultProject,

    // ── monitors ───────────────────────────────────────────────────────────────
    async listMonitors(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const since = new Date(Date.now() - 864e5);
      const [list, series] = await Promise.all([
        db
          .select({
            m: schema.monitor,
            total: sql<number>`coalesce(sum(${schema.checkRollup.total}), 0)::int`,
            okCount: sql<number>`coalesce(sum(${schema.checkRollup.ok}), 0)::int`,
            avgLatency: sql<number | null>`round(sum(${schema.checkRollup.latencySum})::numeric / nullif(sum(${schema.checkRollup.latencyN}), 0))::int`,
          })
          .from(schema.monitor)
          .leftJoin(schema.checkRollup, and(eq(schema.checkRollup.monitorId, schema.monitor.id), gte(schema.checkRollup.bucket, since)))
          .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.projectId, ids)))
          .groupBy(schema.monitor.id)
          .orderBy(schema.monitor.name),
        // last 30 latency samples per monitor (oldest first), for the list sparkline: fetched via LATERAL top-N
        // backward scan on check_result_monitor_time_idx (avoids full 24h sort/window temp-disk spill at 1,000+ monitors).
        rows<{ monitor_id: string; spark: (number | null)[] }>(
          db.execute(sql`
            select m.id as monitor_id, s.spark
            from monitor m
            cross join lateral (
              select json_agg(r.latency_ms order by r.checked_at asc, r.id asc) as spark
              from (
                select id, checked_at, latency_ms
                from check_result
                where monitor_id = m.id and checked_at >= ${since.toISOString()}::timestamptz
                order by checked_at desc, id desc
                limit 30
              ) r
            ) s
            where m.organization_id = ${orgId} and m.project_id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}) and s.spark is not null`),
        ),
      ]);
      const spark = new Map(series.map((r) => [r.monitor_id, r.spark] as const));
      // the row objects are this query's own: extend them in place rather than copying every monitor once more
      return attachParents(list.map(({ m, total, okCount, avgLatency }) => Object.assign(m, {
        uptime24h: total ? Math.round((okCount / total) * 10000) / 100 : null,
        avgLatency24h: avgLatency,
        spark: spark.get(m.id) ?? [],
      })));
    },
    async listMonitorsPage(orgId, projectId, opts) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return { items: [], nextCursor: null, total: 0 };
      const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit || 50)));
      const decodedCursor = opts.cursor ? decodeMonitorPageCursor(opts.cursor) : null;
      if (opts.cursor && !decodedCursor) throw new Error("Invalid monitor cursor");

      const baseConds: SQL[] = [
        eq(schema.monitor.organizationId, orgId),
        inArray(schema.monitor.projectId, ids),
      ];
      const q = opts.q?.trim();
      if (q) {
        const pat = likeContains(q.toLowerCase());
        baseConds.push(sql`(lower(${schema.monitor.name}) like ${pat} escape '\\' or lower(${schema.monitor.target}) like ${pat} escape '\\')`);
      }
      if (opts.status) baseConds.push(eq(schema.monitor.status, opts.status));
      if (opts.tag?.trim()) baseConds.push(sql`${opts.tag.trim()} = any(${schema.monitor.tags})`);

      const baseWhere = and(...baseConds);
      const pageConds: SQL[] = [...baseConds];
      if (decodedCursor) {
        pageConds.push(sql`(lower(${schema.monitor.name}), ${schema.monitor.id}) > (${decodedCursor.nameLower}::text, ${decodedCursor.id}::uuid)`);
      }
      const since = new Date(Date.now() - 864e5);

      const [countRows, pageMonitors] = await Promise.all([
        db.select({ n: count() }).from(schema.monitor).where(baseWhere),
        db
          .select()
          .from(schema.monitor)
          .where(and(...pageConds))
          .orderBy(sql`lower(${schema.monitor.name}) asc`, asc(schema.monitor.id))
          .limit(limit + 1),
      ]);

      const hasMore = pageMonitors.length > limit;
      const shownMonitors = hasMore ? pageMonitors.slice(0, limit) : pageMonitors;
      const rollupStats = new Map<string, { total: number; okCount: number; avgLatency: number | null }>();
      const spark = new Map<string, (number | null)[]>();
      if (shownMonitors.length > 0) {
        const shownIds = shownMonitors.map((m) => m.id);
        const pageIdLiterals = shownIds.map((id) => sql`${id}::uuid`);
        const [rollupRows, series] = await Promise.all([
          db
            .select({
              monitorId: schema.checkRollup.monitorId,
              total: sql<number>`coalesce(sum(${schema.checkRollup.total}), 0)::int`,
              okCount: sql<number>`coalesce(sum(${schema.checkRollup.ok}), 0)::int`,
              avgLatency: sql<number | null>`round(sum(${schema.checkRollup.latencySum})::numeric / nullif(sum(${schema.checkRollup.latencyN}), 0))::int`,
            })
            .from(schema.checkRollup)
            .where(and(inArray(schema.checkRollup.monitorId, shownIds), gte(schema.checkRollup.bucket, since)))
            .groupBy(schema.checkRollup.monitorId),
          opts.includeSpark !== false
            ? rows<{ monitor_id: string; spark: (number | null)[] }>(
                db.execute(sql`
                  select m.id as monitor_id, s.spark
                  from monitor m
                  cross join lateral (
                    select json_agg(r.latency_ms order by r.checked_at asc, r.id asc) as spark
                    from (
                      select id, checked_at, latency_ms
                      from check_result
                      where monitor_id = m.id and checked_at >= ${since.toISOString()}::timestamptz
                      order by checked_at desc, id desc
                      limit 30
                    ) r
                  ) s
                  where m.id in (${sql.join(pageIdLiterals, sql`, `)}) and s.spark is not null`),
              )
            : Promise.resolve([]),
        ]);
        for (const row of rollupRows) {
          rollupStats.set(row.monitorId, {
            total: Number(row.total ?? 0),
            okCount: Number(row.okCount ?? 0),
            avgLatency: row.avgLatency === null ? null : Number(row.avgLatency),
          });
        }
        for (const row of series) spark.set(row.monitor_id, row.spark);
      }

      const items = await attachParents(shownMonitors.map((m) => {
        const st = rollupStats.get(m.id);
        const total = st?.total ?? 0;
        const okCount = st?.okCount ?? 0;
        return Object.assign(m, {
          uptime24h: total ? Math.round((okCount / total) * 10000) / 100 : null,
          avgLatency24h: st?.avgLatency ?? null,
          spark: spark.get(m.id) ?? [],
        });
      }));
      const last = shownMonitors[shownMonitors.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeMonitorPageCursor(last.name.toLowerCase(), last.id) : null,
        total: Number(countRows[0]?.n ?? 0),
      };
    },
    exportMonitors: (orgId, projectId) =>
      db
        .select()
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId)))
        .orderBy(schema.monitor.name),
    async getMonitor(orgId, id, scope) {
      const [m] = await db
        .select()
        .from(schema.monitor)
        .where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId)));
      if (!m) return null;
      return (await attachParents([m]))[0];
    },
    async monitorDetail(monitorId) {
      const day = new Date(Date.now() - 864e5).toISOString();
      const week = new Date(Date.now() - 7 * 864e5).toISOString();
      const [monitorRows, results, statRows, pctRows24, pctRows7d, incidents, regionRows] = await Promise.all([
        db.select().from(schema.monitor).where(eq(schema.monitor.id, monitorId)).limit(1),
        db.select().from(schema.checkResult).where(eq(schema.checkResult.monitorId, monitorId)).orderBy(desc(schema.checkResult.checkedAt)).limit(120),
        // uptime and averages come from the hourly rollup; percentiles come from raw rows
        rows<Record<string, number | null>>(
          db.execute(sql`select
            coalesce(sum(total) filter (where bucket >= ${day}::timestamptz), 0)::int as n24,
            coalesce(sum(ok) filter (where bucket >= ${day}::timestamptz), 0)::int as ok24,
            coalesce(sum(total), 0)::int as n7,
            coalesce(sum(ok), 0)::int as ok7,
            round(sum(latency_sum) filter (where bucket >= ${day}::timestamptz)::numeric / nullif(sum(latency_n) filter (where bucket >= ${day}::timestamptz), 0))::int as avg24
            from check_rollup where monitor_id = ${monitorId} and bucket >= ${week}::timestamptz`),
        ),
        rows<Record<string, number | null>>(
          db.execute(sql`select
            round((percentile_cont(0.5) within group (order by latency_ms))::numeric)::int as p50,
            round((percentile_cont(0.95) within group (order by latency_ms))::numeric)::int as p95,
            round((percentile_cont(0.99) within group (order by latency_ms))::numeric)::int as p99
            from check_result where monitor_id = ${monitorId} and checked_at >= ${day}::timestamptz and latency_ms is not null`),
        ),
        rows<Record<string, number | null>>(
          db.execute(sql`select round((percentile_cont(0.95) within group (order by latency_ms))::numeric)::int as p95_7d
            from check_result where monitor_id = ${monitorId} and checked_at >= ${week}::timestamptz and latency_ms is not null`),
        ),
        db.select().from(schema.incident).where(eq(schema.incident.monitorId, monitorId)).orderBy(desc(schema.incident.startedAt)).limit(5),
        rows<{ region: string; n: number; ok_n: number; avg: number | null }>(
          db.execute(sql`select region, count(*)::int as n, count(*) filter (where ok)::int as ok_n,
            round(avg(latency_ms) filter (where ok))::int as avg
            from check_result where monitor_id = ${monitorId} and checked_at >= ${day}::timestamptz group by region order by region`),
        ),
      ]);
      const st = { ...(statRows[0] ?? {}), ...(pctRows24[0] ?? {}), ...(pctRows7d[0] ?? {}) };
      const pct = (ok: number | null, n: number | null) => (n ? Math.round(((ok ?? 0) / n) * 10000) / 100 : null);
      const monRow = monitorRows[0];
      const slo = monRow && monRow.sloTargetPct != null ? await computeSloReport(monRow) : null;
      return {
        results,
        incidents,
        stats: {
          uptime24h: pct(st.ok24, st.n24),
          uptime7d: pct(st.ok7, st.n7),
          avg24h: st.avg24 ?? null,
          p50: st.p50 ?? null,
          p95: st.p95 ?? null,
          p99: st.p99 ?? null,
          p95_7d: st.p95_7d ?? null,
        },
        slo,
        regionStats: regionRows.map((r) => {
          // `results` is newest first, so the first row of a region is its latest
          const last = results.find((x) => x.region === r.region);
          return {
            region: r.region,
            checks24h: r.n,
            uptime24h: pct(r.ok_n, r.n),
            avgLatency24h: r.avg ?? null,
            last: last ? { ok: last.ok, statusCode: last.statusCode, latencyMs: last.latencyMs, error: last.error, checkedAt: last.checkedAt } : null,
          };
        }),
      };
    },
    async monitorSloReport(monitorId, windowDays) {
      const [m] = await db.select().from(schema.monitor).where(eq(schema.monitor.id, monitorId)).limit(1);
      if (!m) return null;
      return computeSloReport(m, windowDays);
    },
    async createMonitor(orgId, projectId, input) {
      return db.transaction(async (tx) => {
        // Serialize monitor creation with operator suspension, which locks this same organization row.
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const { parentMonitorIds, ...monitorValues } = input;
        const parents = parentMonitorIds?.length ? [...new Set(parentMonitorIds)] : monitorValues.dependsOnMonitorId ? [monitorValues.dependsOnMonitorId] : [];
        const [row] = await tx.insert(schema.monitor).values({ ...monitorValues, dependsOnMonitorId: parents[0] ?? null, organizationId: orgId, projectId }).returning();
        if (parents.length > 0) {
          await syncMonitorDependencies(tx, orgId, projectId, row.id, parents);
        }
        return Object.assign(row, { parentMonitorIds: parents });
      });
    },
    async createMonitors(orgId, projectId, inputs) {
      if (!inputs.length) return;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        await tx.insert(schema.monitor).values(inputs.map(({ parentMonitorIds: _pids, ...v }) => ({ ...v, organizationId: orgId, projectId })));
      });
    },
    async importMonitors(orgId, projectId, inputs, options) {
      return db.transaction(async (tx) => {
        // A read-only preview never writes or reserves ids. Executions serialize within a workspace;
        // the unique index remains a second safeguard against duplicate source identities.
        if (!options.preview) {
          await tx.execute(sql`select id from organization where id = ${orgId} for update`);
          const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
          if (suspension.length) throw new WorkspaceSuspendedError();
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"monitor-import:" + orgId}))`);
        }
        const existing = await tx.select({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId, name: schema.monitor.name, target: schema.monitor.target })
          .from(schema.monitor).where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId)));
        const seen = new Map(existing.map((r) => [r.id as string, { name: r.name, target: r.target }]));
        // Normalize legacy rows too, so pre-fix padded identities remain deduplicated.
        const key = (source: string, sourceId: string) => JSON.stringify([source, sourceId.trim()]);
        const known = new Map(existing.map((r) => [key(r.source ?? "montral", r.sourceId ?? r.id), r.id as string | null]));
        const results: ImportResult[] = inputs.map((r) => {
          const k = key(r.source, r.sourceId);
          if (known.has(k)) return { source: r.source, sourceId: r.sourceId, status: "duplicate", monitorId: known.get(k)!, existing: seen.get(known.get(k)!) };
          known.set(k, null);
          return { source: r.source, sourceId: r.sourceId, status: "ready", monitorId: null };
        });
        const requested = results.filter((r) => r.status === "ready").length;
        if (options.maxActive !== null) {
          const [{ n }] = await tx.select({ n: count() }).from(schema.monitor).where(and(eq(schema.monitor.organizationId, orgId), sql`${schema.monitor.status} <> 'paused'`));
          if (requested && n + requested > options.maxActive) return { rows: results, limit: { active: n, max: options.maxActive, requested } };
        }
        if (!options.preview && requested) {
          const pending = inputs.flatMap((r, i) => results[i].status === "ready" ? [(() => { const { parentMonitorIds: _pids, probeCredentialId: _credId, ...rest } = r.input; return { ...rest, organizationId: orgId, projectId, importSource: r.source, importSourceId: r.sourceId }; })()] : []);
          const inserted = await tx.insert(schema.monitor).values(pending)
            .onConflictDoNothing({ target: [schema.monitor.organizationId, schema.monitor.projectId, schema.monitor.importSource, schema.monitor.importSourceId] })
            .returning({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId });
          const created = new Map(inserted.map((r) => [key(r.source!, r.sourceId!), r.id]));
          for (const [k, id] of created) known.set(k, id);
          if (inserted.length !== pending.length) {
            // A writer not taking the import lock may have won the unique-index race.
            const current = await tx.select({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId })
              .from(schema.monitor).where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), isNotNull(schema.monitor.importSource)));
            for (const r of current) known.set(key(r.source!, r.sourceId!), r.id);
          }
          for (const r of results) {
            const k = key(r.source, r.sourceId);
            if (r.status === "ready") r.status = created.has(k) ? "created" : "duplicate";
            r.monitorId = known.get(k) ?? null;
          }
        }
        return { rows: results, limit: null };
      });
    },
    async updateMonitor(orgId, id, scope, patch, options) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [current] = await tx.select().from(schema.monitor)
          .where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId))).for("update");
        if (!current) return null;
        // Only actual changes to measurement or freshness invalidate observation coverage.
        const changedPause = patch.paused !== undefined && patch.paused !== current.paused;
        const { parentMonitorIds: patchParentIds, ...effective } = patch;
        if (patch.paused !== undefined && !changedPause) {
          // The route derives these controls from paused; repeating the current value is not a resume.
          delete effective.status;
          delete effective.nextCheckAt;
        }
        const depsUpdated = patchParentIds !== undefined || patch.dependsOnMonitorId !== undefined;
        let nextParents: string[] | undefined;
        if (depsUpdated) {
          nextParents = patchParentIds !== undefined
            ? [...new Set(patchParentIds)]
            : patch.dependsOnMonitorId ? [patch.dependsOnMonitorId] : [];
          effective.dependsOnMonitorId = nextParents[0] ?? null;
        }
        const measured = ["paused", "target", "method", "requestBody", "expectedStatus", "intervalSec", "timeoutMs", "graceSec", "slowThresholdMs", "regions", "minRegionsFailing", "keyword", "keywordMode", "jsonPath", "jsonExpected", "jsonMatch", "expectedLocation", "expectedHeaderName", "expectedHeaderValue", "maxRedirects", "headers", "wsMessage", "browser", "browserSecrets", "domainExpiryWarnDays", "dnsRecordType", "dnsExpectedValue", "dnsMatchMode", "assertions", "httpChain", "grpcService", "grpcTls", "probeCredentialId"];
        const comparable = (key: string, value: unknown) => JSON.stringify(
          key === "regions" && Array.isArray(value) ? [...value].sort() : value,
          (_name, part) => part && typeof part === "object" && !Array.isArray(part)
            ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part,
        );
        const changed = Object.entries(effective).some(([key, value]) => measured.includes(key)
          && comparable(key, value) !== comparable(key, current[key as keyof typeof current]));
        const resetExpiry = (effective.target !== undefined && effective.target !== current.target) || (effective.domainExpiryWarnDays !== undefined && effective.domainExpiryWarnDays !== current.domainExpiryWarnDays);
        // new secrets invalidate screenshots of runs still in flight with the old ones (see recordBrowserRun)
        const secretsBump = effective.browserSecrets !== undefined ? { browserSecretsVersion: sql`${schema.monitor.browserSecretsVersion} + 1` } : {};
        // paused, resumed, or what is checked changed (interval, journey, target, ...): an old deferral streak or unchecked
        // state says nothing about the monitor as it is now, so a long pause never marks it unchecked at its first deferral
        const resetBrowser = changed ? { deferredSince: null, lastDeferredRunAt: null, uncheckedSince: null, uncheckedNotifiedAt: null } : {};
        const refreshHeartbeatDeadline = options?.refreshHeartbeatDeadline && current.type === "heartbeat"
          ? { nextCheckAt: new Date(Date.now() + ((effective.intervalSec ?? current.intervalSec) + (effective.graceSec ?? current.graceSec)) * 1000) }
          : {};
        const [row] = await tx.update(schema.monitor).set({ ...effective, ...refreshHeartbeatDeadline, ...secretsBump, ...resetBrowser, ...(resetExpiry ? { domainExpiry: null } : {}), ...(changedPause ? { consecutiveSuccesses: 0 } : {}), ...(changed ? { coverageRevision: current.coverageRevision + 1 } : {}) })
          .where(eq(schema.monitor.id, id)).returning();
        if (depsUpdated && nextParents) {
          await syncMonitorDependencies(tx, orgId, current.projectId, id, nextParents);
        }
        if (changed) {
          const at = await coverageTime(tx, id);
          await tx.insert(schema.monitorObservation).values({
            monitorId: id, observedAt: at,
            state: row.paused ? "paused" : "unknown", revision: row.coverageRevision,
          });
        }
        return (await attachParents([row], tx))[0];
      });
    },
    async deleteMonitor(orgId, id, scope) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        await tx.delete(schema.monitor).where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId)));
      });
    },
    async ownedMonitorIds(orgId, ids, scope) {
      if (!ids.length) return [];
      const r = await db
        .select({ id: schema.monitor.id })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.id, ids), inScope(scope, schema.monitor.projectId)));
      return r.map((m) => m.id);
    },
    async monitorByHeartbeatToken(token) {
      const [m] = await db.select().from(schema.monitor).where(eq(schema.monitor.heartbeatToken, token));
      return m ?? null;
    },

    async recordRecoveryProgress(m, ok) {
      // Single CTE executes the conditional update and falls back to reading current state when nothing changed.
      const result = await rows<{ paused: boolean; successes: number; threshold: number }>(
        db.execute(sql`
          with upd as (
            update monitor
            set consecutive_successes = case when ${ok}::boolean then least(consecutive_successes + 1, recovery_threshold) else 0 end
            where id = ${m.id}::uuid
              and paused = false
              and (case when ${ok}::boolean then status = 'down' else consecutive_successes <> 0 end)
            returning paused, consecutive_successes as successes, recovery_threshold as threshold
          )
          select paused, successes, threshold from upd
          union all
          select paused, consecutive_successes as successes, recovery_threshold as threshold
          from monitor where id = ${m.id}::uuid and not exists (select 1 from upd)
          limit 1
        `),
      );
      const cur = result[0];
      return !cur || cur.paused ? null : { successes: Number(cur.successes), ready: Number(cur.successes) >= Number(cur.threshold) };
    },

    async completeRecovery(m, status, consecutiveSlow) {
      return db.transaction(async (tx) => {
        const [org] = await tx.execute<{ id: string }>(sql`select id from organization where id = ${m.organizationId} for key share`);
        if (!org) return null;
        const [suspended] = await tx.execute<{ one: number }>(sql`select 1 as one from workspace_suspension where organization_id = ${m.organizationId} limit 1`);
        if (suspended) return null;
        const [current] = await tx.select().from(schema.monitor).where(eq(schema.monitor.id, m.id)).for("update");
        if (!current || current.organizationId !== m.organizationId || current.paused || current.status !== "down" || current.consecutiveSuccesses < current.recoveryThreshold) return null;
        const at = new Date();
        const resolved = await tx.update(schema.incident)
          .set({ status: "resolved", resolvedAt: at, nextReminderAt: null, nextEscalationAt: null })
          .where(and(eq(schema.incident.monitorId, m.id), isNull(schema.incident.resolvedAt), eq(schema.incident.kind, "outage")))
          .returning();
        let updates: { id: string; incidentId: string }[] = [];
        if (resolved.length) {
          updates = await tx
            .insert(schema.incidentUpdate)
            .values(resolved.map((inc) => ({ incidentId: inc.id, status: "resolved" as const, body: "Checks are passing again." })))
            .returning({ id: schema.incidentUpdate.id, incidentId: schema.incidentUpdate.incidentId });
        }
        await tx.update(schema.monitor).set({ status, consecutiveSlow, statusChangedAt: at }).where(eq(schema.monitor.id, m.id));
        const byIncident = new Map(updates.map((u) => [u.incidentId, u.id]));
        return resolved.map((inc) => ({ ...inc, alertUpdateId: byIncident.get(inc.id) }));
      });
    },

    async recordHeartbeatSuccess(id) {
      const [row] = await db.update(schema.monitor).set({
        // Decide from the locked current row. A later miss must not be overwritten by a delayed ping handler.
        status: sql`case when ${schema.monitor.status} = 'down' then ${schema.monitor.status} else 'up'::monitor_status end`,
        statusChangedAt: sql`case when ${schema.monitor.status} not in ('down', 'up') then now() else ${schema.monitor.statusChangedAt} end`,
        consecutiveSuccesses: sql`least(${schema.monitor.consecutiveSuccesses} + 1, ${schema.monitor.recoveryThreshold})`,
        consecutiveFailures: 0,
        lastCheckedAt: new Date(),
        nextCheckAt: sql`now() + make_interval(secs => ${schema.monitor.intervalSec} + ${schema.monitor.graceSec})`,
      }).where(and(eq(schema.monitor.id, id), eq(schema.monitor.paused, false))).returning();
      return row ?? null;
    },

    // ── checking ───────────────────────────────────────────────────────────────
    claimDue: async (limit) => {
      const list = await db
        .update(schema.monitor)
        // Advance from the scheduled time, so finishing a check late never pushes the next one past a whole cron tick. When
        // that would leave the next run due within NEXT_RUN_MARGIN_SEC of now (a monitor almost a whole interval behind:
        // a scheduler outage, a claim released under backpressure), it restarts from now instead: otherwise a later claim
        // round of the same tick would claim it again (three results within 10 s after a backlog, load run 42956388081).
        // The margin is half a scheduler tick (30 s), not half an interval: a claim never makes the monitor due again within
        // the current tick, and ordinary lateness (up to a tick) still catches up on schedule instead of skipping a run.
        .set({
          runGeneration: sql`${schema.monitor.runGeneration} + 1`,
          nextCheckAt: sql`case when ${schema.monitor.nextCheckAt} + make_interval(secs => ${schema.monitor.intervalSec}) > now() + make_interval(secs => ${NEXT_RUN_MARGIN_SEC})
            then ${schema.monitor.nextCheckAt} + make_interval(secs => ${schema.monitor.intervalSec})
            else now() + make_interval(secs => ${schema.monitor.intervalSec}) end`,
        })
        .where(
          inArray(
            schema.monitor.id,
            // SKIP LOCKED: overlapping cron runs (or several workers) never pick up the same monitor
            sql`(select id from monitor where paused = false and next_check_at <= now()
              and not exists (select 1 from workspace_suspension ws where ws.organization_id = monitor.organization_id)
              order by next_check_at limit ${limit} for update skip locked)`,
          ),
        )
        .returning();
      return attachParents(list);
    },
    async monitorsByIds(ids) {
      // Queued messages may arrive after an operator has suspended the workspace.
      // Never hand suspended monitors to the network-check worker (including legacy messages without a lease token).
      if (!ids.length) return [];
      const list = await db.select().from(schema.monitor)
        .where(and(inArray(schema.monitor.id, ids), notSuspended(schema.monitor.organizationId)));
      return attachParents(list);
    },
    async beginRuns(runs) {
      if (!runs.length) return [];
      for (const { generation } of runs) {
        if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) {
          throw new Error("Invalid run generation");
        }
      }
      if (runs.every((r) => r.generation !== undefined) && new Set(runs.map((r) => r.id)).size === runs.length) {
        const valuesSql = sql.join(
          runs.map(({ id, token, generation }) => sql`(${id}::uuid, ${token.toISOString()}::timestamptz, ${generation!}::int)`),
          sql`, `,
        );
        const won = await rows<{ id: string }>(db.execute(sql`
          update monitor m set
            last_run_token = v.token,
            last_run_generation = v.gen,
            run_started_at = now(),
            run_started_through_generation = m.run_generation
          from (values ${valuesSql}) as v(id, token, gen)
          where m.id = v.id
            and m.last_run_generation < v.gen
            and m.run_generation >= v.gen
            and not (m.checked_through_generation >= v.gen and m.checked_started_at is not null
              and (m.checked_started_at > now() - make_interval(secs => (m.interval_sec / 2.0)::double precision)
                or v.token < now() - make_interval(secs => ${STALE_RUN_SLACK_SEC}::double precision)))
            and not (m.last_run_generation > m.coverage_generation and m.run_started_through_generation >= v.gen
              and m.run_started_at is not null
              and m.run_started_at > now() - make_interval(secs => (m.timeout_ms / 1000.0 + ${RUN_IN_FLIGHT_MARGIN_SEC}::double precision)::double precision))
            and not exists (select 1 from workspace_suspension ws where ws.organization_id = m.organization_id)
          returning m.id
        `));
        return won.map((r) => r.id);
      }
      // Fallback for legacy generationless tokens or duplicate monitor IDs within a single array.
      const started = await Promise.all(
        runs.map(async ({ id, token, generation }) => {
          const newer = generation === undefined
            ? and(eq(schema.monitor.lastRunGeneration, 0), or(isNull(schema.monitor.lastRunToken), sql`${schema.monitor.lastRunToken} < ${token.toISOString()}::timestamptz`))
            : sql`${schema.monitor.lastRunGeneration} < ${generation} and ${schema.monitor.runGeneration} >= ${generation}`;
          const won = await db
            .update(schema.monitor)
            .set({ lastRunToken: token, ...(generation !== undefined ? { lastRunGeneration: generation, runStartedAt: sql`now()`, runStartedThroughGeneration: sql`${schema.monitor.runGeneration}` } : {}) })
            .where(and(eq(schema.monitor.id, id), newer, generation === undefined ? undefined : coalesced(generation, token),
              notSuspended(schema.monitor.organizationId)))
            .returning({ id: schema.monitor.id });
          return won.length ? id : null;
        }),
      );
      return started.filter((id): id is string => id !== null);
    },
    async releaseClaims(runs) {
      await Promise.all(
        runs.map(({ id, token }) =>
          db
            .update(schema.monitor)
            .set({ nextCheckAt: sql`now()` })
            // the stored time has microseconds, the token (a JS date) milliseconds
            .where(and(eq(schema.monitor.id, id), sql`date_trunc('milliseconds', ${schema.monitor.nextCheckAt}) = ${token.toISOString()}::timestamptz`)),
        ),
      );
    },
    recordObservation: (m, result, options) => recordObservation(db, m, result, options),
    recordHeartbeatObservation: (m) =>
      recordHeartbeatObservation(db, m, async (tx) => {
        await tx.insert(schema.checkResult).values({ monitorId: m.id, region: "auto", ok: true });
        await foldIntoRollup(tx, m.id, true, null);
      }),
    timeCoverage: (orgId, monitorId, scope, days, now) => timeCoverage(db, orgId, monitorId, scope, days, now),
    async recordCheck(r) {
      const okInc = r.ok ? 1 : 0;
      const latSum = r.latencyMs ?? 0;
      const latN = r.latencyMs == null ? 0 : 1;
      await db.execute(sql`
        with ins as (
          insert into check_result (monitor_id, region, ok, status_code, latency_ms, dns_ms, connect_ms, tls_ms, ttfb_ms, error)
          values (${r.monitorId}::uuid, ${r.region ?? "auto"}::text, ${r.ok}::boolean, ${r.statusCode ?? null}::int,
            ${r.latencyMs ?? null}::int, ${r.dnsMs ?? null}::int, ${r.connectMs ?? null}::int, ${r.tlsMs ?? null}::int,
            ${r.ttfbMs ?? null}::int, ${r.error ?? null}::text)
          returning checked_at
        ),
        hr as (
          insert into check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
          select ${r.monitorId}::uuid, date_trunc('hour', checked_at), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from ins
          on conflict (monitor_id, bucket) do update set
            total = check_rollup.total + 1,
            ok = check_rollup.ok + excluded.ok,
            latency_sum = check_rollup.latency_sum + excluded.latency_sum,
            latency_n = check_rollup.latency_n + excluded.latency_n
        )
        insert into check_rollup_5m (monitor_id, bucket, total, ok, latency_sum, latency_n)
        select ${r.monitorId}::uuid, date_bin('5 minutes', checked_at, timestamptz '1970-01-01 00:00:00+00'), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from ins
        on conflict (monitor_id, bucket) do update set
          total = check_rollup_5m.total + 1,
          ok = check_rollup_5m.ok + excluded.ok,
          latency_sum = check_rollup_5m.latency_sum + excluded.latency_sum,
          latency_n = check_rollup_5m.latency_n + excluded.latency_n
      `);
    },
    async recordBrowserRun(r) {
      await db.transaction(async (tx) => {
        // a run that typed secrets and started before they changed keeps no screenshot (the purge may already have run)
        let screenshot = r.screenshot && r.screenshot.byteLength <= BROWSER_SCREENSHOT_MAX_BYTES ? r.screenshot : null;
        if (screenshot && r.usedSecrets) {
          const [cur] = await tx.select({ v: schema.monitor.browserSecretsVersion }).from(schema.monitor).where(eq(schema.monitor.id, r.monitorId)).for("share");
          if (!cur || cur.v !== (r.secretsVersion ?? -1)) screenshot = null;
        }
        await tx.insert(schema.browserCheckRun).values({
          monitorId: r.monitorId, ok: r.ok, failedStep: r.failedStep, error: r.error, durationMs: Math.max(0, Math.round(r.durationMs)),
          steps: r.steps.slice(0, 32).map((s) => ({ action: String(s.action).slice(0, 32), ms: Math.max(0, Math.round(s.ms)), ok: !!s.ok })),
          blockedRequests: r.blockedRequests, peakRssMb: r.peakRssMb, cpuMs: r.cpuMs, kind: r.kind ?? "run", usedSecrets: r.usedSecrets ?? false,
          screenshot,
        });
        // bounded per monitor: the newest runs only, and screenshots only on the newest few of those
        // real runs and runs that did not happen are kept separately: deferrals and runtime errors never push real
        // runs (and their screenshots) out of the history
        await tx.execute(sql`delete from browser_check_run where monitor_id = ${r.monitorId} and kind = 'run' and id not in (
          select id from browser_check_run where monitor_id = ${r.monitorId} and kind = 'run' order by created_at desc, id desc limit ${BROWSER_RUNS_KEPT})`);
        await tx.execute(sql`delete from browser_check_run where monitor_id = ${r.monitorId} and kind <> 'run' and id not in (
          select id from browser_check_run where monitor_id = ${r.monitorId} and kind <> 'run' order by created_at desc, id desc limit ${BROWSER_NOT_RUN_KEPT})`);
        await tx.execute(sql`update browser_check_run set screenshot = null where monitor_id = ${r.monitorId} and screenshot is not null and id not in (
          select id from browser_check_run where monitor_id = ${r.monitorId} and screenshot is not null order by created_at desc, id desc limit ${BROWSER_SCREENSHOTS_KEPT})`);
      });
    },
    async listBrowserRuns(monitorId, limit) {
      const rows = await db.select({
        id: schema.browserCheckRun.id, monitorId: schema.browserCheckRun.monitorId, createdAt: schema.browserCheckRun.createdAt, ok: schema.browserCheckRun.ok,
        failedStep: schema.browserCheckRun.failedStep, error: schema.browserCheckRun.error, durationMs: schema.browserCheckRun.durationMs, steps: schema.browserCheckRun.steps,
        blockedRequests: schema.browserCheckRun.blockedRequests, peakRssMb: schema.browserCheckRun.peakRssMb, cpuMs: schema.browserCheckRun.cpuMs, kind: schema.browserCheckRun.kind, usedSecrets: schema.browserCheckRun.usedSecrets,
        hasScreenshot: sql<boolean>`${schema.browserCheckRun.screenshot} is not null`,
      }).from(schema.browserCheckRun).where(eq(schema.browserCheckRun.monitorId, monitorId)).orderBy(desc(schema.browserCheckRun.createdAt), desc(schema.browserCheckRun.id)).limit(Math.min(Math.max(limit, 1), BROWSER_RUNS_KEPT));
      return rows;
    },
    recentBrowserRunKinds: (monitorId, limit) =>
      db.select({ kind: schema.browserCheckRun.kind, createdAt: schema.browserCheckRun.createdAt }).from(schema.browserCheckRun)
        .where(eq(schema.browserCheckRun.monitorId, monitorId)).orderBy(desc(schema.browserCheckRun.createdAt), desc(schema.browserCheckRun.id)).limit(Math.min(Math.max(limit, 1), BROWSER_RUNS_KEPT)),
    async pendingUncheckedDigests() {
      const found = await rows<{ organization_id: string; id: string; name: string; project_id: string | null; type: MonitorType; reason: string | null }>(db.execute(sql`
        select m.organization_id, m.id, m.name, m.project_id, m.type,
          case when m.type = 'browser' then
            (select r.error from browser_check_run r where r.monitor_id = m.id order by r.created_at desc, r.id desc limit 1)
          else 'Scheduled check deferred because workspace plan information was unavailable'
          end as reason
        from monitor m
        where m.paused = false and m.unchecked_since is not null and m.unchecked_notified_at is null
          and not exists (select 1 from workspace_suspension ws where ws.organization_id = m.organization_id)
        order by m.organization_id, m.name limit 1000`));
      const byOrg = new Map<string, { id: string; name: string; projectId: string | null; reason: string | null; type: MonitorType }[]>();
      for (const r of found) (byOrg.get(r.organization_id) ?? byOrg.set(r.organization_id, []).get(r.organization_id)!).push({ id: r.id, name: r.name, projectId: r.project_id, reason: r.reason, type: r.type });
      return [...byOrg].map(([organizationId, monitors]) => ({ organizationId, monitors }));
    },
    async noteBrowserDeferral(monitorId, intervalSec, reason) {
      return db.transaction(async (tx) => {
        const [m] = await tx.update(schema.monitor)
          .set({ deferredSince: sql`coalesce(${schema.monitor.deferredSince}, now())` })
          .where(eq(schema.monitor.id, monitorId))
          .returning({ deferredSince: schema.monitor.deferredSince, lastDeferredRunAt: schema.monitor.lastDeferredRunAt });
        if (!m?.deferredSince) return { deferredSince: new Date() };
        // one visible 'deferred' run per interval, however often the check is retried
        const due = !m.lastDeferredRunAt || Date.now() - m.lastDeferredRunAt.getTime() >= intervalSec * 1000;
        if (due) {
          await tx.insert(schema.browserCheckRun).values({ monitorId, ok: false, kind: "deferred", error: reason.slice(0, 200), durationMs: 0, steps: [] });
          await tx.update(schema.monitor).set({ lastDeferredRunAt: new Date() }).where(eq(schema.monitor.id, monitorId));
          await tx.execute(sql`delete from browser_check_run where monitor_id = ${monitorId} and kind <> 'run' and id not in (
            select id from browser_check_run where monitor_id = ${monitorId} and kind <> 'run' order by created_at desc, id desc limit ${BROWSER_NOT_RUN_KEPT})`);
        }
        return { deferredSince: m.deferredSince };
      });
    },
    async noteCheckDeferral(monitorId) {
      const [m] = await db.update(schema.monitor).set({ deferredSince: sql`coalesce(${schema.monitor.deferredSince}, now())` })
        .where(eq(schema.monitor.id, monitorId)).returning({ deferredSince: schema.monitor.deferredSince });
      return { deferredSince: m?.deferredSince ?? new Date() };
    },
    async clearBrowserDeferral(monitorId) {
      await db.update(schema.monitor).set({ deferredSince: null, lastDeferredRunAt: null }).where(and(eq(schema.monitor.id, monitorId), isNotNull(schema.monitor.deferredSince)));
    },
    async markUncheckedNotified(monitorIds) {
      if (!monitorIds.length) return;
      await db.update(schema.monitor).set({ uncheckedNotifiedAt: new Date() }).where(and(inArray(schema.monitor.id, monitorIds), isNotNull(schema.monitor.uncheckedSince)));
    },
    async browserRunScreenshot(monitorId, runId) {
      const [row] = await db.select({ screenshot: schema.browserCheckRun.screenshot, usedSecrets: schema.browserCheckRun.usedSecrets }).from(schema.browserCheckRun)
        .where(and(eq(schema.browserCheckRun.id, runId), eq(schema.browserCheckRun.monitorId, monitorId)));
      return row?.screenshot ? { png: row.screenshot, usedSecrets: row.usedSecrets } : null;
    },
    async purgeSecretScreenshots(monitorId) {
      await db.update(schema.browserCheckRun).set({ screenshot: null })
        .where(and(eq(schema.browserCheckRun.monitorId, monitorId), eq(schema.browserCheckRun.usedSecrets, true), isNotNull(schema.browserCheckRun.screenshot)));
    },
    async markUnchecked(monitorId) {
      const rows = await db.update(schema.monitor).set({ uncheckedSince: new Date() })
        .where(and(eq(schema.monitor.id, monitorId), isNull(schema.monitor.uncheckedSince))).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async clearUnchecked(monitorId) {
      await db.update(schema.monitor).set({ uncheckedSince: null, uncheckedNotifiedAt: null }).where(and(eq(schema.monitor.id, monitorId), isNotNull(schema.monitor.uncheckedSince)));
    },
    async managerEmails(orgId) {
      const rows = await db.select({ email: schema.user.email }).from(schema.member).innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(and(eq(schema.member.organizationId, orgId), inArray(schema.member.role, ["owner", "admin"])));
      return [...new Set(rows.map((r) => r.email).filter(Boolean))];
    },
    async probeRegionStates() {
      const rows = await db.select().from(schema.probeRegionState).orderBy(asc(schema.probeRegionState.region));
      return rows.map((r) => ({
        region: r.region, enabled: r.enabled, drained: r.drained, drainedAt: r.drainedAt, drainedBy: r.drainedBy, drainNote: r.drainNote,
        lastUndrainedAt: r.lastUndrainedAt, lastUndrainedBy: r.lastUndrainedBy,
        lastAnswerAt: r.lastAnswerAt, lastUnreachableAt: r.lastUnreachableAt, lastUnreachableReason: r.lastUnreachableReason, unreachableSince: r.unreachableSince,
      }));
    },
    async noteProbeHealth(region, answered, reason) {
      const t = schema.probeRegionState;
      // One atomic statement, so concurrent writers from several processes cannot interleave: the row is updated only
      // when its last health write is a minute old, or 10 seconds old when this write flips the state. A drain does
      // not touch these columns, so it does not hold health writes back.
      const lastWrite = sql`coalesce(greatest(${t.lastAnswerAt}, ${t.lastUnreachableAt}), '-infinity'::timestamptz)`;
      const flips = answered ? sql`${t.unreachableSince} is not null` : sql`${t.unreachableSince} is null`;
      const due = sql`${lastWrite} < now() - interval '1 minute' or (${flips} and ${lastWrite} < now() - interval '10 seconds')`;
      if (answered) {
        await db.insert(t).values({ region, lastAnswerAt: sql`now()`, updatedAt: sql`now()` })
          .onConflictDoUpdate({ target: t.region, set: { lastAnswerAt: sql`now()`, unreachableSince: null, updatedAt: sql`now()` }, setWhere: due });
        return;
      }
      const why = (reason ?? "Probe unreachable").slice(0, 120);
      await db.insert(t).values({ region, lastUnreachableAt: sql`now()`, lastUnreachableReason: why, unreachableSince: sql`now()`, updatedAt: sql`now()` })
        .onConflictDoUpdate({ target: t.region, set: { lastUnreachableAt: sql`now()`, lastUnreachableReason: why, unreachableSince: sql`coalesce(${t.unreachableSince}, now())`, updatedAt: sql`now()` }, setWhere: due });
    },
    async setProbeRegionDrain(region, drain) {
      const t = schema.probeRegionState;
      const now = new Date();
      const set = drain.drained
        ? { drained: true, drainedAt: now, drainedBy: drain.by, drainNote: drain.note, updatedAt: now }
        : { drained: false, drainedAt: null, drainedBy: null, drainNote: null,
            lastUndrainedBy: drain.by, lastUndrainedAt: drain.by ? now : null, updatedAt: now };
      // Platform audit and the live drain flag must commit together: no unlogged
      // operator action can change scheduling and no phantom audit on failure.
      await db.transaction(async (tx) => {
        await tx.insert(t).values({ region, ...set }).onConflictDoUpdate({ target: t.region, set });
        if (drain.by) {
          await tx.insert(schema.probeRegionDrainEvent).values({
            region, action: drain.drained ? "drain" : "undrain",
            operatorId: drain.by, note: drain.drained ? drain.note : null,
          });
        }
      });
    },
    async setProbeRegionEnabled(region, enabled, operatorId, configurationFingerprint) {
      const t = schema.probeRegionState;
      return db.transaction(async (tx) => {
        // Serialize first-time state creation and transitions for a region, even when no health row exists yet.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${region}, 0))`);
        await tx.insert(t).values({ region }).onConflictDoNothing();
        const [current] = await tx.select({ enabled: t.enabled }).from(t).where(eq(t.region, region)).for("update");
        if (!current) throw new Error("Probe lifecycle row disappeared");
        if (current.enabled === enabled) return { changed: false, enabled, validationRequired: false };
        if (enabled) {
          const [lastValidation] = await tx.select({
            outcome: schema.probeRegionValidationEvent.outcome,
            configurationFingerprint: schema.probeRegionValidationEvent.configurationFingerprint,
            fresh: sql<boolean>`${schema.probeRegionValidationEvent.createdAt} >= now() - interval '5 minutes'`,
          })
            .from(schema.probeRegionValidationEvent).where(eq(schema.probeRegionValidationEvent.region, region))
            .orderBy(desc(schema.probeRegionValidationEvent.id)).limit(1);
          if (!lastValidation || lastValidation.outcome !== "validated" || !lastValidation.fresh
            || !configurationFingerprint || lastValidation.configurationFingerprint !== configurationFingerprint) {
            return { changed: false, enabled: false, validationRequired: true };
          }
        }
        await tx.update(t).set({ enabled, updatedAt: new Date() }).where(eq(t.region, region));
        await tx.insert(schema.probeRegionLifecycleEvent).values({ region, action: enabled ? "activate" : "deactivate", operatorId });
        return { changed: true, enabled, validationRequired: false };
      });
    },
    async probeRegionDrainEvents(region, limit) {
      const t = schema.probeRegionDrainEvent;
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const records = await db.select().from(t).where(eq(t.region, region)).orderBy(desc(t.id)).limit(safeLimit);
      return records.map((r): ProbeRegionDrainEvent => ({
        id: r.id, region: r.region, action: r.action as ProbeRegionDrainEvent["action"],
        operatorId: r.operatorId, note: r.note, createdAt: r.createdAt,
      }));
    },
    async recordProbeRegionValidation(region, outcome, operatorId, configurationFingerprint) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${region}, 0))`);
        await tx.insert(schema.probeRegionValidationEvent).values({ region, outcome, operatorId, configurationFingerprint });
      });
    },
    async probeRegionValidationEvents(region, limit) {
      const t = schema.probeRegionValidationEvent;
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const records = await db.select().from(t).where(eq(t.region, region)).orderBy(desc(t.id)).limit(safeLimit);
      return records.map((r): ProbeRegionValidationEvent => ({
        id: r.id, region: r.region,
        outcome: r.outcome as ProbeRegionValidationEvent["outcome"],
        operatorId: r.operatorId, createdAt: r.createdAt,
      }));
    },
    async probeRegionLifecycleEvents(region, limit) {
      const t = schema.probeRegionLifecycleEvent;
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const records = await db.select().from(t).where(eq(t.region, region)).orderBy(desc(t.id)).limit(safeLimit);
      return records.map((r): ProbeRegionLifecycleEvent => ({
        id: r.id, region: r.region, action: r.action as ProbeRegionLifecycleEvent["action"], operatorId: r.operatorId, createdAt: r.createdAt,
      }));
    },
    async listManagedProbeRegistrations(limit, afterRegion) {
      const t = schema.managedProbeRegistration;
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const rows = await db.select().from(t).where(afterRegion ? gt(t.region, afterRegion) : undefined).orderBy(asc(t.region)).limit(safeLimit + 1);
      const hasMore = rows.length > safeLimit;
      const page = hasMore ? rows.slice(0, safeLimit) : rows;
      return { registrations: page.map((r): ManagedProbeRegistration => ({
        region: r.region, displayName: r.displayName, endpointUrl: r.endpointUrl,
        state: r.state as ManagedProbeRegistrationState, createdBy: r.createdBy, updatedBy: r.updatedBy,
        createdAt: r.createdAt, updatedAt: r.updatedAt,
      })), nextCursor: hasMore ? page.at(-1)?.region ?? null : null };
    },
    async createManagedProbeRegistration(input) {
      const t = schema.managedProbeRegistration;
      return db.transaction(async (tx) => {
        // Serialize same-region creates on every API replica. The primary key and endpoint unique index also fence races.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [regionConflict] = await tx.select({ region: t.region }).from(t).where(eq(t.region, input.region)).for("update");
        if (regionConflict) return { created: false as const, conflict: "region" as const };
        const [endpointConflict] = await tx.select({ region: t.region }).from(t).where(eq(t.endpointUrl, input.endpointUrl)).for("update");
        if (endpointConflict) return { created: false as const, conflict: "endpoint" as const };
        const [row] = await tx.insert(t).values({
          region: input.region, displayName: input.displayName, endpointUrl: input.endpointUrl,
          state: "registered", createdBy: input.createdBy, updatedBy: input.createdBy,
        }).onConflictDoNothing().returning();
        if (!row) {
          const [existingRegion] = await tx.select({ region: t.region }).from(t).where(eq(t.region, input.region));
          return { created: false as const, conflict: existingRegion ? "region" as const : "endpoint" as const };
        }
        await tx.insert(schema.managedProbeRegistrationEvent).values({ region: input.region, action: "register", operatorId: input.createdBy });
        return {
          created: true as const,
          registration: {
            region: row.region, displayName: row.displayName, endpointUrl: row.endpointUrl,
            state: row.state as ManagedProbeRegistrationState, createdBy: row.createdBy, updatedBy: row.updatedBy,
            createdAt: row.createdAt, updatedAt: row.updatedAt,
          },
        };
      });
    },
    async transitionManagedProbeRegistration(region, state, operatorId) {
      const t = schema.managedProbeRegistration;
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + region}, 0))`);
        const [current] = await tx.select().from(t).where(eq(t.region, region)).for("update");
        if (!current) return { outcome: "missing" as const };
        const currentState = current.state as ManagedProbeRegistrationState;
        if (currentState === state) {
          return { outcome: "unchanged" as const, registration: {
            region: current.region, displayName: current.displayName, endpointUrl: current.endpointUrl,
            state: currentState, createdBy: current.createdBy, updatedBy: current.updatedBy,
            createdAt: current.createdAt, updatedAt: current.updatedAt,
          } };
        }
        const valid = currentState !== "revoked" && (
          state === "revoked" || (currentState === "registered" && state === "suspended") || (currentState === "suspended" && state === "registered")
        );
        if (!valid) return { outcome: "invalid_transition" as const, current: currentState };
        const action = state === "revoked" ? "revoke" : state === "suspended" ? "suspend" : "restore";
        const [updated] = await tx.update(t).set({ state, updatedBy: operatorId, updatedAt: new Date() }).where(eq(t.region, region)).returning();
        await tx.insert(schema.managedProbeRegistrationEvent).values({ region, action, operatorId });
        const invalidated = await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "revoked" })
          .where(and(eq(schema.managedProbeEnrollmentGrant.region, region), eq(schema.managedProbeEnrollmentGrant.state, "issued")))
          .returning({ id: schema.managedProbeEnrollmentGrant.id, versionId: schema.managedProbeEnrollmentGrant.versionId });
        if (invalidated.length) await tx.insert(schema.managedProbeEnrollmentGrantEvent).values(invalidated.map((grant) => ({
          grantId: grant.id, region, versionId: grant.versionId, action: "revoke", actorId: operatorId,
        })));
        await tx.update(schema.managedProbeActivationGrant).set({ state: "revoked" }).where(and(
          eq(schema.managedProbeActivationGrant.region, region),
          eq(schema.managedProbeActivationGrant.state, "issued"),
        ));
        if (state === "revoked") {
          const revokedCredentials = await tx.update(schema.managedProbeCredential)
            .set({ state: "revoked", revokedBy: operatorId, revokedAt: new Date() })
            .where(and(
              eq(schema.managedProbeCredential.region, region),
              inArray(schema.managedProbeCredential.state, ["prepared", "verified", "active", "retiring"]),
            ))
            .returning({ versionId: schema.managedProbeCredential.versionId });
          if (revokedCredentials.length) {
            await tx.insert(schema.managedProbeCredentialEvent).values(revokedCredentials.map((cred) => ({
              region, versionId: cred.versionId, action: "revoke", operatorId,
            })));
          }
          await tx.insert(schema.managedProbeRevocationOutbox).values({
            id: randomUUID(), region, versionId: null, state: "pending", createdBy: operatorId,
          });
        }
        return { outcome: "changed" as const, registration: {
          region: updated.region, displayName: updated.displayName, endpointUrl: updated.endpointUrl,
          state: updated.state as ManagedProbeRegistrationState, createdBy: updated.createdBy, updatedBy: updated.updatedBy,
          createdAt: updated.createdAt, updatedAt: updated.updatedAt,
        } };
      });
    },
    async managedProbeRegistrationEvents(region, limit) {
      const t = schema.managedProbeRegistrationEvent;
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const records = await db.select().from(t).where(eq(t.region, region)).orderBy(desc(t.id)).limit(safeLimit);
      return records.map((r): ManagedProbeRegistrationEvent => ({
        id: r.id, region: r.region, action: r.action as ManagedProbeRegistrationEvent["action"], operatorId: r.operatorId, createdAt: r.createdAt,
      }));
    },
    async prepareManagedProbeCredential(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [registration] = await tx.select({ state: schema.managedProbeRegistration.state })
          .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        if (!registration) return "missing_registration" as const;
        if (registration.state !== "registered") return "registration_inactive" as const;
        const inserted = await tx.insert(schema.managedProbeCredential).values({
          region: input.region, versionId: input.versionId, formatVersion: input.formatVersion,
          algorithm: input.algorithm, keyVersion: input.keyVersion, nonce: input.nonce,
          ciphertext: input.ciphertext, createdBy: input.operatorId,
        }).onConflictDoNothing().returning({ region: schema.managedProbeCredential.region });
        if (!inserted.length) {
          const [sameVersion] = await tx.select({ versionId: schema.managedProbeCredential.versionId })
            .from(schema.managedProbeCredential)
            .where(and(eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, input.versionId)));
          return sameVersion ? "credential_exists" as const : "prepared_credential_exists" as const;
        }
        await tx.insert(schema.managedProbeCredentialEvent).values({
          region: input.region, versionId: input.versionId, action: "prepare", operatorId: input.operatorId,
        });
        return "prepared" as const;
      });
    },
    async preparedManagedProbeCredentialEnvelope(region, versionId) {
      const credential = schema.managedProbeCredential;
      const registration = schema.managedProbeRegistration;
      const [row] = await db.select({
        region: credential.region,
        versionId: credential.versionId,
        formatVersion: credential.formatVersion,
        algorithm: credential.algorithm,
        keyVersion: credential.keyVersion,
        nonce: credential.nonce,
        ciphertext: credential.ciphertext,
      }).from(credential).innerJoin(registration, eq(registration.region, credential.region)).where(and(
        eq(credential.region, region),
        eq(credential.versionId, versionId),
        eq(credential.state, "prepared"),
        eq(registration.state, "registered"),
      )).limit(1);
      if (!row) return null;
      if (row.formatVersion !== 1 || row.algorithm !== "A256GCM") throw new Error("Unsupported managed probe credential envelope");
      return {
        region: row.region,
        versionId: row.versionId,
        formatVersion: 1,
        algorithm: "A256GCM",
        keyVersion: row.keyVersion,
        nonce: new Uint8Array(row.nonce),
        ciphertext: new Uint8Array(row.ciphertext),
      } satisfies PreparedManagedProbeCredentialEnvelope;
    },
    async verifiedManagedProbeCredentialEnvelope(region, versionId) {
      const credential = schema.managedProbeCredential;
      const registration = schema.managedProbeRegistration;
      const [row] = await db.select({
        region: credential.region,
        versionId: credential.versionId,
        formatVersion: credential.formatVersion,
        algorithm: credential.algorithm,
        keyVersion: credential.keyVersion,
        nonce: credential.nonce,
        ciphertext: credential.ciphertext,
      }).from(credential).innerJoin(registration, eq(registration.region, credential.region)).where(and(
        eq(credential.region, region),
        eq(credential.versionId, versionId),
        eq(credential.state, "verified"),
        eq(registration.state, "registered"),
        or(isNull(credential.expiresAt), gt(credential.expiresAt, sql`clock_timestamp()`)),
      )).limit(1);
      if (!row) return null;
      if (row.formatVersion !== 1 || row.algorithm !== "A256GCM") throw new Error("Unsupported managed probe credential envelope");
      return {
        region: row.region,
        versionId: row.versionId,
        formatVersion: 1,
        algorithm: "A256GCM",
        keyVersion: row.keyVersion,
        nonce: new Uint8Array(row.nonce),
        ciphertext: new Uint8Array(row.ciphertext),
      } satisfies PreparedManagedProbeCredentialEnvelope;
    },
    async revokeManagedProbeCredential(region, versionId, operatorId) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + region}, 0))`);
        const [credential] = await tx.select().from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, region), eq(schema.managedProbeCredential.versionId, versionId),
        )).for("update");
        if (!credential) return "missing" as const;
        if (credential.state === "revoked") return "already_revoked" as const;
        await tx.update(schema.managedProbeCredential).set({ state: "revoked", revokedBy: operatorId, revokedAt: new Date() }).where(and(
          eq(schema.managedProbeCredential.region, region), eq(schema.managedProbeCredential.versionId, versionId),
        ));
        await tx.insert(schema.managedProbeCredentialEvent).values({ region, versionId, action: "revoke", operatorId });
        const invalidated = await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "revoked" }).where(and(
          eq(schema.managedProbeEnrollmentGrant.region, region), eq(schema.managedProbeEnrollmentGrant.versionId, versionId),
          eq(schema.managedProbeEnrollmentGrant.state, "issued"),
        )).returning({ id: schema.managedProbeEnrollmentGrant.id });
        if (invalidated.length) await tx.insert(schema.managedProbeEnrollmentGrantEvent).values(invalidated.map((grant) => ({
          grantId: grant.id, region, versionId: versionId, action: "revoke", actorId: operatorId,
        })));
        await tx.update(schema.managedProbeActivationGrant).set({ state: "revoked" }).where(and(
          eq(schema.managedProbeActivationGrant.region, region),
          eq(schema.managedProbeActivationGrant.versionId, versionId),
          eq(schema.managedProbeActivationGrant.state, "issued"),
        ));
        await tx.insert(schema.managedProbeRevocationOutbox).values({
          id: randomUUID(), region, versionId, state: "pending", createdBy: operatorId,
        });
        return "revoked" as const;
      });
    },
    async managedProbeCredentialEvents(region, limit) {
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const records = await db.select().from(schema.managedProbeCredentialEvent)
        .where(eq(schema.managedProbeCredentialEvent.region, region))
        .orderBy(desc(schema.managedProbeCredentialEvent.id)).limit(safeLimit);
      return records.map((r): ManagedProbeCredentialEvent => ({
        id: r.id, region: r.region, versionId: r.versionId,
        action: r.action as ManagedProbeCredentialEvent["action"], operatorId: r.operatorId, createdAt: r.createdAt,
      }));
    },
    async issueManagedProbeEnrollmentGrant(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const expiresAt = input.expiresAt.toISOString();
        const [expiry] = await rows<{ valid: boolean }>(tx.execute(sql`
          select (${expiresAt}::timestamptz > clock_timestamp()
            and ${expiresAt}::timestamptz <= clock_timestamp() + interval '5 minutes') as valid`));
        if (!expiry?.valid || input.tokenDigest.byteLength !== 32 || input.nonceDigest.byteLength !== 32) return "invalid_expiry" as const;
        const [registration] = await tx.select().from(schema.managedProbeRegistration)
          .where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        if (!registration) return "missing_registration" as const;
        if (registration.state !== "registered") return "registration_inactive" as const;
        if (registration.endpointUrl !== input.endpointUrl) return "endpoint_mismatch" as const;
        const [credential] = await tx.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, input.versionId),
        )).for("update");
        if (!credential || credential.state !== "prepared") return "credential_unavailable" as const;
        const expired = await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "expired" }).where(and(
          eq(schema.managedProbeEnrollmentGrant.region, input.region), eq(schema.managedProbeEnrollmentGrant.state, "issued"),
          lte(schema.managedProbeEnrollmentGrant.expiresAt, sql`clock_timestamp()`),
        )).returning({ id: schema.managedProbeEnrollmentGrant.id, versionId: schema.managedProbeEnrollmentGrant.versionId });
        if (expired.length) await tx.insert(schema.managedProbeEnrollmentGrantEvent).values(expired.map((grant) => ({
          grantId: grant.id, region: input.region, versionId: grant.versionId, action: "expire", actorId: "system",
        })));
        const [pending] = await tx.select({ id: schema.managedProbeEnrollmentGrant.id }).from(schema.managedProbeEnrollmentGrant)
          .where(and(eq(schema.managedProbeEnrollmentGrant.region, input.region), eq(schema.managedProbeEnrollmentGrant.state, "issued"))).limit(1);
        if (pending) return "pending_grant_exists" as const;
        await tx.insert(schema.managedProbeEnrollmentGrant).values({
          id: input.id, region: input.region, versionId: input.versionId, endpointUrl: input.endpointUrl,
          tokenDigest: input.tokenDigest, nonceDigest: input.nonceDigest, signedEnvelope: input.signedEnvelope,
          expiresAt: input.expiresAt, createdBy: input.operatorId,
        });
        await tx.insert(schema.managedProbeEnrollmentGrantEvent).values({
          grantId: input.id, region: input.region, versionId: input.versionId, action: "issue", actorId: input.operatorId,
        });
        return "issued" as const;
      });
    },
    async managedProbeEnrollmentGrantForDelivery(id, region) {
      const [grant] = await db.select().from(schema.managedProbeEnrollmentGrant).where(and(
        eq(schema.managedProbeEnrollmentGrant.id, id), eq(schema.managedProbeEnrollmentGrant.region, region),
      )).limit(1);
      if (!grant || grant.state !== "issued" || grant.expiresAt.getTime() <= Date.now() || !grant.signedEnvelope) return null;
      const [registration] = await db.select({ state: schema.managedProbeRegistration.state, endpointUrl: schema.managedProbeRegistration.endpointUrl })
        .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, region)).limit(1);
      const [credential] = await db.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
        eq(schema.managedProbeCredential.region, region), eq(schema.managedProbeCredential.versionId, grant.versionId),
      )).limit(1);
      if (!registration || registration.state !== "registered" || registration.endpointUrl !== grant.endpointUrl || credential?.state !== "prepared") return null;
      return {
        id: grant.id, region: grant.region, versionId: grant.versionId, endpointUrl: grant.endpointUrl,
        signedEnvelope: grant.signedEnvelope, expiresAt: grant.expiresAt, state: grant.state as "issued",
      };
    },
    async managedProbeIssuedEnrollmentGrantForDelivery(region) {
      const [grant] = await db.select().from(schema.managedProbeEnrollmentGrant).where(and(
        eq(schema.managedProbeEnrollmentGrant.region, region), eq(schema.managedProbeEnrollmentGrant.state, "issued"),
        gt(schema.managedProbeEnrollmentGrant.expiresAt, sql`clock_timestamp()`),
      )).limit(1);
      if (!grant || !grant.signedEnvelope) return null;
      const [registration] = await db.select({ state: schema.managedProbeRegistration.state, endpointUrl: schema.managedProbeRegistration.endpointUrl })
        .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, region)).limit(1);
      const [credential] = await db.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
        eq(schema.managedProbeCredential.region, region), eq(schema.managedProbeCredential.versionId, grant.versionId),
      )).limit(1);
      if (!registration || registration.state !== "registered" || registration.endpointUrl !== grant.endpointUrl || credential?.state !== "prepared") return null;
      return {
        id: grant.id, region: grant.region, versionId: grant.versionId, endpointUrl: grant.endpointUrl,
        signedEnvelope: grant.signedEnvelope, expiresAt: grant.expiresAt, state: "issued" as const,
      };
    },
    async managedProbeRegistrationForEnrollment(region) {
      const [registration] = await db.select({
        region: schema.managedProbeRegistration.region,
        endpointUrl: schema.managedProbeRegistration.endpointUrl,
        state: schema.managedProbeRegistration.state,
      }).from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, region)).limit(1);
      if (!registration || registration.state !== "registered") return null;
      return { region: registration.region, endpointUrl: registration.endpointUrl };
    },
    async managedProbeCredentialState(region, versionId) {
      const [credential] = await db.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
        eq(schema.managedProbeCredential.region, region), eq(schema.managedProbeCredential.versionId, versionId),
      )).limit(1);
      return credential && ["prepared", "verified", "active", "retiring", "revoked"].includes(credential.state)
        ? credential.state as ManagedProbeCredentialState
        : null;
    },
    async managedProbeEnrollmentCredentialVersion(region) {
      const [credential] = await db.select({ versionId: schema.managedProbeCredential.versionId, state: schema.managedProbeCredential.state })
        .from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, region), inArray(schema.managedProbeCredential.state, ["prepared", "verified"]),
        )).orderBy(desc(schema.managedProbeCredential.createdAt)).limit(1);
      if (!credential || (credential.state !== "prepared" && credential.state !== "verified")) return null;
      return { versionId: credential.versionId, state: credential.state };
    },
    async managedProbeActiveCredentialVersion(region) {
      const [registration] = await db.select({ state: schema.managedProbeRegistration.state })
        .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, region)).limit(1);
      if (!registration || registration.state !== "registered") return null;
      const [credential] = await db.select({
        versionId: schema.managedProbeCredential.versionId,
        state: schema.managedProbeCredential.state,
        activatedAt: schema.managedProbeCredential.activatedAt,
        retiringUntil: schema.managedProbeCredential.retiringUntil,
        expiresAt: schema.managedProbeCredential.expiresAt,
      }).from(schema.managedProbeCredential).where(and(
        eq(schema.managedProbeCredential.region, region),
        inArray(schema.managedProbeCredential.state, ["active", "retiring"]),
        or(isNull(schema.managedProbeCredential.expiresAt), gt(schema.managedProbeCredential.expiresAt, sql`clock_timestamp()`)),
        or(
          eq(schema.managedProbeCredential.state, "active"),
          gt(schema.managedProbeCredential.retiringUntil, sql`clock_timestamp()`),
        ),
      )).orderBy(asc(sql`case when ${schema.managedProbeCredential.state} = 'active' then 0 else 1 end`), desc(schema.managedProbeCredential.activatedAt)).limit(1);
      if (!credential || !credential.activatedAt || (credential.state !== "active" && credential.state !== "retiring")) return null;
      return {
        versionId: credential.versionId,
        state: credential.state,
        activatedAt: credential.activatedAt,
        retiringUntil: credential.retiringUntil ?? null,
        expiresAt: credential.expiresAt ?? null,
      };
    },
    async issueOrReuseManagedProbeActivationGrant(input) {
      if (!Number.isSafeInteger(input.overlapMs) || input.overlapMs < 0 || input.overlapMs > 15 * 60 * 1000) {
        return { status: "invalid_overlap" as const };
      }
      if (!Number.isFinite(input.expiresAt.getTime()) ||
          (input.credentialExpiresAt !== null && !Number.isFinite(input.credentialExpiresAt.getTime()))) {
        return { status: "invalid_expiry" as const };
      }
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [grantExpiry] = await rows<{ valid: boolean }>(tx.execute(sql`
          select (${input.expiresAt.toISOString()}::timestamptz > clock_timestamp()
            and ${input.expiresAt.toISOString()}::timestamptz <= clock_timestamp() + interval '5 minutes') as valid`));
        if (!grantExpiry?.valid) return { status: "invalid_expiry" as const };
        if (input.credentialExpiresAt !== null) {
          const [credExpiry] = await rows<{ valid: boolean }>(tx.execute(sql`
            select (${input.credentialExpiresAt.toISOString()}::timestamptz > clock_timestamp()) as valid`));
          if (!credExpiry?.valid) return { status: "invalid_expiry" as const };
        }
        const [registration] = await tx.select({
          state: schema.managedProbeRegistration.state,
          endpointUrl: schema.managedProbeRegistration.endpointUrl,
        }).from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        if (!registration || registration.state !== "registered" || registration.endpointUrl !== input.endpointUrl) {
          return { status: "unavailable" as const };
        }
        const [target] = await tx.select().from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region),
          eq(schema.managedProbeCredential.versionId, input.versionId),
        )).for("update");
        if (!target) return { status: "unavailable" as const };
        if (target.state === "active") {
          return { status: "already_active" as const, activatedAt: target.activatedAt!, expiresAt: target.expiresAt ?? null };
        }
        if (target.state !== "verified") return { status: "unavailable" as const };

        await tx.update(schema.managedProbeActivationGrant).set({ state: "expired" }).where(and(
          eq(schema.managedProbeActivationGrant.region, input.region),
          eq(schema.managedProbeActivationGrant.state, "issued"),
          lte(schema.managedProbeActivationGrant.expiresAt, sql`clock_timestamp()`),
        ));
        const [existing] = await tx.select().from(schema.managedProbeActivationGrant).where(and(
          eq(schema.managedProbeActivationGrant.region, input.region),
          eq(schema.managedProbeActivationGrant.state, "issued"),
        )).for("update");
        if (existing) {
          if (existing.versionId === input.versionId && existing.endpointUrl === input.endpointUrl) {
            return {
              status: "reused" as const,
              grant: {
                id: existing.id,
                region: existing.region,
                versionId: existing.versionId,
                endpointUrl: existing.endpointUrl,
                retirePreviousVersionId: existing.retirePreviousVersionId ?? null,
                overlapMs: existing.overlapMs,
                credentialExpiresAt: existing.credentialExpiresAt ?? null,
                signedEnvelope: existing.signedEnvelope,
                expiresAt: existing.expiresAt,
                state: "issued",
              } satisfies ManagedProbeActivationGrantDelivery,
            };
          }
          await tx.update(schema.managedProbeActivationGrant).set({ state: "revoked" }).where(
            eq(schema.managedProbeActivationGrant.id, existing.id),
          );
        }

        const [inserted] = await tx.insert(schema.managedProbeActivationGrant).values({
          id: input.id,
          region: input.region,
          versionId: input.versionId,
          endpointUrl: input.endpointUrl,
          retirePreviousVersionId: input.retirePreviousVersionId,
          overlapMs: input.overlapMs,
          credentialExpiresAt: input.credentialExpiresAt,
          signedEnvelope: input.signedEnvelope,
          expiresAt: input.expiresAt,
          createdBy: input.operatorId,
        }).returning();
        return {
          status: "issued" as const,
          grant: {
            id: inserted.id,
            region: inserted.region,
            versionId: inserted.versionId,
            endpointUrl: inserted.endpointUrl,
            retirePreviousVersionId: inserted.retirePreviousVersionId ?? null,
            overlapMs: inserted.overlapMs,
            credentialExpiresAt: inserted.credentialExpiresAt ?? null,
            signedEnvelope: inserted.signedEnvelope,
            expiresAt: inserted.expiresAt,
            state: "issued",
          } satisfies ManagedProbeActivationGrantDelivery,
        };
      });
    },
    async activateManagedProbeCredential(input) {
      const overlapMs = input.overlapMs ?? 0;
      if (!Number.isSafeInteger(overlapMs) || overlapMs < 0 || overlapMs > 15 * 60 * 1000) {
        return { outcome: "invalid_overlap" as const };
      }
      if (input.expiresAt !== undefined && input.expiresAt !== null && !Number.isFinite(input.expiresAt.getTime())) {
        return { outcome: "invalid_expiry" as const };
      }
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        if (input.expiresAt) {
          const [expiryOk] = await rows<{ valid: boolean }>(tx.execute(sql`select (${input.expiresAt.toISOString()}::timestamptz > clock_timestamp()) as valid`));
          if (!expiryOk?.valid) return { outcome: "invalid_expiry" as const };
        }
        const [registration] = await tx.select({ state: schema.managedProbeRegistration.state })
          .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        if (!registration || registration.state !== "registered") return { outcome: "unavailable" as const };

        const [target] = await tx.select().from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region),
          eq(schema.managedProbeCredential.versionId, input.versionId),
        )).for("update");
        if (!target) return { outcome: "unavailable" as const };
        if (target.state === "active") {
          return { outcome: "already_active" as const, activatedAt: target.activatedAt!, expiresAt: target.expiresAt ?? null };
        }
        if (target.state !== "verified") return { outcome: "unavailable" as const };

        // Retire/expire any existing retiring credential first so the partial unique index stays satisfied.
        const existingRetiring = await tx.select({
          versionId: schema.managedProbeCredential.versionId,
          retiringUntil: schema.managedProbeCredential.retiringUntil,
        }).from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region),
          eq(schema.managedProbeCredential.state, "retiring"),
        )).for("update");
        for (const ret of existingRetiring) {
          const [clockRow] = await rows<{ expired: boolean }>(tx.execute(sql`select (${ret.retiringUntil?.toISOString() ?? null}::timestamptz <= clock_timestamp()) as expired`));
          await tx.update(schema.managedProbeCredential).set({
            state: "revoked", revokedBy: input.operatorId, revokedAt: sql`clock_timestamp()`,
          }).where(and(eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, ret.versionId)));
          await tx.insert(schema.managedProbeCredentialEvent).values({
            region: input.region, versionId: ret.versionId, action: clockRow?.expired ? "expire" : "revoke", operatorId: input.operatorId,
          });
          if (!clockRow?.expired) {
            await tx.insert(schema.managedProbeRevocationOutbox).values({
              id: randomUUID(), region: input.region, versionId: ret.versionId, state: "pending", createdBy: input.operatorId,
            });
          }
        }

        // Expire any already-past-expiry active credential cleanly instead of granting overlap.
        const expiredActives = await tx.select({ versionId: schema.managedProbeCredential.versionId })
          .from(schema.managedProbeCredential).where(and(
            eq(schema.managedProbeCredential.region, input.region),
            eq(schema.managedProbeCredential.state, "active"),
            isNotNull(schema.managedProbeCredential.expiresAt),
            lte(schema.managedProbeCredential.expiresAt, sql`clock_timestamp()`),
          )).for("update");
        for (const exp of expiredActives) {
          await tx.update(schema.managedProbeCredential).set({
            state: "revoked", revokedBy: input.operatorId, revokedAt: sql`clock_timestamp()`,
          }).where(and(eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, exp.versionId)));
          await tx.insert(schema.managedProbeCredentialEvent).values({
            region: input.region, versionId: exp.versionId, action: "expire", operatorId: input.operatorId,
          });
        }

        let previousVersionId: string | null = null;
        let previousState: "retiring" | "revoked" | null = null;
        let previousRetiringUntil: Date | null = null;
        const [currentActive] = await tx.select({ versionId: schema.managedProbeCredential.versionId })
          .from(schema.managedProbeCredential).where(and(
            eq(schema.managedProbeCredential.region, input.region),
            eq(schema.managedProbeCredential.state, "active"),
          )).for("update");
        if (currentActive) {
          previousVersionId = currentActive.versionId;
          if (overlapMs > 0) {
            const [retired] = await tx.update(schema.managedProbeCredential).set({
              state: "retiring",
              retiringUntil: sql`clock_timestamp() + (${overlapMs}::bigint * interval '1 millisecond')`,
            }).where(and(
              eq(schema.managedProbeCredential.region, input.region),
              eq(schema.managedProbeCredential.versionId, currentActive.versionId),
            )).returning({ retiringUntil: schema.managedProbeCredential.retiringUntil });
            await tx.insert(schema.managedProbeCredentialEvent).values({
              region: input.region, versionId: currentActive.versionId, action: "retire", operatorId: input.operatorId,
            });
            previousState = "retiring";
            previousRetiringUntil = retired.retiringUntil ?? null;
          } else {
            await tx.update(schema.managedProbeCredential).set({
              state: "revoked", revokedBy: input.operatorId, revokedAt: sql`clock_timestamp()`,
            }).where(and(
              eq(schema.managedProbeCredential.region, input.region),
              eq(schema.managedProbeCredential.versionId, currentActive.versionId),
            ));
            await tx.insert(schema.managedProbeCredentialEvent).values({
              region: input.region, versionId: currentActive.versionId, action: "revoke", operatorId: input.operatorId,
            });
            await tx.insert(schema.managedProbeRevocationOutbox).values({
              id: randomUUID(), region: input.region, versionId: currentActive.versionId, state: "pending", createdBy: input.operatorId,
            });
            previousState = "revoked";
          }
        }

        const [activated] = await tx.update(schema.managedProbeCredential).set({
          state: "active",
          activatedAt: sql`clock_timestamp()`,
          activatedBy: input.operatorId,
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        }).where(and(
          eq(schema.managedProbeCredential.region, input.region),
          eq(schema.managedProbeCredential.versionId, input.versionId),
        )).returning({
          activatedAt: schema.managedProbeCredential.activatedAt,
          expiresAt: schema.managedProbeCredential.expiresAt,
        });
        await tx.insert(schema.managedProbeCredentialEvent).values({
          region: input.region, versionId: input.versionId, action: "activate", operatorId: input.operatorId,
        });
        if (input.commandId) {
          await tx.update(schema.managedProbeActivationGrant).set({
            state: "consumed",
            consumedAt: sql`clock_timestamp()`,
          }).where(and(
            eq(schema.managedProbeActivationGrant.id, input.commandId),
            eq(schema.managedProbeActivationGrant.region, input.region),
            eq(schema.managedProbeActivationGrant.versionId, input.versionId),
            eq(schema.managedProbeActivationGrant.state, "issued"),
          ));
        }
        await tx.update(schema.managedProbeActivationGrant).set({ state: "revoked" }).where(and(
          eq(schema.managedProbeActivationGrant.region, input.region),
          eq(schema.managedProbeActivationGrant.state, "issued"),
        ));
        return {
          outcome: "activated" as const,
          previousVersionId,
          previousState,
          previousRetiringUntil,
          activatedAt: activated.activatedAt!,
          expiresAt: activated.expiresAt ?? null,
        };
      });
    },
    async activeManagedProbeCredentialEnvelope(region) {
      const credential = schema.managedProbeCredential;
      const registration = schema.managedProbeRegistration;
      const [row] = await db.select({
        region: credential.region,
        versionId: credential.versionId,
        formatVersion: credential.formatVersion,
        algorithm: credential.algorithm,
        keyVersion: credential.keyVersion,
        nonce: credential.nonce,
        ciphertext: credential.ciphertext,
        endpointUrl: registration.endpointUrl,
        expiresAt: credential.expiresAt,
      }).from(credential).innerJoin(registration, eq(registration.region, credential.region)).where(and(
        eq(credential.region, region),
        eq(credential.state, "active"),
        eq(registration.state, "registered"),
        or(isNull(credential.expiresAt), gt(credential.expiresAt, sql`clock_timestamp()`)),
      )).limit(1);
      if (!row) return null;
      if (row.formatVersion !== 1 || row.algorithm !== "A256GCM") throw new Error("Unsupported managed probe credential envelope");
      return {
        region: row.region,
        versionId: row.versionId,
        formatVersion: 1,
        algorithm: "A256GCM",
        keyVersion: row.keyVersion,
        nonce: new Uint8Array(row.nonce),
        ciphertext: new Uint8Array(row.ciphertext),
        endpointUrl: row.endpointUrl,
        expiresAt: row.expiresAt ?? null,
      } satisfies ActiveManagedProbeCredentialEnvelope;
    },
    async activeManagedProbeRegions() {
      const credential = schema.managedProbeCredential;
      const registration = schema.managedProbeRegistration;
      const records = await db.select({
        id: registration.region,
        name: registration.displayName,
        expiresAt: credential.expiresAt,
      }).from(credential).innerJoin(registration, eq(registration.region, credential.region)).where(and(
        eq(credential.state, "active"),
        eq(registration.state, "registered"),
        or(isNull(credential.expiresAt), gt(credential.expiresAt, sql`clock_timestamp()`)),
      )).orderBy(asc(registration.region));
      return records.map((row): ActiveManagedProbeRegion => ({
        id: row.id,
        name: row.name,
        expiresAt: row.expiresAt ?? null,
      }));
    },
    async expireManagedProbeCredentials(actorId = "system:expiry-sweeper") {
      const safeActor = actorId.trim().slice(0, 200) || "system:expiry-sweeper";
      const credential = schema.managedProbeCredential;
      const candidates = await db.select({
        region: credential.region,
        versionId: credential.versionId,
      }).from(credential).where(or(
        and(eq(credential.state, "active"), isNotNull(credential.expiresAt), lte(credential.expiresAt, sql`clock_timestamp()`)),
        and(eq(credential.state, "retiring"), or(
          and(isNotNull(credential.expiresAt), lte(credential.expiresAt, sql`clock_timestamp()`)),
          and(isNotNull(credential.retiringUntil), lte(credential.retiringUntil, sql`clock_timestamp()`)),
        )),
      )).orderBy(asc(credential.region), asc(credential.versionId)).limit(100);
      if (!candidates.length) return 0;

      const byRegion = new Map<string, string[]>();
      for (const c of candidates) {
        const list = byRegion.get(c.region) ?? [];
        list.push(c.versionId);
        byRegion.set(c.region, list);
      }

      return db.transaction(async (tx) => {
        let expiredCount = 0;
        for (const [region, versionIds] of [...byRegion.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + region}, 0))`);
          const dueRows = await tx.select({
            versionId: credential.versionId,
          }).from(credential).where(and(
            eq(credential.region, region),
            inArray(credential.versionId, versionIds),
            or(
              and(eq(credential.state, "active"), isNotNull(credential.expiresAt), lte(credential.expiresAt, sql`clock_timestamp()`)),
              and(eq(credential.state, "retiring"), or(
                and(isNotNull(credential.expiresAt), lte(credential.expiresAt, sql`clock_timestamp()`)),
                and(isNotNull(credential.retiringUntil), lte(credential.retiringUntil, sql`clock_timestamp()`)),
              )),
            ),
          )).for("update");
          for (const row of dueRows) {
            await tx.update(credential).set({
              state: "revoked",
              revokedBy: safeActor,
              revokedAt: sql`clock_timestamp()`,
            }).where(and(eq(credential.region, region), eq(credential.versionId, row.versionId)));
            await tx.insert(schema.managedProbeCredentialEvent).values({
              region, versionId: row.versionId, action: "expire", operatorId: safeActor,
            });
            expiredCount++;
          }
        }
        return expiredCount;
      });
    },
    async listManagedProbeCredentialsForRewrap(belowKeyVersion, limit = 100, after, regions) {
      if (!Number.isSafeInteger(belowKeyVersion) || belowKeyVersion < 2) return [];
      if (regions && !regions.length) return [];
      const safeLimit = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 100));
      const credential = schema.managedProbeCredential;
      const records = await db.select({
        region: credential.region,
        versionId: credential.versionId,
        state: credential.state,
        formatVersion: credential.formatVersion,
        algorithm: credential.algorithm,
        keyVersion: credential.keyVersion,
        nonce: credential.nonce,
        ciphertext: credential.ciphertext,
      }).from(credential).where(and(
        inArray(credential.state, ["prepared", "verified", "active", "retiring"]),
        lt(credential.keyVersion, belowKeyVersion),
        ...(regions ? [inArray(credential.region, regions)] : []),
        ...(after
          ? [sql`(${credential.keyVersion}, ${credential.region}, ${credential.versionId}) > (${after.keyVersion}::int, ${after.region}::text, ${after.versionId}::uuid)`]
          : []),
      )).orderBy(asc(credential.keyVersion), asc(credential.region), asc(credential.versionId)).limit(safeLimit);
      return records.map((row): ManagedProbeCredentialRewrapRow => {
        if (row.formatVersion !== 1 || row.algorithm !== "A256GCM") {
          throw new Error("Unsupported managed probe credential envelope");
        }
        return {
          region: row.region,
          versionId: row.versionId,
          state: row.state as ManagedProbeCredentialRewrapRow["state"],
          formatVersion: 1,
          algorithm: "A256GCM",
          keyVersion: row.keyVersion,
          nonce: new Uint8Array(row.nonce),
          ciphertext: new Uint8Array(row.ciphertext),
        };
      });
    },
    async rewrapManagedProbeCredentialEnvelope(input) {
      if (!Number.isSafeInteger(input.fromKeyVersion) || !Number.isSafeInteger(input.toKeyVersion) || input.toKeyVersion <= input.fromKeyVersion) {
        return "stale" as const;
      }
      const safeActor = input.operatorId.trim().slice(0, 200) || "system:kek-rewrap";
      const credential = schema.managedProbeCredential;
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [existing] = await tx.select({
          state: credential.state,
          keyVersion: credential.keyVersion,
        }).from(credential).where(and(
          eq(credential.region, input.region),
          eq(credential.versionId, input.versionId),
        )).for("update");
        if (!existing) return "missing" as const;
        if (existing.state === "revoked" || existing.keyVersion !== input.fromKeyVersion) {
          return "stale" as const;
        }
        await tx.update(credential).set({
          keyVersion: input.toKeyVersion,
          nonce: input.nonce,
          ciphertext: input.ciphertext,
        }).where(and(
          eq(credential.region, input.region),
          eq(credential.versionId, input.versionId),
          eq(credential.keyVersion, input.fromKeyVersion),
        ));
        await tx.insert(schema.managedProbeCredentialEvent).values({
          region: input.region,
          versionId: input.versionId,
          action: "rewrap",
          operatorId: safeActor,
        });
        return "rewrapped" as const;
      });
    },
    async pendingManagedProbeRevocations(region, limit = 50) {
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const o = schema.managedProbeRevocationOutbox;
      const r = schema.managedProbeRegistration;
      const records = await db.select({
        id: o.id,
        region: o.region,
        versionId: o.versionId,
        endpointUrl: r.endpointUrl,
        state: o.state,
        createdBy: o.createdBy,
        createdAt: o.createdAt,
        attempts: o.attempts,
      }).from(o).innerJoin(r, eq(r.region, o.region)).where(and(
        eq(o.state, "pending"),
        ...(region ? [eq(o.region, region)] : []),
      )).orderBy(asc(o.createdAt)).limit(safeLimit);
      return records.map((entry): ManagedProbeRevocationOutboxEntry => ({
        ...entry,
        state: entry.state as "pending" | "acked",
      }));
    },
    async recordManagedProbeRevocationAttempt(outboxId) {
      await db.update(schema.managedProbeRevocationOutbox).set({
        attempts: sql`${schema.managedProbeRevocationOutbox.attempts} + 1`,
        lastAttemptAt: sql`clock_timestamp()`,
      }).where(and(
        eq(schema.managedProbeRevocationOutbox.id, outboxId),
        eq(schema.managedProbeRevocationOutbox.state, "pending"),
      ));
    },
    async ackManagedProbeRevocation(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [entry] = await tx.select().from(schema.managedProbeRevocationOutbox).where(and(
          eq(schema.managedProbeRevocationOutbox.id, input.outboxId),
          eq(schema.managedProbeRevocationOutbox.region, input.region),
        )).for("update");
        if (!entry || entry.versionId !== input.versionId) return "unavailable" as const;
        if (entry.state === "acked") return "acked" as const;
        await tx.update(schema.managedProbeRevocationOutbox).set({
          state: "acked", ackedAt: sql`clock_timestamp()`, ackedBy: input.actorId,
        }).where(eq(schema.managedProbeRevocationOutbox.id, input.outboxId));
        const ackedRows = await tx.update(schema.managedProbeCredential).set({
          probeRevocationAckedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(schema.managedProbeCredential.region, input.region),
          eq(schema.managedProbeCredential.state, "revoked"),
          isNull(schema.managedProbeCredential.probeRevocationAckedAt),
          ...(input.versionId ? [eq(schema.managedProbeCredential.versionId, input.versionId)] : []),
        )).returning({ versionId: schema.managedProbeCredential.versionId });
        if (ackedRows.length) {
          await tx.insert(schema.managedProbeCredentialEvent).values(ackedRows.map((row) => ({
            region: input.region, versionId: row.versionId, action: "revoke_ack", operatorId: input.actorId,
          })));
        }
        return "acked" as const;
      });
    },
    async consumeManagedProbeEnrollmentGrantById(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [grant] = await tx.select().from(schema.managedProbeEnrollmentGrant).where(and(
          eq(schema.managedProbeEnrollmentGrant.id, input.id), eq(schema.managedProbeEnrollmentGrant.region, input.region),
        )).for("update");
        if (!grant || grant.versionId !== input.versionId || grant.endpointUrl !== input.endpointUrl ||
            grant.nonceDigest.byteLength !== input.nonceDigest.byteLength || !timingSafeEqual(grant.nonceDigest, input.nonceDigest) || grant.state !== "issued") {
          return "unavailable" as const;
        }
        const [registration] = await tx.select({ state: schema.managedProbeRegistration.state, endpointUrl: schema.managedProbeRegistration.endpointUrl })
          .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        const [credential] = await tx.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, input.versionId),
        )).for("update");
        if (!registration || registration.state !== "registered" || registration.endpointUrl !== input.endpointUrl || !credential || credential.state !== "prepared") {
          return "unavailable" as const;
        }
        const [consumed] = await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "consumed", consumedAt: sql`clock_timestamp()` })
          .where(and(eq(schema.managedProbeEnrollmentGrant.id, grant.id), eq(schema.managedProbeEnrollmentGrant.state, "issued"), gt(schema.managedProbeEnrollmentGrant.expiresAt, sql`clock_timestamp()`)))
          .returning({ id: schema.managedProbeEnrollmentGrant.id });
        if (!consumed) {
          await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "expired" }).where(and(
            eq(schema.managedProbeEnrollmentGrant.id, grant.id), eq(schema.managedProbeEnrollmentGrant.state, "issued"),
          ));
          await tx.insert(schema.managedProbeEnrollmentGrantEvent).values({
            grantId: grant.id, region: input.region, versionId: grant.versionId, action: "expire", actorId: "system",
          });
          return "unavailable" as const;
        }
        const [verified] = await tx.update(schema.managedProbeCredential).set({ state: "verified" }).where(and(
          eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, input.versionId),
          eq(schema.managedProbeCredential.state, "prepared"),
        )).returning({ versionId: schema.managedProbeCredential.versionId });
        if (!verified) throw new Error("Managed probe credential state changed during enrollment settlement");
        await tx.insert(schema.managedProbeCredentialEvent).values({
          region: input.region, versionId: grant.versionId, action: "verify", operatorId: input.actorId,
        });
        await tx.insert(schema.managedProbeEnrollmentGrantEvent).values({
          grantId: grant.id, region: input.region, versionId: grant.versionId, action: "consume", actorId: input.actorId,
        });
        return "consumed" as const;
      });
    },
    async consumeManagedProbeEnrollmentGrant(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed-probe-registration:" + input.region}, 0))`);
        const [grant] = await tx.select().from(schema.managedProbeEnrollmentGrant)
          .where(and(
            eq(schema.managedProbeEnrollmentGrant.tokenDigest, input.tokenDigest),
            eq(schema.managedProbeEnrollmentGrant.region, input.region),
          )).for("update");
        if (!grant || grant.region !== input.region || grant.versionId !== input.versionId || grant.endpointUrl !== input.endpointUrl ||
            grant.nonceDigest.byteLength !== input.nonceDigest.byteLength ||
            !timingSafeEqual(grant.nonceDigest, input.nonceDigest) || grant.state !== "issued") {
          return "unavailable" as const;
        }
        const [registration] = await tx.select({ state: schema.managedProbeRegistration.state, endpointUrl: schema.managedProbeRegistration.endpointUrl })
          .from(schema.managedProbeRegistration).where(eq(schema.managedProbeRegistration.region, input.region)).for("update");
        const [credential] = await tx.select({ state: schema.managedProbeCredential.state }).from(schema.managedProbeCredential).where(and(
          eq(schema.managedProbeCredential.region, input.region), eq(schema.managedProbeCredential.versionId, input.versionId),
        )).for("update");
        if (!registration || registration.state !== "registered" || registration.endpointUrl !== input.endpointUrl || !credential || credential.state !== "prepared") {
          return "unavailable" as const;
        }
        const [consumed] = await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "consumed", consumedAt: sql`clock_timestamp()` })
          .where(and(eq(schema.managedProbeEnrollmentGrant.id, grant.id), eq(schema.managedProbeEnrollmentGrant.state, "issued"), gt(schema.managedProbeEnrollmentGrant.expiresAt, sql`clock_timestamp()`)))
          .returning({ id: schema.managedProbeEnrollmentGrant.id });
        if (!consumed) {
          await tx.update(schema.managedProbeEnrollmentGrant).set({ state: "expired" }).where(and(
            eq(schema.managedProbeEnrollmentGrant.id, grant.id), eq(schema.managedProbeEnrollmentGrant.state, "issued"),
          ));
          await tx.insert(schema.managedProbeEnrollmentGrantEvent).values({
            grantId: grant.id, region: input.region, versionId: input.versionId, action: "expire", actorId: "system",
          });
          return "unavailable" as const;
        }
        await tx.insert(schema.managedProbeEnrollmentGrantEvent).values({
          grantId: grant.id, region: input.region, versionId: input.versionId, action: "consume", actorId: input.actorId,
        });
        return "consumed" as const;
      });
    },
    async managedProbeEnrollmentGrantEvents(region, limit) {
      const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
      const events = await db.select().from(schema.managedProbeEnrollmentGrantEvent)
        .where(eq(schema.managedProbeEnrollmentGrantEvent.region, region))
        .orderBy(desc(schema.managedProbeEnrollmentGrantEvent.id)).limit(safeLimit);
      return events.map((event): ManagedProbeEnrollmentGrantEvent => ({
        id: event.id, grantId: event.grantId, region: event.region, versionId: event.versionId,
        action: event.action as ManagedProbeEnrollmentGrantEvent["action"], actorId: event.actorId, createdAt: event.createdAt,
      }));
    },
    async monitorsPerRegion() {
      const counted = await rows<{ region: string; n: number }>(db.execute(sql`select r as region, count(*)::int as n from monitor, unnest(monitor.regions) as r where monitor.paused = false group by r`));
      return Object.fromEntries(counted.map((r) => [r.region, Number(r.n)]));
    },
    async recordRegionResults(monitorId, results, summary) {
      if (!results.length) return;
      const valuesSql = sql.join(
        results.map((r) => sql`(${monitorId}::uuid, ${r.region}::text, ${r.ok}::boolean, ${r.statusCode ?? null}::int, ${r.latencyMs ?? null}::int, ${r.dnsMs ?? null}::int, ${r.connectMs ?? null}::int, ${r.tlsMs ?? null}::int, ${r.ttfbMs ?? null}::int, ${r.error ?? null}::text)`),
        sql`, `,
      );
      const okInc = summary.ok ? 1 : 0;
      const latSum = summary.latencyMs ?? 0;
      const latN = summary.latencyMs == null ? 0 : 1;
      await db.execute(sql`
        with ins as (
          insert into check_result (monitor_id, region, ok, status_code, latency_ms, dns_ms, connect_ms, tls_ms, ttfb_ms, error)
          values ${valuesSql}
          returning checked_at
        ),
        run_ts as (select min(checked_at) as checked_at from ins),
        hr as (
          insert into check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
          select ${monitorId}::uuid, date_trunc('hour', checked_at), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from run_ts
          on conflict (monitor_id, bucket) do update set
            total = check_rollup.total + 1,
            ok = check_rollup.ok + excluded.ok,
            latency_sum = check_rollup.latency_sum + excluded.latency_sum,
            latency_n = check_rollup.latency_n + excluded.latency_n
        )
        insert into check_rollup_5m (monitor_id, bucket, total, ok, latency_sum, latency_n)
        select ${monitorId}::uuid, date_bin('5 minutes', checked_at, timestamptz '1970-01-01 00:00:00+00'), 1, ${okInc}::int, ${latSum}::bigint, ${latN}::int from run_ts
        on conflict (monitor_id, bucket) do update set
          total = check_rollup_5m.total + 1,
          ok = check_rollup_5m.ok + excluded.ok,
          latency_sum = check_rollup_5m.latency_sum + excluded.latency_sum,
          latency_n = check_rollup_5m.latency_n + excluded.latency_n
      `);
    },
    async acceptDomainExpiry(snapshot, expiry) {
      // Conditional UPDATE is atomic with target/threshold edits and their metadata invalidation.
      const rows = await db.update(schema.monitor).set({ domainExpiry: expiry }).where(and(
        eq(schema.monitor.id, snapshot.id), eq(schema.monitor.type, "domain"), eq(schema.monitor.paused, false),
        eq(schema.monitor.target, snapshot.target), eq(schema.monitor.domainExpiryWarnDays, snapshot.domainExpiryWarnDays ?? 30),
      )).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async setMonitorState(id, state) {
      // a changed status starts a new streak
      const changed = state.status ? { statusChangedAt: sql`case when ${schema.monitor.status} is distinct from ${state.status} then now() else ${schema.monitor.statusChangedAt} end` } : {};
      await db.update(schema.monitor).set({ ...state, ...changed }).where(eq(schema.monitor.id, id));
    },
    async underMaintenance(m) {
      const now = new Date();
      const [w] = await db
        .select({ id: schema.maintenanceWindow.id })
        .from(schema.maintenanceWindow)
        .where(
          and(
            eq(schema.maintenanceWindow.organizationId, m.organizationId),
            // a window belongs to one project (null = the whole workspace); it never reaches another project's monitors
            m.projectId ? or(isNull(schema.maintenanceWindow.projectId), eq(schema.maintenanceWindow.projectId, m.projectId)) : isNull(schema.maintenanceWindow.projectId),
            lte(schema.maintenanceWindow.startsAt, now),
            gte(schema.maintenanceWindow.endsAt, now),
            or(sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${m.id} = any(${schema.maintenanceWindow.monitorIds})`),
          ),
        )
        .limit(1);
      return !!w;
    },
    async purgeExpired() {
      const purgeBatched = async (tx: Pick<Db, "execute">, step: (batchSize: number) => SQL) => {
        for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
          const deleted = await rows<{ one: number }>(tx.execute(step(PURGE_BATCH_SIZE)));
          if (deleted.length < PURGE_BATCH_SIZE) break;
        }
      };
      await db.transaction(async (tx) => {
        const [{ locked }] = await rows<{ locked: boolean }>(tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtextextended('montral:purge-expired', 0)) as locked`,
        ));
        if (!locked) return;

        // Keep one predecessor per monitor as the boundary anchor, including resume/unknown fences.
        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select old.ctid from monitor_observation old
            where old.observed_at < now() - interval '35 days'
              and exists (select 1 from monitor_observation newer where newer.monitor_id = old.monitor_id
                and newer.observed_at < now() - interval '35 days'
                and (newer.observed_at, newer.id) > (old.observed_at, old.id))
            limit ${limit}
          )
          delete from monitor_observation t using victim v where t.ctid = v.ctid returning 1 as one`);

        await tx.delete(schema.rdapCache).where(lte(schema.rdapCache.expiresAt, new Date(Date.now() - 7 * 864e5)));

        // Raw check results, 5m rollups, hourly rollups, rate limits, alert log, and resolved incidents in bounded ctid batches.
        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select r.ctid from check_result r join monitor m on m.id = r.monitor_id
            where r.checked_at < now() - make_interval(days => coalesce((select s.check_retention_days from workspace_setting s where s.organization_id = m.organization_id), ${DEFAULT_CHECK_RETENTION_DAYS}))
            limit ${limit}
          )
          delete from check_result r using victim v where r.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select ctid from browser_check_run where created_at <= now() - make_interval(days => ${BROWSER_RUN_RETENTION_DAYS}) limit ${limit}
          )
          delete from browser_check_run b using victim v where b.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select ctid from check_rollup_5m where bucket <= now() - make_interval(days => ${ROLLUP_5M_RETENTION_DAYS}) limit ${limit}
          )
          delete from check_rollup_5m u using victim v where u.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select ctid from check_rollup where bucket <= now() - make_interval(days => ${ROLLUP_RETENTION_DAYS}) limit ${limit}
          )
          delete from check_rollup u using victim v where u.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select ctid from rate_limit where window_start < now() - interval '1 day' limit ${limit}
          )
          delete from rate_limit r using victim v where r.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select d.ctid from alert_delivery d
            where d.created_at < now() - make_interval(days => coalesce((select s.alert_log_retention_days from workspace_setting s where s.organization_id = d.organization_id), ${DEFAULT_ALERT_LOG_DAYS}))
            limit ${limit}
          )
          delete from alert_delivery d using victim v where d.ctid = v.ctid returning 1 as one`);

        await purgeBatched(tx, (limit) => sql`
          with victim as (
            select i.ctid from incident i
            where i.resolved_at is not null
              and i.status = 'resolved'
              and i.resolved_at < now() - make_interval(days => coalesce((select s.incident_retention_days from workspace_setting s where s.organization_id = i.organization_id), ${DEFAULT_INCIDENT_RETENTION_DAYS}))
            limit ${limit}
          )
          delete from incident i using victim v where i.ctid = v.ctid returning 1 as one`);

        await tx.delete(schema.pushDevice).where(lte(schema.pushDevice.lastSeenAt, new Date(Date.now() - PUSH_DEVICE_STALE_DAYS * 864e5)));
      });
    },
    async pruneAuditEvents(olderThanDays, options = {}) {
      if (!Number.isInteger(olderThanDays) || olderThanDays < 30) throw new Error("audit retention must be at least 30 days");
      const batch = options.batch ?? AUDIT_PRUNE_BATCH;
      const maxBatches = options.maxBatches ?? AUDIT_PRUNE_MAX_BATCHES;
      // the only path that may delete audit rows: the append-only trigger lets this function's cutoff through. Each call
      // is its own short statement of at most `batch` rows; whatever is left over waits for the next run.
      let removed = 0;
      for (let i = 0; i < maxBatches; i++) {
        const rows = await db.execute<{ removed: number }>(sql`select montral_prune_audit(make_interval(days => ${olderThanDays}), ${batch}::int) as removed`);
        const n = Number((rows as unknown as { removed: number }[])[0]?.removed ?? 0);
        removed += n;
        if (n < batch) break;
      }
      return removed;
    },
    async withinLimit(key, limit, windowSec) {
      const t = schema.rateLimit;
      const expired = sql`${t.windowStart} < now() - make_interval(secs => ${windowSec})`;
      const [row] = await db
        .insert(t)
        .values({ key, count: 1 })
        .onConflictDoUpdate({
          target: t.key,
          set: {
            count: sql`case when ${expired} then 1 else ${t.count} + 1 end`,
            windowStart: sql`case when ${expired} then now() else ${t.windowStart} end`,
          },
        })
        .returning({ count: t.count });
      // opportunistic cleanup keeps the table small without a separate job
      if (Math.random() < 0.01) await db.delete(t).where(sql`${t.windowStart} < now() - interval '1 day'`).catch(() => {});
      return row.count <= limit;
    },

    // ── incidents ──────────────────────────────────────────────────────────────
    async listIncidents(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const r = await db
        .select({ i: schema.incident, monitorName: schema.monitor.name })
        .from(schema.incident)
        .leftJoin(schema.monitor, eq(schema.monitor.id, schema.incident.monitorId))
        // an incident belongs to the project that numbered it; one without (it predates numbering) falls back to its monitor
        .where(and(eq(schema.incident.organizationId, orgId), or(inArray(schema.incident.projectId, ids), and(isNull(schema.incident.projectId), or(inArray(schema.monitor.projectId, ids), isNull(schema.incident.monitorId))))))
        .orderBy(desc(schema.incident.startedAt))
        .limit(100);
      return r.map((x) => ({ ...x.i, monitorName: x.monitorName }));
    },
    async incidentVisible(orgId, id, scope) {
      if (!scope) return true;
      const [row] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .leftJoin(schema.monitor, eq(schema.monitor.id, schema.incident.monitorId))
        .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId), or(inArray(schema.incident.projectId, scope), and(isNull(schema.incident.projectId), or(inArray(schema.monitor.projectId, scope), isNull(schema.incident.monitorId))))));
      return !!row;
    },
    async incidentDetail(orgId, id) {
      const [inc] = await db.select().from(schema.incident).where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)));
      if (!inc) return null;
      const [updates, monitor, assignee, checks] = await Promise.all([
        db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, inc.id)).orderBy(asc(schema.incidentUpdate.createdAt)),
        inc.monitorId
          ? db.select({ id: schema.monitor.id, name: schema.monitor.name, status: schema.monitor.status, target: schema.monitor.target, type: schema.monitor.type })
              .from(schema.monitor).where(eq(schema.monitor.id, inc.monitorId)).then((r) => r[0] ?? null)
          : null,
        inc.assigneeId
          ? db.select({ name: schema.user.name, email: schema.user.email }).from(schema.user).where(eq(schema.user.id, inc.assigneeId)).then((r) => r[0] ?? null)
          : null,
        inc.monitorId
          ? db.select({ id: schema.checkResult.id, ok: schema.checkResult.ok, statusCode: schema.checkResult.statusCode, latencyMs: schema.checkResult.latencyMs, error: schema.checkResult.error, checkedAt: schema.checkResult.checkedAt })
              .from(schema.checkResult)
              .where(and(eq(schema.checkResult.monitorId, inc.monitorId), eq(schema.checkResult.ok, false), gte(schema.checkResult.checkedAt, inc.startedAt), inc.resolvedAt ? lte(schema.checkResult.checkedAt, inc.resolvedAt) : undefined))
              .orderBy(desc(schema.checkResult.checkedAt)).limit(8)
          : [],
      ]);
      return { incident: inc, updates, monitor, assignee, checks };
    },
    async createIncident(inc, firstUpdate) {
      // the incident and its first update land together or not at all
      return db.transaction(async (tx) => {
        const { projectId, number } = await allocateNumber(tx, inc);
        const resolvedKind = inc.kind ?? (inc.auto ? (inc.severity === "minor" ? "latency" : "outage") : "manual");
        const [row] = await tx
          .insert(schema.incident)
          .values({ organizationId: inc.organizationId, monitorId: inc.monitorId ?? null, projectId, number, title: inc.title, severity: inc.severity, kind: resolvedKind, auto: inc.auto, assigneeId: inc.assigneeId, evaluationNote: inc.evaluationNote })
          .returning();
        if (firstUpdate) await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: firstUpdate.status, body: firstUpdate.body, authorId: firstUpdate.authorId, byPerson: !!firstUpdate.authorId, visibility: firstUpdate.visibility });
        return row;
      });
    },
    async openAutoIncident(inc, firstUpdate) {
      const lost = new Error("incident already open");
      try {
        return await db.transaction(async (tx) => {
          const { projectId, number } = await allocateNumber(tx, inc);
          const resolvedKind = inc.kind ?? (inc.severity === "minor" ? "latency" : "outage");
          const [row] = await tx
            .insert(schema.incident)
            .values({ organizationId: inc.organizationId, monitorId: inc.monitorId ?? null, projectId, number, title: inc.title, severity: inc.severity, kind: resolvedKind, auto: true, assigneeId: inc.assigneeId, evaluationNote: inc.evaluationNote })
            .onConflictDoNothing()
            .returning();
          // losing the race to another open incident rolls the transaction back, so the number is not burned
          if (!row) throw lost;
          const [upd] = await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: firstUpdate.status, body: firstUpdate.body, authorId: firstUpdate.authorId, byPerson: !!firstUpdate.authorId, visibility: firstUpdate.visibility }).returning({ id: schema.incidentUpdate.id });
          return { ...row, alertUpdateId: upd.id };
        });
      } catch (e) {
        if (e === lost) return null;
        throw e;
      }
    },
    async postIncidentUpdate(orgId, id, u) {
      const [incident] = await db
        .update(schema.incident)
        .set({ status: u.status, resolvedAt: u.status === "resolved" ? new Date() : null, ...(u.status === "resolved" ? { nextReminderAt: null, nextEscalationAt: null } : { postmortemPublishedAt: sql`case when ${schema.incident.resolvedAt} is not null then null else ${schema.incident.postmortemPublishedAt} end` }) })
        .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)))
        .returning();
      if (!incident) return null;
      const [update] = await db.insert(schema.incidentUpdate).values({ incidentId: id, status: u.status, body: u.body, authorId: u.authorId, byPerson: !!u.authorId, visibility: u.visibility }).returning();
      return { incident, update };
    },
    async updateIncidentWriteUp(orgId, id, w) {
      const set: Partial<typeof schema.incident.$inferInsert> = {};
      if (w.rootCause !== undefined) set.rootCause = w.rootCause;
      if (w.postmortem !== undefined) set.postmortem = w.postmortem;
      if (w.publish !== undefined) set.postmortemPublishedAt = w.publish ? new Date() : null;
      const where = and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId));
      if (!Object.keys(set).length) return db.select().from(schema.incident).where(where).then((r) => r[0] ?? null);
      const [row] = await db.update(schema.incident).set(set).where(where).returning();
      return row ?? null;
    },
    async acknowledgeIncident(orgId, id, userId) {
      const [inc] = await db
        .update(schema.incident)
        // the acknowledger takes the incident only when nobody owns it yet; acknowledging stops repeats and escalation
        .set({ acknowledgedAt: new Date(), assigneeId: sql`coalesce(${schema.incident.assigneeId}, ${userId})`, nextReminderAt: null, nextEscalationAt: null })
        .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)))
        .returning();
      // the alerts that went out before the acknowledgement are marked as seen
      if (inc) await db.update(schema.alertDelivery).set({ acknowledgedAt: inc.acknowledgedAt }).where(and(eq(schema.alertDelivery.incidentId, id), isNull(schema.alertDelivery.acknowledgedAt), inArray(schema.alertDelivery.kind, ["incident.opened", "incident.reminder", "incident.escalated"])));
      return inc ?? null;
    },
    async hasOpenIncident(monitorId, slow) {
      // slow = automatic latency incident; otherwise outage/manual incidents (SLO burn incidents stay orthogonal).
      const [r] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .where(and(
          eq(schema.incident.monitorId, monitorId),
          isNull(schema.incident.resolvedAt),
          slow ? eq(schema.incident.kind, "latency") : inArray(schema.incident.kind, ["outage", "manual"]),
        ))
        .limit(1);
      return !!r;
    },
    async hadIncidentSince(monitorId, since) {
      const [r] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .where(and(eq(schema.incident.monitorId, monitorId), gte(schema.incident.startedAt, since), inArray(schema.incident.kind, ["outage", "manual"]), sql`not ${resolvedByPerson(schema.incident.id)}`))
        .limit(1);
      return !!r;
    },
    async reopenIncident(monitorId, since, body, evaluationNote) {
      try {
        return await db.transaction(async (tx) => {
          // a person's resolution stands: only an incident the checks resolved themselves is reopened
          const byPerson = resolvedByPerson(schema.incident.id);
          const [last] = await tx
            .select({ id: schema.incident.id })
            .from(schema.incident)
            .where(and(eq(schema.incident.monitorId, monitorId), eq(schema.incident.auto, true), eq(schema.incident.kind, "outage"), gte(schema.incident.resolvedAt, since), sql`not ${byPerson}`))
            .orderBy(desc(schema.incident.resolvedAt))
            .limit(1);
          if (!last) return null;
          // the unique index on open automatic incidents makes a concurrent reopen (or open) lose here instead of duplicating;
          // the follow-up clocks start over, as for a new incident
          const [row] = await tx
            .update(schema.incident)
            .set({ status: "investigating", resolvedAt: null, evaluationNote, acknowledgedAt: null, postmortemPublishedAt: null, reminderCount: 0, escalationLevel: 0, nextReminderAt: null, nextEscalationAt: null })
            .where(and(eq(schema.incident.id, last.id), sql`${schema.incident.resolvedAt} is not null`))
            .returning();
          if (!row) return null;
          const [upd] = await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: "investigating", body }).returning({ id: schema.incidentUpdate.id });
          return { ...row, alertUpdateId: upd.id };
        });
      } catch (e) {
        // a unique violation: another check opened (or reopened) an incident for this monitor first
        const code = (e as { code?: string; cause?: { code?: string } });
        if (code?.code === "23505" || code?.cause?.code === "23505") return null;
        throw e;
      }
    },
    async outageHandledByPerson(monitorId) {
      // The current failing streak started after the last passing run and after the monitor's last status change (a region that
      // fails for good means no run ever passes, so the status change is what keeps an old resolve from counting forever).
      const res = await db.execute(sql`
        select exists (
          select 1 from incident i
          where i.monitor_id = ${monitorId} and i.kind in ('outage', 'manual') and i.resolved_at is not null
            -- a run passed when none of its region rows failed (the rows of one run share a timestamp)
            and i.resolved_at > coalesce((select max(c.checked_at) from check_result c where c.monitor_id = ${monitorId} and c.ok
              and not exists (select 1 from check_result f where f.monitor_id = c.monitor_id and f.checked_at = c.checked_at and not f.ok)), 'epoch'::timestamptz)
            and i.resolved_at > coalesce((select m.status_changed_at from monitor m where m.id = ${monitorId}), 'epoch'::timestamptz)
            and coalesce((select u.by_person from incident_update u where u.incident_id = i.id and u.status = 'resolved' order by u.created_at desc limit 1), false)
        ) as handled`);
      return !!(res as unknown as { handled: boolean }[])[0]?.handled;
    },
    openIncidents(monitorId, slow) {
      return db
        .select()
        .from(schema.incident)
        .where(and(
          eq(schema.incident.monitorId, monitorId),
          isNull(schema.incident.resolvedAt),
          slow ? eq(schema.incident.kind, "latency") : inArray(schema.incident.kind, ["outage", "manual"]),
        ));
    },
    async resolveIncidentWithUpdate(id, body) {
      return db.transaction(async (tx) => {
        // only the caller that flips it from open to resolved gets true (and so sends the recovery alert)
        const [done] = await tx
          .update(schema.incident)
          .set({ status: "resolved", resolvedAt: new Date(), nextReminderAt: null, nextEscalationAt: null })
          .where(and(eq(schema.incident.id, id), isNull(schema.incident.resolvedAt)))
          .returning({ id: schema.incident.id, resolvedAt: schema.incident.resolvedAt });
        if (!done) return { resolved: false };
        const [upd] = await tx.insert(schema.incidentUpdate).values({ incidentId: id, status: "resolved", body }).returning({ id: schema.incidentUpdate.id });
        return { resolved: true, updateId: upd.id, resolvedAt: done.resolvedAt ?? undefined };
      });
    },
    async resolveIncident(id, body) {
      return (await repo.resolveIncidentWithUpdate!(id, body)).resolved;
    },
    async incidentMuted(id) {
      const [muted] = await db
        .select({ id: schema.alertDelivery.id })
        .from(schema.alertDelivery)
        .where(and(eq(schema.alertDelivery.incidentId, id), eq(schema.alertDelivery.kind, "incident.muted")))
        .limit(1);
      return !!muted;
    },

    // ── alerting ───────────────────────────────────────────────────────────────
    listChannels: (orgId, projectId) =>
      // the project's own channels plus the workspace-wide ones (no project)
      db.select().from(schema.alertChannel).where(and(eq(schema.alertChannel.organizationId, orgId), or(eq(schema.alertChannel.projectId, projectId), isNull(schema.alertChannel.projectId)))),
    async getChannel(orgId, id, scope) {
      const [ch] = await db
        .select()
        .from(schema.alertChannel)
        // a key limited to some projects still reaches the workspace-wide channels (to test them), but not to change them
        .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), scope ? or(inArray(schema.alertChannel.projectId, scope), isNull(schema.alertChannel.projectId)) : undefined));
      return ch ?? null;
    },
    async createChannel(orgId, projectId, c) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx.insert(schema.alertChannel).values({ ...c, organizationId: orgId, projectId }).returning();
        return row;
      });
    },
    async updateChannel(orgId, id, scope, patch) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx
          .update(schema.alertChannel)
          .set(patch)
          .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), inScope(scope, schema.alertChannel.projectId)))
          .returning();
        return row ?? null;
      });
    },
    async deleteChannel(orgId, id, scope) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        await tx
          .delete(schema.alertChannel)
          .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), inScope(scope, schema.alertChannel.projectId)));
      });
    },
    async autoEnabledChannelIds(orgId, projectId) {
      const rows = await db
        .select({ id: schema.alertChannel.id })
        .from(schema.alertChannel)
        .where(and(eq(schema.alertChannel.organizationId, orgId), or(eq(schema.alertChannel.projectId, projectId), isNull(schema.alertChannel.projectId)), eq(schema.alertChannel.autoEnable, true), eq(schema.alertChannel.enabled, true)));
      return rows.map((r) => r.id);
    },
    monitorsUsingChannel: (orgId, channelId) =>
      db
        .select({ id: schema.monitor.id, name: schema.monitor.name, projectId: schema.monitor.projectId })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), sql`${schema.monitor.channelIds} @> ARRAY[${channelId}]::uuid[]`)),
    async upsertPushDevice(userId, d) {
      const now = new Date();
      const [row] = await db
        .insert(schema.pushDevice)
        .values({ userId, token: d.token, platform: d.platform, environment: d.environment, locale: d.locale ?? null, name: d.name ?? null, critical: d.critical ?? false, lastSeenAt: now })
        .onConflictDoUpdate({
          target: schema.pushDevice.token,
          set: { userId, platform: d.platform, environment: d.environment, locale: d.locale ?? null, name: d.name ?? null, ...(d.critical === undefined ? {} : { critical: d.critical }), lastSeenAt: now },
        })
        .returning();
      return row as PushDevice;
    },
    async listPushDevices(userId) {
      return (await db.select().from(schema.pushDevice).where(eq(schema.pushDevice.userId, userId)).orderBy(asc(schema.pushDevice.createdAt))) as PushDevice[];
    },
    async deletePushDevice(userId, token) {
      const gone = await db.delete(schema.pushDevice).where(and(eq(schema.pushDevice.userId, userId), eq(schema.pushDevice.token, token))).returning({ id: schema.pushDevice.id });
      return gone.length > 0;
    },
    async deletePushDeviceById(userId, id) {
      // The row ID is not an APNs credential. Keep the user constraint in the
      // DELETE itself so even racing token reassignment cannot erase another owner's device.
      const gone = await db.delete(schema.pushDevice).where(and(eq(schema.pushDevice.userId, userId), eq(schema.pushDevice.id, id))).returning({ id: schema.pushDevice.id });
      return gone.length > 0;
    },
    async pushDevicesForOrganization(orgId) {
      const rows = await db
        .select({ d: schema.pushDevice })
        .from(schema.pushDevice)
        .innerJoin(schema.member, eq(schema.member.userId, schema.pushDevice.userId))
        .where(eq(schema.member.organizationId, orgId));
      return rows.map((r) => r.d) as PushDevice[];
    },
    async deletePushDeviceByToken(token) {
      await db.delete(schema.pushDevice).where(eq(schema.pushDevice.token, token));
    },
    async managedOrgsWithoutPushChannel(userId) {
      const rows = await db
        .select({ id: schema.member.organizationId })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.userId, userId),
            inArray(schema.member.role, ["owner", "admin"]),
            sql`not exists (select 1 from ${schema.alertChannel} where ${schema.alertChannel.organizationId} = ${schema.member.organizationId} and ${schema.alertChannel.type} = 'push')`,
          ),
        );
      return rows.map((r) => r.id);
    },
    channelsToAlert: (orgId, o) =>
      db
        .select()
        .from(schema.alertChannel)
        .where(
          and(
            eq(schema.alertChannel.organizationId, orgId),
            o.withDisabled ? undefined : eq(schema.alertChannel.enabled, true),
            o.channelIds.length ? inArray(schema.alertChannel.id, o.channelIds) : undefined,
            // Explicit references and legacy rows have the same project boundary as automatic selection.
            o.projectId ? or(eq(schema.alertChannel.projectId, o.projectId), isNull(schema.alertChannel.projectId)) : isNull(schema.alertChannel.projectId),
          ),
        ),
    channelsByIds: (orgId, ids) =>
      ids.length ? db.select().from(schema.alertChannel).where(and(eq(schema.alertChannel.organizationId, orgId), inArray(schema.alertChannel.id, ids))) : Promise.resolve([]),
    async logDeliveries(list) {
      if (!list.length) return;
      // best effort: a failure to write the log must never break alerting
      const values = list.map((r) => ({ ...r, status: r.status ?? (r.ok ? ("sent" as const) : ("failed" as const)), nextAttemptAt: null }));
      await db
        .insert(schema.alertDelivery)
        .values(values)
        .onConflictDoNothing({ target: schema.alertDelivery.dedupeKey, where: sql`${schema.alertDelivery.dedupeKey} is not null` })
        .catch(() => console.error("alert log write failed"));
    },
    async queueAlertDeliveries(list): Promise<QueueDeliveriesOutcome> {
      if (!list.length) return { status: "acknowledged", rows: [] };
      const values = list.map((r) => ({ ...r, ok: false, status: "pending" as const, attempts: 0 }));
      const keys = list.map((r) => r.dedupeKey).filter((k): k is string => typeof k === "string" && k.length > 0);
      const loadByKeys = async (): Promise<AlertDelivery[]> => {
        if (!keys.length) return [];
        return (await db.select().from(schema.alertDelivery).where(inArray(schema.alertDelivery.dedupeKey, keys))) as unknown as AlertDelivery[];
      };
      try {
        const inserted = (await db
          .insert(schema.alertDelivery)
          .values(values)
          .onConflictDoNothing({ target: schema.alertDelivery.dedupeKey, where: sql`${schema.alertDelivery.dedupeKey} is not null` })
          .returning()) as unknown as AlertDelivery[];
        if (inserted.length === list.length) return { status: "acknowledged", rows: inserted };
        if (keys.length === list.length) {
          const byKey = new Map(inserted.map((r) => [r.dedupeKey!, r]));
          const missingKeys = keys.filter((k) => !byKey.has(k));
          if (missingKeys.length) {
            const existing = (await db.select().from(schema.alertDelivery).where(inArray(schema.alertDelivery.dedupeKey, missingKeys))) as unknown as AlertDelivery[];
            for (const r of existing) if (r.dedupeKey) byKey.set(r.dedupeKey, r);
          }
          const resolved = keys.map((k) => byKey.get(k)).filter((r): r is AlertDelivery => !!r);
          if (resolved.length === list.length) return { status: "acknowledged", rows: resolved };
          return { status: "ambiguous", rows: resolved };
        }
        return { status: "ambiguous", rows: inserted };
      } catch (e) {
        console.error("alert delivery queue write failed");
        if (classifyQueueInsertError(e) === "rejected") return { status: "rejected", reason: "constraint_or_invalid" };
        if (keys.length) {
          try {
            const existing = await loadByKeys();
            if (keys.length === list.length && existing.length === list.length) {
              return { status: "acknowledged", rows: existing };
            }
            return { status: "ambiguous", rows: existing };
          } catch {
            console.error("alert delivery queue recovery lookup failed");
          }
        }
        return { status: "ambiguous", rows: [] };
      }
    },
    async queueDeliveries(list) {
      const outcome = await repo.queueAlertDeliveries!(list);
      return tagQueueOutcome(outcome.status === "rejected" ? [] : [...outcome.rows], outcome);
    },
    async hasDeliveryDedupeKey(dedupeKey) {
      const [found] = await db.select({ id: schema.alertDelivery.id }).from(schema.alertDelivery).where(eq(schema.alertDelivery.dedupeKey, dedupeKey)).limit(1);
      return !!found;
    },
    async unreconciledIncidentAlerts({ minAgeSec, maxAgeSec, limit }): Promise<UnreconciledIncidentAlert[]> {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 10));
      const candidates = await rows<{
        updateId: string;
        updateCreatedAt: Date | string;
        updateStatus: "investigating" | "resolved";
        body: string;
        incidentId: string;
        monitorId: string;
      }>(db.execute(sql`
        SELECT
          u.id AS "updateId",
          u.created_at AS "updateCreatedAt",
          u.status::text AS "updateStatus",
          u.body AS "body",
          i.id AS "incidentId",
          m.id AS "monitorId"
        FROM incident_update u
        JOIN incident i ON i.id = u.incident_id
        JOIN monitor m ON m.id = i.monitor_id
        WHERE u.by_person = false
          AND u.status IN ('investigating', 'resolved')
          AND NOT (u.status = 'resolved' AND u.body LIKE 'Superseded:%')
          AND u.created_at <= now() - make_interval(secs => ${minAgeSec})
          AND u.created_at >= now() - make_interval(secs => ${maxAgeSec})
          AND (i.auto = true OR (u.status = 'resolved' AND u.body IN ('Checks are passing again.', 'Response time is back under the threshold.')))
          AND ((u.status = 'investigating' AND i.resolved_at IS NULL)
            OR (u.status = 'resolved' AND i.resolved_at IS NOT NULL))
          AND ${notSuspended(sql`i.organization_id`)}
          AND NOT EXISTS (
            SELECT 1 FROM incident_update u2
            WHERE u2.incident_id = u.incident_id
              AND (u2.status = u.status OR (u.status = 'investigating' AND u2.status = 'resolved'))
              AND (u2.created_at, u2.id) > (u.created_at, u.id)
          )
          AND NOT EXISTS (
            SELECT 1 FROM alert_delivery mut
            WHERE mut.incident_id = i.id
              AND mut.kind = 'incident.muted'
              AND mut.created_at > coalesce((
                SELECT max(op.created_at) FROM alert_delivery op
                WHERE op.incident_id = i.id
                  AND op.kind = 'incident.opened'
                  AND (CASE WHEN op.status IS NOT NULL THEN op.status NOT IN ('skipped', 'failed') ELSE op.ok IS DISTINCT FROM false END)
              ), 'epoch'::timestamptz)
          )
          AND (
            EXISTS (
              SELECT 1 FROM alert_channel ac
              WHERE ac.organization_id = i.organization_id
                AND ac.enabled = true
                AND ac.created_at <= u.created_at
                AND (m.project_id IS NULL AND ac.project_id IS NULL
                  OR (m.project_id IS NOT NULL AND (ac.project_id = m.project_id OR ac.project_id IS NULL)))
                AND (cardinality(m.channel_ids) = 0 OR ac.id = ANY(m.channel_ids))
                AND NOT EXISTS (
                  SELECT 1 FROM alert_delivery ad
                  WHERE ad.dedupe_key = ('alert:' || i.id::text || ':' || (CASE WHEN u.status = 'investigating' THEN 'opened' ELSE 'resolved' END) || ':' || u.id::text || ':ch:' || ac.id::text)
                )
            )
            OR (
              NOT EXISTS (
                SELECT 1 FROM alert_delivery ad
                WHERE ad.dedupe_key = ('alert:' || i.id::text || ':' || (CASE WHEN u.status = 'investigating' THEN 'opened' ELSE 'resolved' END) || ':' || u.id::text || ':subscribers')
                  AND (ad.status IS DISTINCT FROM 'pending' OR ad.next_attempt_at > now())
              )
              AND EXISTS (
                SELECT 1
                FROM status_page_component spc
                JOIN status_page sp ON sp.id = spc.status_page_id
                JOIN status_subscriber ss ON ss.status_page_id = sp.id
                WHERE spc.monitor_id = m.id
                  AND spc.visible = true
                  AND sp.organization_id = i.organization_id
                  AND sp.created_at <= u.created_at
                  AND ss.confirmed_at IS NOT NULL
                  AND ss.confirmed_at <= u.created_at
                  AND (cardinality(ss.monitor_ids) = 0 OR m.id = ANY(ss.monitor_ids))
                  AND (
                    sp.visibility = 'public'
                    OR (sp.visibility = 'password' AND ss.access_version = sp.access_version)
                    OR EXISTS (
                      SELECT 1 FROM member mem JOIN "user" usr ON usr.id = mem.user_id
                      WHERE mem.organization_id = sp.organization_id AND usr.email_verified AND lower(usr.email) = lower(ss.email)
                    )
                  )
              )
            )
          )
        ORDER BY u.created_at ASC, u.id ASC
        LIMIT ${safeLimit}
      `));
      if (!candidates.length) return [];
      const incidentIds = [...new Set(candidates.map((c) => c.incidentId))];
      const monitorIds = [...new Set(candidates.map((c) => c.monitorId))];
      const [incidents, monitors] = await Promise.all([
        db.select().from(schema.incident).where(inArray(schema.incident.id, incidentIds)),
        db.select().from(schema.monitor).where(inArray(schema.monitor.id, monitorIds)),
      ]);
      const incById = new Map(incidents.map((inc) => [inc.id, inc as unknown as Incident]));
      const monById = new Map(monitors.map((mon) => [mon.id, mon as unknown as Monitor]));
      const out: UnreconciledIncidentAlert[] = [];
      for (const c of candidates) {
        const incident = incById.get(c.incidentId);
        const monitor = monById.get(c.monitorId);
        if (!incident || !monitor) continue;
        out.push({
          updateId: c.updateId,
          updateCreatedAt: new Date(c.updateCreatedAt),
          kind: c.updateStatus === "investigating" ? "incident.opened" : "incident.resolved",
          reopened: c.updateStatus === "investigating" && (!!incident.evaluationNote?.startsWith("reopened") || c.body.startsWith("Failing again.")),
          slow: incident.auto && incident.severity === "minor",
          body: c.body,
          incident: { ...incident, alertUpdateId: c.updateId },
          monitor,
        });
      }
      return out;
    },
    async claimDelivery(id) {
      const t = schema.alertDelivery;
      // a row that waits for a retry is claimable only once its time has come
      const [row] = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`now()` })
        .where(and(eq(t.id, id), eq(t.status, "pending"), or(isNull(t.nextAttemptAt), lte(t.nextAttemptAt, sql`now()`)), notSuspended(t.organizationId)))
        .returning();
      return (row as AlertDelivery) ?? null;
    },
    async organizationSuspended(orgId) {
      const found = await rows<{ one: number }>(db.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
      return found.length > 0;
    },
    async markDeliveryEmailQuotaAttempt(id, attempts) {
      const t = schema.alertDelivery;
      const rows = await db.update(t).set({ emailQuotaAttempted: true })
        .where(and(eq(t.id, id), eq(t.status, "sending"), eq(t.attempts, attempts)))
        .returning({ id: t.id });
      return rows.length > 0;
    },
    async finishDelivery(id, r) {
      const t = schema.alertDelivery;
      const again = r.status === "failed" && r.retryInSec != null;
      await db
        .update(t)
        .set({
          status: again ? "pending" : r.status,
          ok: r.status === "sent",
          error: r.error,
          statusMessage: r.message,
          // a skip is not an attempt, and neither is a routing decision that could not be made
          attempts: r.status === "skipped" || r.keepAttempts ? t.attempts : sql`${t.attempts} + 1`,
          nextAttemptAt: again ? sql`now() + make_interval(secs => ${r.retryInSec})` : null,
          deadLetteredAt: r.status === "failed" && !again ? sql`now()` : null,
        })
        .where(and(eq(t.id, id), eq(t.status, "sending")));
    },
    async claimRetries(limit) {
      const t = schema.alertDelivery;
      // rows from before delivery states existed count as pending when they failed and wait for a retry
      // custom-domain notices (domain.*) have no incident: their own sender retries them (apps/api/src/domain-notice.ts)
      const due = sql`(${t.status} = 'pending' or (${t.status} is null and ${t.ok} = false)) and ${t.nextAttemptAt} <= now() and ${t.kind} not in ('domain.withdrawn', 'domain.failing') and (${t.dedupeKey} is null or ${t.dedupeKey} not like '%:subscribers') and ${notSuspended(t.organizationId)}`;
      const claimed = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`now()`, nextAttemptAt: null })
        .where(inArray(t.id, sql`(select id from alert_delivery where ${due} order by next_attempt_at limit ${limit} for update skip locked)`))
        .returning();
      const out: DeliveryRetry[] = [];
      for (const delivery of claimed as AlertDelivery[]) {
        const [incident] = delivery.incidentId ? await db.select().from(schema.incident).where(eq(schema.incident.id, delivery.incidentId)) : [];
        const [monitor] = incident?.monitorId ? await db.select().from(schema.monitor).where(eq(schema.monitor.id, incident.monitorId)) : [];
        let channel: typeof schema.alertChannel.$inferSelect | undefined;
        let notMember = false;
        if (delivery.targetUserId) {
          // a person notified directly: rebuilt from their account, and only while they are still a member
          const [person] = await db
            .select({ userId: schema.user.id, name: schema.user.name, email: schema.user.email })
            .from(schema.member)
            .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
            .where(and(eq(schema.member.organizationId, delivery.organizationId), eq(schema.member.userId, delivery.targetUserId)));
          if (person && (delivery.channelType === "email" || delivery.channelType === "push")) channel = personalChannel(delivery.organizationId, person, delivery.channelType) as typeof channel;
          else notMember = true;
        } else if (delivery.channelId) {
          [channel] = await db.select().from(schema.alertChannel).where(eq(schema.alertChannel.id, delivery.channelId));
        }
        if (incident && monitor && channel?.enabled) out.push({ delivery, incident, monitor, channel });
        else {
          // nothing left to deliver: say why instead of leaving the row hanging
          const why = !incident || !monitor ? "skipped: the incident or monitor was removed" : notMember ? "skipped: the person is no longer a member of the workspace" : !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
          await db.update(t).set({ status: "skipped", ok: false, statusMessage: why, error: why }).where(and(eq(t.id, delivery.id), eq(t.status, "sending")));
        }
      }
      return out;
    },
    async sweepStuckDeliveries(o) {
      const t = schema.alertDelivery;
      // an interrupted attempt counts as an attempt: after the last one (or for batch subscriber rows that must not automatically re-mail) the row is failed for good
      const isSubscriberBatch = sql`${t.dedupeKey} like '%:subscribers'`;
      const notSubscriberBatch = sql`(${t.dedupeKey} is null or ${t.dedupeKey} not like '%:subscribers')`;
      const gaveUp = await db
        .update(t)
        .set({ status: "failed", ok: false, attempts: sql`${t.attempts} + 1`, deadLetteredAt: sql`now()`, error: "The worker stopped before the alert was confirmed", statusMessage: "failed: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), lt(t.claimedAt, sql`now() - make_interval(secs => ${o.stuckSec})`), or(isSubscriberBatch, sql`${t.attempts} + 1 >= ${o.maxAttempts}`)))
        .returning({ id: t.id });
      const back = await db
        .update(t)
        .set({ status: "pending", attempts: sql`${t.attempts} + 1`, nextAttemptAt: sql`now()`, statusMessage: "retrying: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), notSubscriberBatch, lt(t.claimedAt, sql`now() - make_interval(secs => ${o.stuckSec})`)))
        .returning({ id: t.id });
      // rows queued but never claimed (the dispatcher died in between) become retries too
      const orphans = await db
        .update(t)
        .set({ nextAttemptAt: sql`now()` })
        .where(and(eq(t.status, "pending"), notSubscriberBatch, isNull(t.nextAttemptAt), lt(t.createdAt, sql`now() - make_interval(secs => ${o.stuckSec})`)))
        .returning({ id: t.id });
      return gaveUp.length + back.length + orphans.length;
    },
    incidentDeliveries: (orgId, incidentId) =>
      db
        .select()
        .from(schema.alertDelivery)
        .where(and(eq(schema.alertDelivery.organizationId, orgId), eq(schema.alertDelivery.incidentId, incidentId)))
        .orderBy(asc(schema.alertDelivery.createdAt)) as unknown as Promise<AlertDelivery[]>,

    async scheduleFollowUps(inc, projectId) {
      // a monitor with an escalation policy: its first step is due at once (the scheduler's next tick), the project's
      // levels do not apply; reminders stay the project's
      const [policy] = await db
        .select({ steps: schema.escalationPolicy.steps })
        .from(schema.incident)
        .innerJoin(schema.monitor, eq(schema.monitor.id, schema.incident.monitorId))
        .innerJoin(schema.escalationPolicy, and(eq(schema.escalationPolicy.id, schema.monitor.escalationPolicyId), eq(schema.escalationPolicy.organizationId, schema.monitor.organizationId)))
        .where(eq(schema.incident.id, inc.id));
      const [p] = projectId ? await db.select().from(schema.project).where(eq(schema.project.id, projectId)) : [];
      if (!p && !policy) return;
      const first = p?.escalation[0];
      const set: Partial<typeof schema.incident.$inferInsert> = {};
      if (p?.reminderIntervalMin) set.nextReminderAt = new Date(Date.now() + p.reminderIntervalMin * 60_000);
      if (policy) {
        if (policy.steps.length) set.nextEscalationAt = inc.startedAt;
      } else if (first) set.nextEscalationAt = new Date(inc.startedAt.getTime() + first.escalateAfterMin * 60_000);
      if (Object.keys(set).length) await db.update(schema.incident).set(set).where(and(eq(schema.incident.id, inc.id), isNull(schema.incident.resolvedAt), isNull(schema.incident.acknowledgedAt)));
    },
    async claimReminders(limit, skip) {
      const i = schema.incident;
      const out: ReminderDue[] = [];
      // Monitors under maintenance are left out in SQL, so a pile of them cannot fill the pages ahead of the incidents that
      // are due. `skip` covers whatever else the caller wants held back; those rows stay due, so a page of candidates can
      // consist of them alone: keep paging past them until `limit` is filled or nothing is left. The answer is remembered
      // per monitor within the call.
      const underMaintenance = sql`exists (
        select 1 from maintenance_window w
        where w.organization_id = ${schema.monitor.organizationId}
          and (w.project_id is null or w.project_id = ${schema.monitor.projectId})
          and w.starts_at <= now() and w.ends_at >= now()
          and (cardinality(w.monitor_ids) = 0 or ${schema.monitor.id} = any(w.monitor_ids))
      )`;
      const skipped = new Map<string, boolean>();
      const seen: string[] = [];
      const pageSize = Math.max(limit, 20);
      try {
        for (let page = 0; page < 20 && out.length < limit; page++) {
          const candidates = await db
            .select({ incident: i, monitor: schema.monitor, project: schema.project })
            .from(i)
            .innerJoin(schema.monitor, eq(schema.monitor.id, i.monitorId))
            .innerJoin(schema.project, eq(schema.project.id, schema.monitor.projectId))
            .where(and(lte(i.nextReminderAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt), sql`not ${underMaintenance}`, notSuspended(schema.monitor.organizationId), seen.length ? notInArray(i.id, seen) : undefined))
            .orderBy(asc(i.nextReminderAt))
            .limit(pageSize);
          for (const c of candidates) {
            if (out.length >= limit) break;
            seen.push(c.incident.id);
            if (skip) {
              if (!skipped.has(c.monitor.id)) {
                // a failing check of the skip rule must not hold the reminder back: when in doubt, send it
                skipped.set(c.monitor.id, await skip(c.monitor).catch((e) => (console.error("reminder skip check failed, not skipping", e), false)));
              }
              if (skipped.get(c.monitor.id)) continue;
            }
            const interval = c.project.reminderIntervalMin;
            const last = c.incident.reminderCount + 1 >= MAX_REMINDERS;
            // One conditional UPDATE decides who sends: it only matches the exact count and due time that were read, so a
            // second worker sees no row. The next repeat is counted from now, which folds any missed intervals into this one.
            const [won] = await db
              .update(i)
              .set(
                interval
                  ? { reminderCount: sql`${i.reminderCount} + 1`, nextReminderAt: last ? null : sql`now() + make_interval(mins => ${interval})` }
                  : { nextReminderAt: null },
              )
              .where(and(eq(i.id, c.incident.id), eq(i.reminderCount, c.incident.reminderCount), lte(i.nextReminderAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
              .returning();
            // repeats switched off since the incident opened: the clock is simply cleared
            if (won && interval) out.push({ incident: won, monitor: c.monitor, project: { reminderIntervalMin: interval, reminderEmail: c.project.reminderEmail, escalation: c.project.escalation }, number: won.reminderCount });
          }
          if (candidates.length < pageSize) break;
        }
      } catch (e) {
        // rows already claimed have used up their repeat: hand them back to be sent rather than lose them with the error
        console.error("claiming reminders stopped early", e);
      }
      return out as unknown as ReminderDue[];
    },
    async claimEscalations(limit) {
      const i = schema.incident;
      const candidates = await db
        .select({ incident: i, monitor: schema.monitor, project: schema.project, policy: schema.escalationPolicy })
        .from(i)
        .innerJoin(schema.monitor, eq(schema.monitor.id, i.monitorId))
        .leftJoin(schema.project, eq(schema.project.id, schema.monitor.projectId))
        .leftJoin(schema.escalationPolicy, and(eq(schema.escalationPolicy.id, schema.monitor.escalationPolicyId), eq(schema.escalationPolicy.organizationId, schema.monitor.organizationId)))
        .where(and(lte(i.nextEscalationAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt), notSuspended(schema.monitor.organizationId)))
        .orderBy(asc(i.nextEscalationAt))
        .limit(limit);
      const out: EscalationDue[] = [];
      for (const c of candidates) {
        const level = c.incident.escalationLevel;
        let step: EscalationDue["step"] | undefined;
        let next: Date | SQL | null = null;
        let policy: EscalationDue["policy"] = null;
        if (c.policy) {
          // a policy: step `level % n` of round `level / n`; the next step waits this step's timeout for an
          // acknowledgement; after the last step of the last round the clock stops
          const steps = c.policy.steps;
          const total = steps.length * (c.policy.repeatCount + 1);
          const current = level < total ? steps[level % steps.length] : undefined;
          if (current) {
            step = { channelIds: current.channelIds ?? [], userIds: current.userIds ?? [], scheduleIds: current.scheduleIds ?? [] };
            policy = { id: c.policy.id, name: c.policy.name, stepNumber: (level % steps.length) + 1, round: Math.floor(level / steps.length) + 1 };
            if (level + 1 < total) next = sql`now() + make_interval(mins => ${Math.max(1, current.timeoutMin ?? 1)})`;
          }
        } else if (c.project) {
          // the project's levels, counted from the start of the incident (rows saved before people and schedules existed
          // carry channel ids only)
          const steps = c.project.escalation;
          const current = steps[level];
          const after = steps[level + 1];
          if (current) step = { channelIds: current.channelIds ?? [], userIds: current.userIds ?? [], scheduleIds: current.scheduleIds ?? [] };
          next = after ? new Date(c.incident.startedAt.getTime() + after.escalateAfterMin * 60_000) : null;
        }
        // One conditional UPDATE decides who sends this step: it only matches the level that was read, so a second
        // server (or a second call on this one) sees no row and sends nothing.
        const [won] = await db
          .update(i)
          .set({ escalationLevel: sql`${i.escalationLevel} + 1`, nextEscalationAt: next })
          .where(and(eq(i.id, c.incident.id), eq(i.escalationLevel, level), lte(i.nextEscalationAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
          .returning();
        // the step list was shortened since: nothing to send, the clock is cleared above
        if (won && step) out.push({ incident: won, monitor: c.monitor, step, level: won.escalationLevel, policy });
      }
      return out;
    },
    async getProjectAlerting(orgId, projectId) {
      const [p] = await db.select().from(schema.project).where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId)));
      return p ? { reminderIntervalMin: p.reminderIntervalMin, reminderEmail: p.reminderEmail, escalation: p.escalation } : null;
    },
    async saveProjectAlerting(orgId, projectId, v) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for key share`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [p] = await tx.update(schema.project).set(v).where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId))).returning();
        return p ? { reminderIntervalMin: p.reminderIntervalMin, reminderEmail: p.reminderEmail, escalation: p.escalation } : null;
      });
    },
    async getDelivery(orgId, projectId, id) {
      const [row] = await db
        .select()
        .from(schema.alertDelivery)
        .where(and(eq(schema.alertDelivery.id, id), eq(schema.alertDelivery.organizationId, orgId), or(eq(schema.alertDelivery.projectId, projectId), isNull(schema.alertDelivery.projectId))))
        .limit(1);
      return (row as AlertDelivery | undefined) ?? null;
    },
    async getDeliveryContext(orgId, id) {
      const [delivery] = await db
        .select()
        .from(schema.alertDelivery)
        .where(and(eq(schema.alertDelivery.id, id), eq(schema.alertDelivery.organizationId, orgId)))
        .limit(1);
      if (!delivery) return null;
      const [incident] = delivery.incidentId
        ? await db.select().from(schema.incident).where(and(eq(schema.incident.id, delivery.incidentId), eq(schema.incident.organizationId, orgId))).limit(1)
        : [];
      const [monitor] = incident?.monitorId
        ? await db.select().from(schema.monitor).where(and(eq(schema.monitor.id, incident.monitorId), eq(schema.monitor.organizationId, orgId))).limit(1)
        : [];
      let channel: AlertChannel | null = null;
      if (delivery.targetUserId) {
        const [person] = await db
          .select({ userId: schema.user.id, name: schema.user.name, email: schema.user.email })
          .from(schema.member)
          .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
          .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, delivery.targetUserId)));
        if (person && (delivery.channelType === "email" || delivery.channelType === "push")) {
          channel = personalChannel(orgId, person, delivery.channelType) as AlertChannel;
        }
      } else if (delivery.channelId) {
        const [ch] = await db
          .select()
          .from(schema.alertChannel)
          .where(and(eq(schema.alertChannel.id, delivery.channelId), eq(schema.alertChannel.organizationId, orgId)))
          .limit(1);
        channel = (ch as AlertChannel | undefined) ?? null;
      }
      return {
        delivery: delivery as unknown as AlertDelivery,
        incident: (incident as unknown as Incident | undefined) ?? null,
        monitor: (monitor as unknown as Monitor | undefined) ?? null,
        channel,
      };
    },
    listDeliveries: (orgId, projectId, o) =>
      db
        .select()
        .from(schema.alertDelivery)
        .where(
          and(
            eq(schema.alertDelivery.organizationId, orgId),
            or(eq(schema.alertDelivery.projectId, projectId), isNull(schema.alertDelivery.projectId)),
            // Stable keyset even when thousands of deliveries share one timestamp. The
            // cursor is resolved within this same workspace/project scope (workspace-wide
            // deliveries are visible too), so other tenants' row IDs reveal nothing.
            // Preserve the older timestamp-only cursor for existing API clients.
            o.beforeId
              ? sql`exists (
                  select 1 from alert_delivery boundary
                  where boundary.id = ${o.beforeId}::uuid
                    and boundary.organization_id = ${orgId}
                    and (boundary.project_id = ${projectId}::uuid or boundary.project_id is null)
                    and (${schema.alertDelivery.createdAt}, ${schema.alertDelivery.id})
                        < (boundary.created_at, boundary.id)
                )`
              : o.before ? lt(schema.alertDelivery.createdAt, o.before) : undefined,
          ),
        )
        .orderBy(desc(schema.alertDelivery.createdAt), desc(schema.alertDelivery.id))
        .limit(o.limit),
    async subscribersFor(orgId, monitorId, projectId) {
      const base = db
        .select({ email: schema.statusSubscriber.email, locale: schema.statusSubscriber.locale, token: schema.statusSubscriber.token, slug: schema.statusPage.slug, title: schema.statusPage.title, hideBranding: schema.statusPage.hideBranding, monitorIds: schema.statusSubscriber.monitorIds })
        .from(schema.statusSubscriber)
        .innerJoin(schema.statusPage, eq(schema.statusPage.id, schema.statusSubscriber.statusPageId));
      // a manual incident has no monitor: it reaches only the pages of its own project (a page without one counts as the oldest project's)
      if (!monitorId) {
        const pid = projectId ?? null;
        const pageProject = sql`coalesce(${schema.statusPage.projectId}, (select p.id from project p where p.organization_id = ${schema.statusPage.organizationId} order by p.created_at, p.id limit 1))`;
        return base.where(and(eq(schema.statusPage.organizationId, orgId), isNotNull(schema.statusSubscriber.confirmedAt), sql`${pageProject} is not distinct from ${pid}::uuid`, subscriberMayReceive));
      }
      return base
        .innerJoin(
          schema.statusPageComponent,
          and(eq(schema.statusPageComponent.statusPageId, schema.statusPage.id), eq(schema.statusPageComponent.monitorId, monitorId), eq(schema.statusPageComponent.visible, true)),
        )
        .where(
          and(
            eq(schema.statusPage.organizationId, orgId),
            isNotNull(schema.statusSubscriber.confirmedAt),
            // a subscriber who picked components only hears about those
            or(sql`cardinality(${schema.statusSubscriber.monitorIds}) = 0`, sql`${monitorId} = any(${schema.statusSubscriber.monitorIds})`),
            subscriberMayReceive,
          ),
        );
    },
    async getSettings(orgId) {
      const [row] = await db.select().from(schema.workspaceSetting).where(eq(schema.workspaceSetting.organizationId, orgId));
      return {
        alertLogRetentionDays: row?.alertLogRetentionDays ?? DEFAULT_ALERT_LOG_DAYS,
        checkRetentionDays: row?.checkRetentionDays ?? DEFAULT_CHECK_RETENTION_DAYS,
        incidentRetentionDays: row?.incidentRetentionDays ?? DEFAULT_INCIDENT_RETENTION_DAYS,
        monthlyReport: row?.monthlyReport ?? false,
      };
    },
    async saveSettings(orgId, patch) {
      const [row] = await db
        .insert(schema.workspaceSetting)
        .values({ organizationId: orgId, ...patch })
        .onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set: patch })
        .returning();
      return {
        alertLogRetentionDays: row.alertLogRetentionDays,
        checkRetentionDays: row.checkRetentionDays,
        incidentRetentionDays: row.incidentRetentionDays,
        monthlyReport: row.monthlyReport,
      };
    },
    async exportWorkspace(orgId) {
      const q = <T>(s: SQL) => rows<T>(db.execute(s));
      const [org] = await q<{ id: string; name: string; slug: string; created_at: Date }>(
        sql`select id, name, slug, created_at from organization where id = ${orgId}`,
      );
      const settings = await this.getSettings(orgId);
      const [projects, monitors, channels, probeCredentials, incidents, statusPages, maintenanceWindows, members] = await Promise.all([
        q(sql`select id, name, created_at from project where organization_id = ${orgId} order by created_at asc`),
        q(sql`select id, project_id, name, type, target, method, expected_status, interval_sec, timeout_ms, failure_threshold, recovery_threshold, keyword, keyword_mode, json_path, json_expected, json_match, expected_location, headers, request_body, ws_message, assertions, http_chain, grpc_service, grpc_tls, dependency_mode, slo_target_pct, slo_window_days, slo_burn_alerts_enabled, expected_header_name, expected_header_value, max_redirects, tags, slow_threshold_ms, slow_alert_after, created_at from monitor where organization_id = ${orgId} order by created_at asc`),
        q(sql`select id, project_id, name, type, config, enabled, created_at from alert_channel where organization_id = ${orgId} order by created_at asc`),
        q(sql`select id, project_id, name, kind, config_public, secret_version, created_at, updated_at from probe_credential where organization_id = ${orgId} order by created_at asc`),
        q(sql`select id, project_id, number, monitor_id, title, status, severity, kind, auto, started_at, acknowledged_at, resolved_at, root_cause, postmortem, postmortem_published_at from incident where organization_id = ${orgId} order by started_at desc`),
        q(sql`select id, project_id, slug, title, visibility, theme, show_latency, external_url, hide_branding, uptime_ok_pct, uptime_warn_pct, mcp_enabled, maintenance_reminder_hours, created_at from status_page where organization_id = ${orgId} order by created_at asc`),
        q(sql`select id, project_id, name, starts_at, ends_at, recurrence from maintenance_window where organization_id = ${orgId} order by starts_at desc`),
        q(sql`select u.id as user_id, u.name, u.email, m.role, m.created_at from member m join "user" u on u.id = m.user_id where m.organization_id = ${orgId} order by m.created_at asc`),
      ]);
      return {
        organization: org ?? { id: orgId },
        settings,
        projects,
        monitors,
        channels,
        probeCredentials,
        incidents,
        statusPages,
        maintenanceWindows,
        members,
      };
    },

    listMaintenance: (orgId, projectId) =>
      db.select().from(schema.maintenanceWindow)
        .where(and(eq(schema.maintenanceWindow.organizationId, orgId), eq(schema.maintenanceWindow.projectId, projectId)))
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= now() then 0 else 1 end`, sql`abs(extract(epoch from (${schema.maintenanceWindow.startsAt} - now())))`)
        .limit(1000),
    async getMaintenance(orgId, id, scope) {
      const w = schema.maintenanceWindow;
      const [row] = await db.select().from(w).where(and(eq(w.id, id), eq(w.organizationId, orgId), inScope(scope, w.projectId)));
      return row ?? null;
    },
    async createMaintenance(orgId, projectId, w) {
      if (!w.recurrence) {
        const [row] = await db.insert(schema.maintenanceWindow).values({ ...w, organizationId: orgId, projectId }).returning();
        return row;
      }
      const { frequency, timeZone, until } = w.recurrence;
      // Materialize the bounded series atomically: every occurrence has its own stable reminder/ICS identity.
      // Calendar arithmetic is local; duration is elapsed time. Postgres resolves gaps using the old offset
      // and overlaps using the new offset. Keep the explicitly supplied first instant unchanged.
      const stepDays = frequency === "weekly" ? 7 : 1;
      const duration = w.endsAt.getTime() - w.startsAt.getTime();
      const instants = await rows<{ start: string }>(db.execute(sql`
        select occurrence::text as start from (
          select case when n = 0 then ${w.startsAt.toISOString()}::timestamptz
            else ((${w.startsAt.toISOString()}::timestamptz at time zone ${timeZone}) + make_interval(days => n * ${stepDays})) at time zone ${timeZone} end as occurrence
          from generate_series(0, 366) as n
        ) occurrences where occurrence <= ${until}::timestamptz order by occurrence
      `));
      const seriesId = crypto.randomUUID();
      // A historical whole-day offset jump can map two local dates to one instant. Never create duplicate windows.
      const uniqueStarts = [...new Set(instants.map(({ start }) => new Date(start).getTime()))];
      const values = uniqueStarts.map((start) => ({ ...w, organizationId: orgId, projectId, seriesId, startsAt: new Date(start), endsAt: new Date(start + duration) }));
      const result = await db.insert(schema.maintenanceWindow).values(values).returning();
      return result.sort((a, b) => +a.startsAt - +b.startsAt)[0];
    },
    async endMaintenance(orgId, id, scope) {
      const w = schema.maintenanceWindow;
      return db.update(w).set({ endsAt: sql`now()` })
        .where(and(eq(w.id, id), eq(w.organizationId, orgId), inScope(scope, w.projectId), lte(w.startsAt, sql`now()`), gte(w.endsAt, sql`now()`)))
        .returning({ id: w.id, projectId: w.projectId });
    },
    async cancelMaintenanceSeries(orgId, seriesId, scope) {
      const w = schema.maintenanceWindow;
      return db.transaction(async (tx) => {
        const owned = and(eq(w.organizationId, orgId), eq(w.seriesId, seriesId), inScope(scope, w.projectId));
        const removed = await tx.delete(w).where(and(owned, gte(w.startsAt, sql`now()`))).returning({ id: w.id, projectId: w.projectId });
        const ended = await tx.update(w).set({ endsAt: sql`now()` }).where(and(owned, lt(w.startsAt, sql`now()`), gte(w.endsAt, sql`now()`))).returning({ id: w.id, projectId: w.projectId });
        return [...removed, ...ended];
      });
    },
    async deleteMaintenance(orgId, id, scope) {
      const w = schema.maintenanceWindow;
      return db.delete(w)
        .where(and(eq(w.id, id), eq(w.organizationId, orgId), inScope(scope, w.projectId)))
        .returning({ id: w.id, projectId: w.projectId });
    },

    // ── status pages ───────────────────────────────────────────────────────────
    listStatusPages: (orgId, projectId) =>
      db.select().from(schema.statusPage).where(and(eq(schema.statusPage.organizationId, orgId), eq(schema.statusPage.projectId, projectId))),
    async getStatusPage(orgId, id, scope) {
      const [page] = await db
        .select()
        .from(schema.statusPage)
        .where(and(eq(schema.statusPage.id, id), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)));
      return page ?? null;
    },
    async slugTaken(slug) {
      const [t] = await db.select({ id: schema.statusPage.id }).from(schema.statusPage).where(eq(schema.statusPage.slug, slug));
      return !!t;
    },
    async createStatusPage(orgId, projectId, p, components, scope) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [page] = await tx.insert(schema.statusPage).values({ ...p, organizationId: orgId, projectId }).returning();
        if (components !== undefined) await setPageComponentsInTransaction(tx, page.id, orgId, components, scope ?? null);
        return page;
      });
    },
    async createStatusPageWithinLimit(orgId, projectId, p, maxPages, components, scope) {
      if (!Number.isSafeInteger(maxPages) || maxPages < 0) throw new Error("Invalid status page cap");
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        // Same lock for all projects and all app replicas in this workspace; count
        // and insert must be one transaction to prevent simultaneous overbooking.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"status-page:" + orgId}))`);
        const [used] = await tx.select({ n: sql<number>`count(*)::int` }).from(schema.statusPage)
          .where(eq(schema.statusPage.organizationId, orgId));
        if (Number(used?.n ?? 0) >= maxPages) return null;
        const [page] = await tx.insert(schema.statusPage)
          .values({ ...p, organizationId: orgId, projectId }).returning();
        if (components !== undefined) await setPageComponentsInTransaction(tx, page.id, orgId, components, scope ?? null);
        return page;
      });
    },
    async updateStatusPage(id, patch, options) {
      const revoke = options?.revokeAccess || patch.accessPasswordHash !== undefined;
      if (!Object.keys(patch).length && !revoke && !options?.components) return;
      await db.transaction(async (tx) => {
        const [owner] = await tx.select({ organizationId: schema.statusPage.organizationId }).from(schema.statusPage).where(eq(schema.statusPage.id, id));
        if (!owner) return;
        if (options?.components && options.components.orgId !== owner.organizationId) throw new Error("Status page workspace mismatch");
        await tx.execute(sql`select id from organization where id = ${owner.organizationId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${owner.organizationId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        // Compare and advance against the row being updated, after concurrent writers serialize.
        // A route's prior snapshot cannot decide whether a visibility change revokes current outsiders.
        const accessVersion = revoke
          ? sql`${schema.statusPage.accessVersion} + 1`
          : patch.visibility !== undefined
            ? sql`${schema.statusPage.accessVersion} + case when ${schema.statusPage.visibility} is distinct from ${patch.visibility} then 1 else 0 end`
            : undefined;
        if (Object.keys(patch).length || revoke) {
          const updated = await tx.update(schema.statusPage).set({ ...patch, ...(accessVersion ? { accessVersion } : {}) }).where(eq(schema.statusPage.id, id)).returning({ id: schema.statusPage.id });
          if (!updated.length) return;
        } else if (options?.components) {
          const [stillThere] = await tx.select({ id: schema.statusPage.id }).from(schema.statusPage).where(eq(schema.statusPage.id, id));
          if (!stillThere) return;
        }
        if (options?.components) await setPageComponentsInTransaction(tx, id, options.components.orgId, options.components.values, options.components.scope);
      });
    },
    async deleteStatusPage(id) {
      await db.transaction(async (tx) => {
        const [owner] = await tx.select({ organizationId: schema.statusPage.organizationId }).from(schema.statusPage).where(eq(schema.statusPage.id, id));
        if (!owner) return;
        await tx.execute(sql`select id from organization where id = ${owner.organizationId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${owner.organizationId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        await tx.delete(schema.statusPage).where(eq(schema.statusPage.id, id));
      });
    },
    pageComponents: (pageId) =>
      db
        .select({ monitorId: schema.statusPageComponent.monitorId, groupName: schema.statusPageComponent.groupName })
        .from(schema.statusPageComponent)
        .where(eq(schema.statusPageComponent.statusPageId, pageId))
        .orderBy(asc(schema.statusPageComponent.position)),
    async setPageComponents(pageId, orgId, comps, scope) {
      await db.transaction(async (tx) => {
        const [page] = await tx.select({ id: schema.statusPage.id }).from(schema.statusPage)
          .where(and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId)));
        if (!page) return;
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [stillThere] = await tx.select({ id: schema.statusPage.id }).from(schema.statusPage)
          .where(and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId)));
        if (!stillThere) return;
        await setPageComponentsInTransaction(tx, pageId, orgId, comps, scope);
      });
    },
    listSubscribers: (pageId) =>
      db
        .select({ id: schema.statusSubscriber.id, email: schema.statusSubscriber.email, confirmedAt: schema.statusSubscriber.confirmedAt, createdAt: schema.statusSubscriber.createdAt })
        .from(schema.statusSubscriber)
        .where(eq(schema.statusSubscriber.statusPageId, pageId))
        .orderBy(desc(schema.statusSubscriber.createdAt))
        .limit(1000),
    async deleteSubscriber(orgId, pageId, subscriberId) {
      await db.transaction(async (tx) => {
        const [page] = await tx.select({ id: schema.statusPage.id }).from(schema.statusPage)
          .where(and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId)));
        if (!page) return;
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        await tx.delete(schema.statusSubscriber).where(and(eq(schema.statusSubscriber.id, subscriberId), eq(schema.statusSubscriber.statusPageId, pageId)));
      });
    },

    async statusPageBySlug(slug) {
      // public lookups only: a page of a suspended workspace does not exist for visitors, subscribers or feeds
      const [page] = await db.select().from(schema.statusPage).where(and(eq(schema.statusPage.slug, slug), notSuspended(schema.statusPage.organizationId)));
      return page ?? null;
    },
    async statusBoard(page) {
      const projectId = await pageProjectId(page);
      // Everything below selects the page's monitors itself, so the reads run together instead of one after another.
      const shown = db
        .select({ id: schema.statusPageComponent.monitorId })
        .from(schema.statusPageComponent)
        .where(and(eq(schema.statusPageComponent.statusPageId, page.id), eq(schema.statusPageComponent.visible, true)));
      const mine = inArray(schema.checkRollup.monitorId, shown);

      // 90 buckets: daily for the last 90 days, or hourly while the history is still short
      // (otherwise one bad day at launch paints the whole bar red even after recovery)
      const series = (unit: "hour" | "day", since: Date) =>
        db
          .select({
            monitorId: schema.checkRollup.monitorId,
            day: sql<string>`to_char(date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket}), ${sql.raw(unit === "hour" ? `'YYYY-MM-DD"T"HH24'` : `'YYYY-MM-DD'`)})`,
            total: sql<number>`sum(${schema.checkRollup.total})::int`,
            ok: sql<number>`sum(${schema.checkRollup.ok})::int`,
          })
          .from(schema.checkRollup)
          .where(and(mine, gte(schema.checkRollup.bucket, since)))
          .groupBy(schema.checkRollup.monitorId, sql`date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket})`)
          .orderBy(sql`date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket})`);
      const day = new Date(Date.now() - 864e5).toISOString();
      const [comps, firstRows, open, latencyRows] = await Promise.all([
        db
          .select({ c: schema.statusPageComponent, m: schema.monitor })
          .from(schema.statusPageComponent)
          .innerJoin(schema.monitor, eq(schema.monitor.id, schema.statusPageComponent.monitorId))
          .where(and(eq(schema.statusPageComponent.statusPageId, page.id), eq(schema.statusPageComponent.visible, true)))
          .orderBy(asc(schema.statusPageComponent.position)),
        db.select({ at: sql<string | null>`min(${schema.checkRollup.bucket})` }).from(schema.checkRollup).where(mine),
        db
          .select()
          .from(schema.incident)
          .where(and(pageScope(page.organizationId, projectId, shown), isNull(schema.incident.resolvedAt)))
          .orderBy(desc(schema.incident.startedAt)),
        page.showLatency
          ? rows<{ monitor_id: string; avg_ms: number | null; p95_ms: number | null }>(db.execute(sql`
              select spc.monitor_id, agg.avg_ms, agg.p95_ms
              from status_page_component spc
              cross join lateral (
                select
                  round(avg(cr.latency_ms))::int as avg_ms,
                  round((percentile_cont(0.95) within group (order by cr.latency_ms))::numeric)::int as p95_ms
                from check_result cr
                where cr.monitor_id = spc.monitor_id
                  and cr.checked_at >= ${day}::timestamptz
                  and cr.latency_ms is not null
              ) agg
              where spc.status_page_id = ${page.id} and spc.visible = true`))
          : Promise.resolve([]),
      ]);
      const first = firstRows[0]?.at;
      const hourly = !first || Date.now() - new Date(first).getTime() < 4 * 864e5;
      const unit = hourly ? "hour" : "day";
      const days = hourly ? await series("hour", new Date(Date.now() - 90 * 36e5)) : await series("day", new Date(Date.now() - 90 * 864e5));
      const latByMonitor = new Map(latencyRows.map((l) => [l.monitor_id, l]));
      const daysByMonitor = new Map<string, typeof days>();
      for (const d of days) {
        let arr = daysByMonitor.get(d.monitorId);
        if (!arr) {
          arr = [];
          daysByMonitor.set(d.monitorId, arr);
        }
        arr.push(d);
      }

      return {
        bucket: unit,
        components: comps.map(({ c, m }) => {
          const mine = daysByMonitor.get(m.id) ?? [];
          const total = mine.reduce((a, d) => a + d.total, 0);
          const ok = mine.reduce((a, d) => a + d.ok, 0);
          const lat = page.showLatency && m.type !== "domain" ? latByMonitor.get(m.id) : undefined;
          return {
            id: m.id,
            name: m.name,
            group: c.groupName,
            status: publicMonitorStatus(m),
            // Registration checks are not service uptime samples.
            uptime90d: m.type === "domain" ? null : total ? Math.round((ok / total) * 10000) / 100 : null,
            ...(page.showLatency ? { latencyMs: lat?.avg_ms ?? null, latencyP95Ms: lat?.p95_ms ?? null } : {}),
            days: m.type === "domain" ? [] : mine.map((d) => ({ day: d.day, uptime: d.total ? d.ok / d.total : 1 })),
          };
        }),
        incidents: await withUpdates(open),
      };
    },
    async pageIncidents(page, o) {
      const list = await db
        .select()
        .from(schema.incident)
        .where(and(pageScope(page.organizationId, await pageProjectId(page), await pageMonitorIds(page.id)), o.before ? lt(schema.incident.startedAt, o.before) : undefined))
        .orderBy(desc(schema.incident.startedAt))
        .limit(o.limit);
      return withUpdates(list);
    },
    async subscriberCount(pageId) {
      const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.statusSubscriber).where(eq(schema.statusSubscriber.statusPageId, pageId));
      return r.n;
    },
    async addSubscriber(s) {
      const monitorIds = s.monitorIds ?? [];
      return db.transaction(async (tx) => {
        const [page] = await tx.select({ organizationId: schema.statusPage.organizationId }).from(schema.statusPage).where(eq(schema.statusPage.id, s.pageId));
        if (!page) return null;
        await tx.execute(sql`select id from organization where id = ${page.organizationId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${page.organizationId} limit 1`));
        if (suspension.length) return null;
        const [row] = await tx
          .insert(schema.statusSubscriber)
          .values({ statusPageId: s.pageId, email: s.email, token: s.token, locale: s.locale, monitorIds, accessVersion: s.accessVersion ?? 0 })
          .onConflictDoNothing()
          .returning();
        if (row) return { locale: row.locale, token: row.token, confirmed: false, created: true };
        const [old] = await tx
          .select()
          .from(schema.statusSubscriber)
          .where(and(eq(schema.statusSubscriber.statusPageId, s.pageId), eq(schema.statusSubscriber.email, s.email)));
        if (!old) return null;
        // A pending row takes the newest language and component choice: the confirmation mail is the consent, and the
        // person who asked again is the one holding the link. A confirmed row is never touched by a form anyone can submit.
        if (!old.confirmedAt) {
          const [fresh] = await tx
            .update(schema.statusSubscriber)
            .set({ locale: s.locale, monitorIds, accessVersion: s.accessVersion ?? 0 })
            .where(and(eq(schema.statusSubscriber.id, old.id), isNull(schema.statusSubscriber.confirmedAt)))
            .returning();
          if (fresh) return { locale: fresh.locale, token: fresh.token, confirmed: false, created: false };
        }
        // A confirmed subscriber who subscribes again, from someone who can open the page now, is current again for a
        // password page (only the version moves forward; nothing else about a confirmed row changes and no mail is sent).
        if (old.confirmedAt && s.accessVersion !== undefined && s.accessVersion > old.accessVersion) {
          await tx.update(schema.statusSubscriber).set({ accessVersion: s.accessVersion }).where(eq(schema.statusSubscriber.id, old.id));
        }
        return { locale: old.locale, token: old.token, confirmed: !!old.confirmedAt, created: false };
      });
    },
    async pageMaintenance(page, o) {
      const ids = await pageMonitorIds(page.id);
      const projectId = await pageProjectId(page);
      return db
        .select()
        .from(schema.maintenanceWindow)
        .where(
          and(
            eq(schema.maintenanceWindow.organizationId, page.organizationId),
            projectId ? or(isNull(schema.maintenanceWindow.projectId), eq(schema.maintenanceWindow.projectId, projectId)) : isNull(schema.maintenanceWindow.projectId),
            o.since ? gte(schema.maintenanceWindow.endsAt, o.since) : undefined,
            ids.length
              ? or(sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${schema.maintenanceWindow.monitorIds} && ${sql.raw("array[")}${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}${sql.raw("]")}`)
              : sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`,
          ),
        )
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= now() then 0 else 1 end`, sql`abs(extract(epoch from (${schema.maintenanceWindow.startsAt} - now())))`)
        .limit(o.limit);
    },
    async claimMaintenanceReminders(limit) {
      const now = new Date();
      const due = await db
        .select({ w: schema.maintenanceWindow, p: schema.statusPage })
        .from(schema.maintenanceWindow)
        .innerJoin(
          schema.statusPage,
          and(
            eq(schema.statusPage.organizationId, schema.maintenanceWindow.organizationId),
            or(
              isNull(schema.maintenanceWindow.projectId),
              // a page without a project belongs to the workspace's oldest one, as everywhere else
              eq(schema.maintenanceWindow.projectId, sql`coalesce(${schema.statusPage.projectId}, (select p.id from project p where p.organization_id = ${schema.statusPage.organizationId} order by p.created_at, p.id limit 1))`),
            ),
          ),
        )
        .where(
          and(
            sql`${schema.statusPage.maintenanceReminderHours} > 0`,
            notSuspended(schema.statusPage.organizationId),
            gte(schema.maintenanceWindow.startsAt, now),
            sql`${schema.maintenanceWindow.startsAt} <= now() + ${schema.statusPage.maintenanceReminderHours} * interval '1 hour'`,
            sql`not exists (select 1 from maintenance_reminder r where r.maintenance_id = ${schema.maintenanceWindow.id} and r.status_page_id = ${schema.statusPage.id})`,
            // nobody to remind: leave the window unclaimed, so a subscriber who joins later still hears about it. Tested here, not
            // after the limit, so windows nobody follows cannot crowd out ones somebody does.
            sql`exists (
              select 1 from status_subscriber s
              where s.status_page_id = ${schema.statusPage.id} and s.confirmed_at is not null
                -- same rule as subscriberMayReceive: an outsider on a members-only page is nobody to remind
                and (${schema.statusPage.visibility} = 'public'
                  or (${schema.statusPage.visibility} = 'password' and s.access_version = ${schema.statusPage.accessVersion})
                  or exists (
                  select 1 from member m join "user" u on u.id = m.user_id
                  where m.organization_id = ${schema.statusPage.organizationId} and u.email_verified and lower(u.email) = lower(s.email)))
                and (cardinality(s.monitor_ids) = 0 or exists (
                  select 1 from status_page_component c
                  where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id = any(s.monitor_ids)
                    and (cardinality(${schema.maintenanceWindow.monitorIds}) = 0 or c.monitor_id = any(${schema.maintenanceWindow.monitorIds}))
                ))
            )`,
            or(
              sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`,
              sql`exists (select 1 from status_page_component c where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id = any(${schema.maintenanceWindow.monitorIds}))`,
            ),
          ),
        )
        .limit(limit);
      const out: Awaited<ReturnType<Repo["claimMaintenanceReminders"]>> = [];
      for (const { w, p } of due) {
        const affected = w.monitorIds.length ? new Set(w.monitorIds) : null;
        const shown = new Set(await pageMonitorIds(p.id));
        const subs = (await db
          .select({ s: schema.statusSubscriber })
          .from(schema.statusSubscriber)
          .innerJoin(schema.statusPage, eq(schema.statusPage.id, schema.statusSubscriber.statusPageId))
          .where(and(eq(schema.statusSubscriber.statusPageId, p.id), isNotNull(schema.statusSubscriber.confirmedAt), subscriberMayReceive))).map((r) => r.s);
        const subscribers = subs
          .filter((x) => !x.monitorIds.length || x.monitorIds.some((m) => shown.has(m) && (!affected || affected.has(m))))
          .map((x) => ({ email: x.email, locale: x.locale, token: x.token, slug: p.slug, title: p.title, hideBranding: p.hideBranding, monitorIds: x.monitorIds }));
        if (!subscribers.length) continue;
        // inserting the row is the claim: whoever gets it back sends, anyone else skips
        const claimed = await db.insert(schema.maintenanceReminder).values({ maintenanceId: w.id, statusPageId: p.id }).onConflictDoNothing().returning({ id: schema.maintenanceReminder.maintenanceId });
        if (!claimed.length) continue;
        out.push({ window: w, page: p, subscribers });
      }
      return out;
    },
    async releaseMaintenanceReminder(maintenanceId, statusPageId) {
      await db.delete(schema.maintenanceReminder).where(and(eq(schema.maintenanceReminder.maintenanceId, maintenanceId), eq(schema.maintenanceReminder.statusPageId, statusPageId)));
    },
    async claimMonthlyReports(month, limit) {
      // Preserve historical callers that claim 500 at a time. The staged
      // materializer separately caps its new, more expensive operation at 100.
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new Error("Invalid legacy monthly report claim");
      const rows_ = await rows<{ organization_id: string }>(
        db.execute(sql`update workspace_setting set last_report_month = ${month}
          where organization_id in (
            select w.organization_id from workspace_setting w
            where w.monthly_report and w.last_report_month is distinct from ${month}
              and not exists (select 1 from workspace_suspension ws where ws.organization_id = w.organization_id)
              -- A prior staged recipient row is irreversible evidence this
              -- workspace/month may already have attempted SMTP. Even if an
              -- admin resets last_report_month, legacy must NEVER resurrect it.
              and not exists (
                select 1 from monthly_report_recipient r
                where r.organization_id=w.organization_id and r.report_month=${month}
              )
            order by w.organization_id limit ${limit} for update of w skip locked
          ) returning organization_id`),
      );
      return rows_.map((r) => r.organization_id);
    },
    async claimMonthlyReportsWithRecipients(month, limit) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new Error("Invalid monthly report atomic snapshot request");
      return db.transaction(async (tx) => {
        // A legacy claim has no recipient proof, so NEVER use it to infer
        // retryable work. The old scheduler uses this same setting row lock.
        const candidates = await rows<{ organization_id: string }>(tx.execute(sql`
          select w.organization_id from workspace_setting w
          where w.monthly_report and w.last_report_month is distinct from ${month}
            and not exists (select 1 from workspace_suspension ws where ws.organization_id = w.organization_id)
            and exists (
              select 1 from member m join "user" u on u.id=m.user_id
              where m.organization_id=w.organization_id and m.role='owner' and length(trim(u.email))>0
            )
            and not exists (
              select 1 from monthly_report_recipient r
              where r.organization_id=w.organization_id and r.report_month=${month}
            )
          order by w.organization_id limit ${limit} for update of w skip locked
        `));
        const claimed: string[] = [];
        for (const { organization_id: orgId } of candidates) {
          const owners = await tx.select({
            userId: schema.member.userId, email: schema.user.email, locale: schema.user.locale,
          }).from(schema.member).innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
            .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner")))
            .orderBy(asc(schema.member.userId));
          // Without owners, or with broken contacts, do not consume a claim.
          if (!owners.length || owners.some((o) => !o.email?.trim())) continue;
          await tx.insert(schema.monthlyReportRecipient).values(owners.map((o) => ({
            organizationId: orgId, reportMonth: month, recipientUserId: o.userId,
            recipientEmail: o.email, locale: o.locale,
          })));
          await tx.update(schema.workspaceSetting).set({ lastReportMonth: month }).where(and(
            eq(schema.workspaceSetting.organizationId, orgId), eq(schema.workspaceSetting.monthlyReport, true),
          ));
          claimed.push(orgId);
        }
        // No SMTP call or quota debit occurs until *after* this commits.
        return claimed;
      });
    },
    async monthlyReportFrozenContent(orgId, month) {
      if (!orgId || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month))
        throw new Error("Invalid frozen monthly report lookup");
      const [saved] = await db.select({ workspaceName: schema.monthlyReportContent.workspaceName,
        components: schema.monthlyReportContent.components }).from(schema.monthlyReportContent)
        .where(and(eq(schema.monthlyReportContent.organizationId, orgId),
          eq(schema.monthlyReportContent.reportMonth, month)));
      return saved ?? null;
    },
    async freezeMonthlyReportContent(orgId, month, content) {
      if (!orgId || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)
        || !content || !content.workspaceName?.trim() || !Array.isArray(content.components)
        || !content.components.length || content.components.length > 5000
        || content.components.some((c) => !c || typeof c.name !== "string" || !c.name.trim()
          || !(c.uptime === null || (Number.isFinite(c.uptime) && c.uptime >= 0 && c.uptime <= 100))
          || !Number.isSafeInteger(c.downtimeMinutes) || c.downtimeMinutes < 0
          || !Number.isSafeInteger(c.incidents) || c.incidents < 0)
        || new TextEncoder().encode(JSON.stringify(content)).length > 131072)
        throw new Error("Invalid frozen monthly report content");
      return db.transaction(async (tx) => {
        // Workspace setting row lock serializes with old/new claimers. The
        // first worker that obtains this lock chooses the one durable payload.
        const [setting] = await tx.select({ claimed: schema.workspaceSetting.lastReportMonth,
          enabled: schema.workspaceSetting.monthlyReport }).from(schema.workspaceSetting)
          .where(eq(schema.workspaceSetting.organizationId, orgId)).for("update");
        if (!setting || !setting.enabled || setting.claimed !== month) return null;
        const [existing] = await tx.select({ workspaceName: schema.monthlyReportContent.workspaceName,
          components: schema.monthlyReportContent.components }).from(schema.monthlyReportContent)
          .where(and(eq(schema.monthlyReportContent.organizationId, orgId),
            eq(schema.monthlyReportContent.reportMonth, month)));
        if (existing) return existing;
        const [counts] = await rows<{ prepared: number; attempted: number }>(tx.execute(sql`
          select count(*) filter (where state='prepared')::integer as prepared,
            count(*) filter (where state <> 'prepared')::integer as attempted
          from monthly_report_recipient where organization_id=${orgId} and report_month=${month}
        `));
        // Never create a fresh report after a prior provider attempt: doing so
        // would silently change what other recipients may already have seen.
        if (!counts?.prepared || counts.attempted) return null;
        const [inserted] = await tx.insert(schema.monthlyReportContent).values({
          organizationId: orgId, reportMonth: month,
          workspaceName: content.workspaceName, components: content.components,
        }).onConflictDoNothing().returning({ workspaceName: schema.monthlyReportContent.workspaceName,
          components: schema.monthlyReportContent.components });
        if (inserted) return inserted;
        const [won] = await tx.select({ workspaceName: schema.monthlyReportContent.workspaceName,
          components: schema.monthlyReportContent.components }).from(schema.monthlyReportContent)
          .where(and(eq(schema.monthlyReportContent.organizationId, orgId),
            eq(schema.monthlyReportContent.reportMonth, month)));
        return won ?? null;
      });
    },
    async recoverPreparedMonthlyReportWorkspaces(month, limit) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new Error("Invalid monthly report recovery request");
      const result = await rows<{ organization_id: string }>(db.execute(sql`
        select distinct r.organization_id from monthly_report_recipient r
        join workspace_setting w on w.organization_id=r.organization_id
        where r.report_month=${month} and r.state='prepared'
          and w.monthly_report=true and w.last_report_month=${month}
        order by r.organization_id limit ${limit}
      `));
      return result.map((r) => r.organization_id);
    },
    async releaseMonthlyReportClaim(orgId, month) {
      // Compare-and-set prevents releasing a different month's claim or a disabled preference.
      await db.update(schema.workspaceSetting).set({ lastReportMonth: null }).where(and(
        eq(schema.workspaceSetting.organizationId, orgId),
        eq(schema.workspaceSetting.lastReportMonth, month),
        eq(schema.workspaceSetting.monthlyReport, true),
        // Do not let a legacy error-handler release a staged claim after any
        // recipient was snapshotted, even if no SMTP attempt has started.
        sql`not exists (select 1 from monthly_report_recipient r where r.organization_id=${orgId} and r.report_month=${month})`,
      ));
    },
    async reserveMonthlyReportRecipients(orgId, month, owners) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Invalid report month");
      if (!owners.length) return 0;
      if (owners.some((o) => !o.userId || !o.email?.trim()) || new Set(owners.map((o) => o.userId)).size !== owners.length)
        throw new Error("Invalid or duplicate monthly recipient");
      return db.transaction(async (tx) => {
        // Serialize reservation with any other reserving worker on the same
        // workspace-month. The previous org claim remains the only source of truth.
        const [settings] = await tx.select({ id: schema.workspaceSetting.organizationId })
          .from(schema.workspaceSetting)
          .where(and(eq(schema.workspaceSetting.organizationId, orgId), eq(schema.workspaceSetting.monthlyReport, true), eq(schema.workspaceSetting.lastReportMonth, month)))
          .for("update");
        if (!settings) return 0;
        const existing = await tx.select({ userId: schema.monthlyReportRecipient.recipientUserId })
          .from(schema.monthlyReportRecipient)
          .where(and(eq(schema.monthlyReportRecipient.organizationId, orgId), eq(schema.monthlyReportRecipient.reportMonth, month)));
        // A report's original owner set is immutable; adding recipients after
        // the first reservation might charge/send to newly-added members twice.
        if (existing.length) return 0;
        const allowed = await tx.select({ userId: schema.member.userId })
          .from(schema.member)
          .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner"), inArray(schema.member.userId, owners.map((o) => o.userId))));
        if (new Set(allowed.map((r) => r.userId)).size !== owners.length) throw new Error("Monthly report recipient is not a current workspace owner");
        const reserved = await tx.insert(schema.monthlyReportRecipient).values(owners.map((o) => ({
          organizationId: orgId, reportMonth: month, recipientUserId: o.userId,
          recipientEmail: o.email, locale: o.locale,
        }))).onConflictDoNothing().returning({ userId: schema.monthlyReportRecipient.recipientUserId });
        return reserved.length;
      });
    },
    async attemptMonthlyReportRecipient(orgId, month, userId) {
      const attempted = await db.update(schema.monthlyReportRecipient)
        .set({ state: "attempted", attemptedAt: new Date() })
        .where(and(
          eq(schema.monthlyReportRecipient.organizationId, orgId),
          eq(schema.monthlyReportRecipient.reportMonth, month),
          eq(schema.monthlyReportRecipient.recipientUserId, userId),
          eq(schema.monthlyReportRecipient.state, "prepared"),
          // Owner removal or report opt-out during preparation disables sends.
          sql`exists (select 1 from member m join "user" u on u.id = m.user_id where m.organization_id = ${orgId} and m.user_id = ${userId} and m.role = 'owner' and u.email = ${schema.monthlyReportRecipient.recipientEmail})`,
          sql`exists (select 1 from workspace_setting w where w.organization_id = ${orgId} and w.monthly_report = true and w.last_report_month = ${month})`,
        )).returning({ userId: schema.monthlyReportRecipient.recipientUserId });
      return attempted.length === 1;
    },
    async finishMonthlyReportRecipient(orgId, month, userId, outcome) {
      const finished = await db.update(schema.monthlyReportRecipient)
        .set({ state: outcome, decidedAt: new Date() })
        .where(and(
          eq(schema.monthlyReportRecipient.organizationId, orgId),
          eq(schema.monthlyReportRecipient.reportMonth, month),
          eq(schema.monthlyReportRecipient.recipientUserId, userId),
          eq(schema.monthlyReportRecipient.state, "attempted"),
        )).returning({ userId: schema.monthlyReportRecipient.recipientUserId });
      return finished.length === 1;
    },
    async preparedMonthlyReportRecipients(orgId, month) {
      return db.select({
        userId: schema.monthlyReportRecipient.recipientUserId,
        email: schema.monthlyReportRecipient.recipientEmail,
        locale: schema.monthlyReportRecipient.locale,
      }).from(schema.monthlyReportRecipient)
        .where(and(
          eq(schema.monthlyReportRecipient.organizationId, orgId),
          eq(schema.monthlyReportRecipient.reportMonth, month),
          eq(schema.monthlyReportRecipient.state, "prepared"),
        ))
        .orderBy(asc(schema.monthlyReportRecipient.recipientUserId));
    },
    async reconcileMonthlyReportRecipient(orgId, month, recipientUserId, actorUserId, decision, evidenceRef) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)
        || !orgId || !recipientUserId || !actorUserId
        || (decision !== "provider_accepted" && decision !== "unresolved")
        || !/^[A-Za-z0-9._:/-]{8,160}$/.test(evidenceRef))
        throw new Error("Invalid monthly reconciliation request");
      // Hash outside the transaction; never persist or log provider references.
      const evidenceSha256 = createHash("sha256").update(evidenceRef).digest("hex");
      return db.transaction(async (tx) => {
        // Lock an actual current workspace OWNER, not just a member. The caller
        // must authenticate actorUserId before accessing this internal API.
        const [actor] = await tx.select({ userId: schema.member.userId })
          .from(schema.member)
          .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, actorUserId), eq(schema.member.role, "owner")))
          .for("update");
        if (!actor) throw new Error("Monthly reconciliation not authorized");
        const [recipient] = await tx.select({
          state: schema.monthlyReportRecipient.state,
          attemptedAt: schema.monthlyReportRecipient.attemptedAt,
        }).from(schema.monthlyReportRecipient).where(and(
          eq(schema.monthlyReportRecipient.organizationId, orgId),
          eq(schema.monthlyReportRecipient.reportMonth, month),
          eq(schema.monthlyReportRecipient.recipientUserId, recipientUserId),
        )).for("update");
        if (!recipient || (recipient.state !== "attempted" && recipient.state !== "uncertain")) return false;
        // Do not make an operator decision while an SMTP request could still
        // be in flight, even on an explicit provider-acceptance assertion.
        if (!recipient.attemptedAt || recipient.attemptedAt.getTime() > Date.now() - 30 * 60_000) return false;
        const [already] = await tx.select({ id: schema.monthlyReportReconciliation.recipientUserId })
          .from(schema.monthlyReportReconciliation)
          .where(and(eq(schema.monthlyReportReconciliation.organizationId, orgId), eq(schema.monthlyReportReconciliation.reportMonth, month), eq(schema.monthlyReportReconciliation.recipientUserId, recipientUserId)));
        if (already) return false;
        // This action never creates SMTP work. Even an unresolved result stays
        // terminal, and a confirmed provider acceptance merely changes status.
        const next = decision === "provider_accepted" ? "accepted" : "uncertain";
        const changed = await tx.update(schema.monthlyReportRecipient)
          .set({ state: next, decidedAt: new Date() })
          .where(and(eq(schema.monthlyReportRecipient.organizationId, orgId), eq(schema.monthlyReportRecipient.reportMonth, month), eq(schema.monthlyReportRecipient.recipientUserId, recipientUserId), eq(schema.monthlyReportRecipient.state, recipient.state)))
          .returning({ id: schema.monthlyReportRecipient.recipientUserId });
        if (changed.length !== 1) return false;
        await tx.insert(schema.monthlyReportReconciliation).values({
          organizationId: orgId, reportMonth: month, recipientUserId, actorUserId,
          previousState: recipient.state, decision, evidenceSha256,
        });
        return true;
      });
    },
    async pendingMonthlyReportReconciliations(orgId, month, actorUserId) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || !orgId || !actorUserId)
        throw new Error("Invalid monthly reconciliation list request");
      return db.transaction(async (tx) => {
        const [owner] = await tx.select({ userId: schema.member.userId }).from(schema.member)
          .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, actorUserId), eq(schema.member.role, "owner")))
          .for("update");
        if (!owner) throw new Error("Monthly reconciliation not authorized");
        const pending = await rows<{ recipient_user_id: string; state: "attempted" | "uncertain"; attempted_at: Date }>(tx.execute(sql`
          select r.recipient_user_id, r.state, r.attempted_at
          from monthly_report_recipient r
          where r.organization_id=${orgId} and r.report_month=${month}
            and r.state in ('attempted','uncertain')
            and r.attempted_at <= now() - interval '30 minutes'
            and not exists (
              select 1 from monthly_report_reconciliation a
              where a.organization_id=r.organization_id and a.report_month=r.report_month
                and a.recipient_user_id=r.recipient_user_id
            )
          order by r.attempted_at asc, r.recipient_user_id asc limit 50
        `));
        return pending.map((r) => ({ recipientUserId: r.recipient_user_id, state: r.state, attemptedAt: r.attempted_at }));
      });
    },
    async monthlyReportReconciliationSummary(orgId, month, actorUserId) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || !orgId || !actorUserId)
        throw new Error("Invalid monthly reconciliation summary request");
      return db.transaction(async (tx) => {
        const [owner] = await tx.select({ userId: schema.member.userId }).from(schema.member)
          .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, actorUserId), eq(schema.member.role, "owner")))
          .for("update");
        if (!owner) throw new Error("Monthly reconciliation not authorized");
        const [summary] = await rows<{ pending: number; unresolved: number; confirmed: number }>(tx.execute(sql`
        select
          count(*) filter (where r.state in ('attempted','uncertain')
            and r.attempted_at <= now() - interval '30 minutes'
            and a.recipient_user_id is null)::int as pending,
          count(*) filter (where a.decision='unresolved')::int as unresolved,
          count(*) filter (where a.decision='provider_accepted')::int as confirmed
        from monthly_report_recipient r
        left join monthly_report_reconciliation a
          on a.organization_id=r.organization_id and a.report_month=r.report_month
          and a.recipient_user_id=r.recipient_user_id
        where r.organization_id=${orgId} and r.report_month=${month}
      `));
        return summary ?? { pending: 0, unresolved: 0, confirmed: 0 };
      });
    },
    async monthlyReportRecipientCounts(orgId, month) {
      const summary: Record<"prepared" | "attempted" | "accepted" | "uncertain" | "skipped", number> = {
        prepared: 0, attempted: 0, accepted: 0, uncertain: 0, skipped: 0,
      };
      const result = await db.select({ state: schema.monthlyReportRecipient.state, total: count() })
        .from(schema.monthlyReportRecipient)
        .where(and(eq(schema.monthlyReportRecipient.organizationId, orgId), eq(schema.monthlyReportRecipient.reportMonth, month)))
        .groupBy(schema.monthlyReportRecipient.state);
      for (const entry of result) if (entry.state in summary) summary[entry.state as keyof typeof summary] = entry.total;
      return summary;
    },
    async monthlyReport(orgId, from, to) {
      const comps = await db.select().from(schema.monitor).where(eq(schema.monitor.organizationId, orgId)).orderBy(asc(schema.monitor.name));
      if (!comps.length) return [];
      const ids = comps.map((m) => m.id);
      const [sums, incs] = await Promise.all([
        db
          .select({ monitorId: schema.checkRollup.monitorId, total: sql<number>`sum(${schema.checkRollup.total})::int`, ok: sql<number>`sum(${schema.checkRollup.ok})::int` })
          .from(schema.checkRollup)
          .where(and(inArray(schema.checkRollup.monitorId, ids), gte(schema.checkRollup.bucket, from), lt(schema.checkRollup.bucket, to)))
          .groupBy(schema.checkRollup.monitorId),
        db
          .select()
          .from(schema.incident)
          .where(and(inArray(schema.incident.monitorId, ids), lt(schema.incident.startedAt, to), or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, from)))),
      ]);
      return comps
        .map((m) => {
          const s = sums.find((x) => x.monitorId === m.id);
          const mine = incs.filter((i) => i.monitorId === m.id);
          const downMs = mine.reduce((a, i) => a + Math.max(0, Math.min(i.resolvedAt?.getTime() ?? to.getTime(), to.getTime()) - Math.max(i.startedAt.getTime(), from.getTime())), 0);
          return { name: m.name, uptime: s?.total ? Math.round((s.ok / s.total) * 10000) / 100 : null, downtimeMinutes: Math.round(downMs / 60000), incidents: mine.length, checked: !!s?.total };
        })
        .filter((c) => c.checked || c.incidents > 0)
        .map(({ checked: _c, ...c }) => c);
    },
    async ownerContacts(orgId) {
      return db
        .select({ email: schema.user.email, locale: schema.user.locale })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner")));
    },
    async confirmSubscriber(token) {
      return db.transaction(async (tx) => {
        const [subscriber] = await tx.select({ pageId: schema.statusSubscriber.statusPageId, organizationId: schema.statusPage.organizationId, slug: schema.statusPage.slug })
          .from(schema.statusSubscriber)
          .innerJoin(schema.statusPage, eq(schema.statusPage.id, schema.statusSubscriber.statusPageId))
          .where(eq(schema.statusSubscriber.token, token));
        if (!subscriber) return null;
        await tx.execute(sql`select id from organization where id = ${subscriber.organizationId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${subscriber.organizationId} limit 1`));
        if (suspension.length) return null;
        await tx.update(schema.statusSubscriber).set({ confirmedAt: new Date() })
          .where(and(eq(schema.statusSubscriber.token, token), isNull(schema.statusSubscriber.confirmedAt)));
        const [stillPresent] = await tx.select({ id: schema.statusSubscriber.id }).from(schema.statusSubscriber).where(eq(schema.statusSubscriber.token, token));
        return stillPresent ? subscriber.slug : null;
      });
    },
    async removeSubscriber(token) {
      const [r] = await db.delete(schema.statusSubscriber).where(eq(schema.statusSubscriber.token, token)).returning({ pageId: schema.statusSubscriber.statusPageId });
      if (!r) return null;
      const [page] = await db.select({ slug: schema.statusPage.slug }).from(schema.statusPage).where(eq(schema.statusPage.id, r.pageId));
      return page?.slug ?? null;
    },
    async listProbeCredentials(orgId, projectId) {
      const scopeIds: Scope = Array.isArray(projectId) ? projectId : projectId ? [projectId] : null;
      const rowsList = await db
        .select({
          id: schema.probeCredential.id,
          organizationId: schema.probeCredential.organizationId,
          projectId: schema.probeCredential.projectId,
          name: schema.probeCredential.name,
          kind: schema.probeCredential.kind,
          configPublic: schema.probeCredential.configPublic,
          secretVersion: schema.probeCredential.secretVersion,
          createdBy: schema.probeCredential.createdBy,
          createdAt: schema.probeCredential.createdAt,
          updatedAt: schema.probeCredential.updatedAt,
        })
        .from(schema.probeCredential)
        .where(and(eq(schema.probeCredential.organizationId, orgId), inScopeOrNull(scopeIds, schema.probeCredential.projectId)))
        .orderBy(schema.probeCredential.name);
      return rowsList;
    },
    async getProbeCredential(orgId, id, scope) {
      const [row] = await db
        .select()
        .from(schema.probeCredential)
        .where(and(eq(schema.probeCredential.id, id), eq(schema.probeCredential.organizationId, orgId), inScopeOrNull(scope, schema.probeCredential.projectId)))
        .limit(1);
      return row ?? null;
    },
    async createProbeCredential(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${input.organizationId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${input.organizationId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx.insert(schema.probeCredential).values({
          ...(input.id ? { id: input.id } : {}),
          organizationId: input.organizationId,
          projectId: input.projectId,
          name: input.name,
          kind: input.kind,
          configPublic: input.configPublic,
          secretEnc: input.secretEnc,
          secretVersion: input.secretVersion ?? 1,
          createdBy: input.createdBy ?? null,
        }).returning({
          id: schema.probeCredential.id,
          organizationId: schema.probeCredential.organizationId,
          projectId: schema.probeCredential.projectId,
          name: schema.probeCredential.name,
          kind: schema.probeCredential.kind,
          configPublic: schema.probeCredential.configPublic,
          secretVersion: schema.probeCredential.secretVersion,
          createdBy: schema.probeCredential.createdBy,
          createdAt: schema.probeCredential.createdAt,
          updatedAt: schema.probeCredential.updatedAt,
        });
        return row;
      });
    },
    async updateProbeCredential(orgId, id, scope, patch) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [row] = await tx
          .update(schema.probeCredential)
          .set({ ...patch, updatedAt: new Date() })
          .where(and(eq(schema.probeCredential.id, id), eq(schema.probeCredential.organizationId, orgId), inScope(scope, schema.probeCredential.projectId)))
          .returning({
            id: schema.probeCredential.id,
            organizationId: schema.probeCredential.organizationId,
            projectId: schema.probeCredential.projectId,
            name: schema.probeCredential.name,
            kind: schema.probeCredential.kind,
            configPublic: schema.probeCredential.configPublic,
            secretVersion: schema.probeCredential.secretVersion,
            createdBy: schema.probeCredential.createdBy,
            createdAt: schema.probeCredential.createdAt,
            updatedAt: schema.probeCredential.updatedAt,
          });
        return row ?? null;
      });
    },
    async deleteProbeCredential(orgId, id, scope) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select id from organization where id = ${orgId} for update`);
        const suspension = await rows<{ one: number }>(tx.execute(sql`select 1 as one from workspace_suspension where organization_id = ${orgId} limit 1`));
        if (suspension.length) throw new WorkspaceSuspendedError();
        const [existing] = await tx
          .select({ id: schema.probeCredential.id })
          .from(schema.probeCredential)
          .where(and(eq(schema.probeCredential.id, id), eq(schema.probeCredential.organizationId, orgId), inScope(scope, schema.probeCredential.projectId)))
          .limit(1);
        if (!existing) return { deleted: false };
        const [used] = await tx
          .select({ id: schema.monitor.id })
          .from(schema.monitor)
          .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.probeCredentialId, id)))
          .limit(1);
        if (used) return { deleted: false, inUse: true };
        const [deleted] = await tx
          .delete(schema.probeCredential)
          .where(and(eq(schema.probeCredential.id, id), eq(schema.probeCredential.organizationId, orgId)))
          .returning({ id: schema.probeCredential.id });
        return { deleted: !!deleted };
      });
    },
    async monitorDependencySubgraph(orgId, monitorId, maxDepth = 10) {
      const safeDepth = Math.max(1, Math.min(20, Math.trunc(maxDepth)));
      const [edgeRows, nodeIds] = await Promise.all([
        rows<{ child_monitor_id: string; parent_monitor_id: string }>(db.execute(sql`
          with recursive walk (child_monitor_id, parent_monitor_id, depth, path) as (
            select md.child_monitor_id, md.parent_monitor_id, 1, array[md.child_monitor_id, md.parent_monitor_id]
            from monitor_dependency md
            where md.organization_id = ${orgId} and md.child_monitor_id = ${monitorId}::uuid
            union all
            select next_md.child_monitor_id, next_md.parent_monitor_id, w.depth + 1, w.path || next_md.parent_monitor_id
            from walk w
            join monitor_dependency next_md on next_md.child_monitor_id = w.parent_monitor_id and next_md.organization_id = ${orgId}
            where w.depth < ${safeDepth} and not (next_md.parent_monitor_id = any(w.path))
          )
          select distinct child_monitor_id, parent_monitor_id from walk`)),
        rows<{ id: string }>(db.execute(sql`
          with recursive walk (node_id, depth, path) as (
            select ${monitorId}::uuid, 0, array[${monitorId}::uuid]
            union all
            select next_md.parent_monitor_id, w.depth + 1, w.path || next_md.parent_monitor_id
            from walk w
            join monitor_dependency next_md on next_md.child_monitor_id = w.node_id and next_md.organization_id = ${orgId}
            where w.depth < ${safeDepth} and not (next_md.parent_monitor_id = any(w.path))
          )
          select distinct node_id as id from walk`)),
      ]);
      const idList = nodeIds.map((r) => r.id);
      if (!idList.length) return { nodes: [], edges: [] };
      const nodes = await db
        .select({
          id: schema.monitor.id,
          status: schema.monitor.status,
          type: schema.monitor.type,
          paused: schema.monitor.paused,
          dependencyMode: schema.monitor.dependencyMode,
        })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.id, idList)));
      return {
        nodes: nodes.map((n) => ({ ...n, dependencyMode: n.dependencyMode === "all" ? "all" : "any" })),
        edges: edgeRows.map((e) => ({ childMonitorId: e.child_monitor_id, parentMonitorId: e.parent_monitor_id })),
      };
    },
    async monitorsEnabledForSloBurnAlerts() {
      const list = await db
        .select()
        .from(schema.monitor)
        .where(and(
          eq(schema.monitor.paused, false),
          isNotNull(schema.monitor.sloTargetPct),
          eq(schema.monitor.sloBurnAlertsEnabled, true),
          notSuspended(schema.monitor.organizationId),
        ));
      return attachParents(list);
    },
    sloBurnMetricsForMonitor: sloBurnMetricsQuery,
    openBurnIncidentsForMonitor: (monitorId) =>
      db
        .select()
        .from(schema.incident)
        .where(and(
          eq(schema.incident.monitorId, monitorId),
          isNull(schema.incident.resolvedAt),
          inArray(schema.incident.kind, ["slo_burn_fast", "slo_burn_slow"]),
        )),
  };
  return repo;
}
