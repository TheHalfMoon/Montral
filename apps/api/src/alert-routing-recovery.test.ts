import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, createDb, createRepo, eq, migrate, schema, sql } from "@montral/db-pg";
import { dispatchAlert, reconcileIncidentAlerts, retryDeliveries } from "./alerts";
import { sendEmail } from "./email";
import { unmetered } from "./entitlements";

vi.mock("./email", async (original) => ({ ...await original<typeof import("./email")>(), sendEmail: vi.fn(async () => {}) }));
const url = process.env.TEST_DATABASE_URL;
const db = url ? createDb(url, { max: 2 }) : undefined!;
const repo = url ? createRepo(db) : undefined!;
const orgId = `routing-recovery-${crypto.randomUUID()}`;
const marker = "alert routing policy unavailable";
let projectId: string;
let channelId: string;
beforeEach(() => vi.mocked(sendEmail).mockClear());
afterAll(async () => { if (url) { await db.delete(schema.organization).where(eq(schema.organization.id, orgId)); await db.$client.end(); } });

describe.skipIf(!url)("routed email recovery with persisted quota attempts", () => {
  beforeAll(async () => {
    await migrate(db);
    await db.insert(schema.organization).values({ id: orgId, name: "Routing", slug: orgId, createdAt: new Date() });
    projectId = (await db.insert(schema.project).values({ organizationId: orgId, name: "Project" }).returning())[0].id;
    channelId = (await db.insert(schema.alertChannel).values({ organizationId: orgId, projectId, name: "Email", type: "email", config: { to: "fixture@example.com" } }).returning())[0].id;
  });
  async function event() {
    const monitor = (await db.insert(schema.monitor).values({ organizationId: orgId, projectId, name: "API", target: "https://example.com" }).returning())[0];
    const incident = (await db.insert(schema.incident).values({ organizationId: orgId, projectId, monitorId: monitor.id, title: "Down", severity: "major" }).returning())[0];
    return { kind: "incident.opened" as const, monitor, incident };
  }
  async function interrupted(stage: "before-save" | "before-spend" | "before-send") {
    const ev = await event();
    const [delivery] = await repo.queueDeliveries([{ organizationId: orgId, projectId, channelId, channelName: "Email", channelType: "email", kind: ev.kind, incidentId: ev.incident.id, ok: false, error: marker }]);
    const claimed = (await repo.claimDelivery(delivery.id))!;
    let balance = 1;
    const spend = vi.fn(async (_org: string, count: number) => { const granted = Math.min(balance, count); balance -= granted; return granted; });
    if (stage !== "before-save") expect(await repo.markDeliveryEmailQuotaAttempt(claimed.id, claimed.attempts)).toBe(true);
    if (stage === "before-send") await spend(orgId, 1);
    // The worker disappears here: no provider call and no finishDelivery. Recover the actual PostgreSQL row.
    await db.update(schema.alertDelivery).set({ claimedAt: new Date(Date.now() - 600_000) }).where(eq(schema.alertDelivery.id, delivery.id));
    await repo.sweepStuckDeliveries({ stuckSec: 300, maxAttempts: 3 });
    return { delivery, claimed, spend, balance: () => balance };
  }
  it.each(["before-save", "before-spend", "before-send"] as const)("recovers a crash %s without losing the last allowed email", async (stage) => {
    const t = await interrupted(stage);
    const policy = vi.fn(async () => true);
    await retryDeliveries(repo, 100, { ...unmetered, allowAlertChannel: policy, spendEmails: t.spend });
    expect(policy).toHaveBeenCalledOnce();
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(t.spend).toHaveBeenCalledTimes(stage === "before-spend" ? 0 : 1);
    expect(t.balance()).toBe(stage === "before-spend" ? 1 : 0);
    const [saved] = await db.select().from(schema.alertDelivery).where(eq(schema.alertDelivery.id, t.delivery.id));
    expect(saved).toMatchObject({ status: "sent", emailQuotaAttempted: true });
  });
  it("rechecks routing even after quota was spent, and refuses a stale worker checkpoint", async () => {
    const t = await interrupted("before-send");
    expect(await repo.markDeliveryEmailQuotaAttempt(t.claimed.id, t.claimed.attempts)).toBe(false);
    const policy = vi.fn(async () => false);
    await retryDeliveries(repo, 100, { ...unmetered, allowAlertChannel: policy, spendEmails: t.spend });
    expect(policy).toHaveBeenCalledOnce();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(t.spend).toHaveBeenCalledOnce();
    expect((await db.select().from(schema.alertDelivery).where(eq(schema.alertDelivery.id, t.delivery.id)))[0].status).toBe("skipped");
  });
  it("persists the checkpoint before quota and delivery and keeps authorization pending if persistence fails", async () => {
    const ev = await event();
    const order: string[] = [];
    const checkpoint = vi.spyOn(repo, "markDeliveryEmailQuotaAttempt").mockRejectedValueOnce(new Error("database unavailable"));
    const spend = vi.fn(async () => { order.push("spend"); return 1; });
    const policy = vi.fn(async () => { order.push("authorize"); return true; });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dispatchAlert(repo, orgId, ev, [channelId], { ...unmetered, allowAlertChannel: policy, spendEmails: spend });
      expect(spend).not.toHaveBeenCalled(); expect(sendEmail).not.toHaveBeenCalled();
      const [pending] = await repo.incidentDeliveries(orgId, ev.incident.id);
      expect(pending).toMatchObject({ status: "pending", error: marker, emailQuotaAttempted: false });
      checkpoint.mockRestore();
      const mark = repo.markDeliveryEmailQuotaAttempt.bind(repo);
      vi.spyOn(repo, "markDeliveryEmailQuotaAttempt").mockImplementation(async (...args) => { const saved = await mark(...args); order.push("checkpoint"); return saved; });
      await db.update(schema.alertDelivery).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.alertDelivery.id, pending.id));
      await retryDeliveries(repo, 100, { ...unmetered, allowAlertChannel: policy, spendEmails: spend });
      expect(order).toEqual(["authorize", "authorize", "checkpoint", "spend"]);
      expect(sendEmail).toHaveBeenCalledOnce();
    } finally { vi.restoreAllMocks(); log.mockRestore(); }
  });
});

describe.skipIf(!url)("durable incident alert reconciliation and ambiguous queue recovery", () => {
  const recOrgId = `alert-reconcile-${crypto.randomUUID()}`;
  const recUserId = `alert-rec-user-${crypto.randomUUID()}`;
  let recProjectId: string;
  let recChannelId: string;
  let recPageId: string;
  const subEmail = `sub-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const chEmail = `ops-${crypto.randomUUID().slice(0, 8)}@example.test`;

  const scopedRepo = () =>
    new Proxy(repo, {
      get: (target, key) =>
        key === "unreconciledIncidentAlerts"
          ? async (opts: { minAgeSec: number; maxAgeSec: number; limit: number }) =>
              (await target.unreconciledIncidentAlerts!(opts)).filter((item) => item.incident.organizationId === recOrgId)
          : (target as never)[key],
    });

  beforeAll(async () => {
    await migrate(db);
    const baselineAt = new Date(Date.now() - 600_000);
    await db.insert(schema.organization).values({ id: recOrgId, name: "Reconcile Org", slug: recOrgId, createdAt: baselineAt });
    await db.insert(schema.user).values({ id: recUserId, name: "Operator", email: `op-${crypto.randomUUID().slice(0, 8)}@example.test`, emailVerified: true, createdAt: baselineAt, updatedAt: baselineAt });
    recProjectId = (await db.insert(schema.project).values({ organizationId: recOrgId, name: "Rec Project" }).returning())[0].id;
    recChannelId = (await db.insert(schema.alertChannel).values({ organizationId: recOrgId, projectId: recProjectId, name: "Ops Email", type: "email", config: { to: chEmail }, createdAt: baselineAt }).returning())[0].id;
    recPageId = (await db.insert(schema.statusPage).values({ organizationId: recOrgId, projectId: recProjectId, slug: `rec-${crypto.randomUUID().slice(0, 8)}`, title: "Rec Status", visibility: "public", createdAt: baselineAt }).returning())[0].id;
    await db.insert(schema.statusSubscriber).values({
      statusPageId: recPageId, email: subEmail, token: `tok-${crypto.randomUUID()}`, locale: "en", confirmedAt: baselineAt,
    });
  });

  afterAll(async () => {
    if (url) await db.delete(schema.organization).where(eq(schema.organization.id, recOrgId));
  });

  async function setupMonitor(name: string) {
    const mon = (await db.insert(schema.monitor).values({
      organizationId: recOrgId, projectId: recProjectId, name, target: "https://example.test",
      channelIds: [recChannelId], status: "down", consecutiveSuccesses: 1, recoveryThreshold: 1,
    }).returning())[0];
    await db.insert(schema.statusPageComponent).values({ statusPageId: recPageId, monitorId: mon.id, position: 0, visible: true });
    return mon;
  }

  it("recovers genuinely uncommitted open and resolve alerts once without duplicating committed deliveries", async () => {
    const mon = await setupMonitor("Reconcile API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true, evaluationNote: "2 consecutive failed checks" },
      { status: "investigating", body: "2 consecutive failed checks. HTTP 500" },
    ))!;
    expect(inc.alertUpdateId).toBeTruthy();

    // Queue write was genuinely uncommitted; age the transition beyond minAgeSec so reconciler runs immediately.
    await db.update(schema.incidentUpdate).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));

    const r = scopedRepo();
    expect(await reconcileIncidentAlerts(r, unmetered, 100)).toBe(1);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => [chEmail, subEmail].includes(c[0].to))).toHaveLength(2);

    // Re-running reconciliation produces zero duplicates.
    vi.mocked(sendEmail).mockClear();
    expect(await reconcileIncidentAlerts(r, unmetered, 100)).toBe(0);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();

    // Now test recovery transition with a genuinely uncommitted queue write.
    const resolved = (await repo.completeRecovery(mon, "up", 0))!;
    expect(resolved).toHaveLength(1);
    expect(resolved[0].alertUpdateId).toBeTruthy();
    await db.update(schema.incidentUpdate).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(schema.incidentUpdate.id, resolved[0].alertUpdateId!));

    expect(await reconcileIncidentAlerts(r, unmetered, 100)).toBe(1);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => [chEmail, subEmail].includes(c[0].to))).toHaveLength(2);
    vi.mocked(sendEmail).mockClear();
    expect(await reconcileIncidentAlerts(r, unmetered, 100)).toBe(0);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
  });

  it("handles committed-but-unacknowledged queue rows idempotently via dedupeKey", async () => {
    const mon = await setupMonitor("Lost Response API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    const key = `alert:${inc.id}:opened:${inc.alertUpdateId}:ch:${recChannelId}`;
    // Simulate a row that already committed in PostgreSQL before the caller lost its connection response.
    await db.insert(schema.alertDelivery).values({
      organizationId: recOrgId, projectId: recProjectId, channelId: recChannelId, channelName: "Ops Email",
      channelType: "email", kind: "incident.opened", incidentId: inc.id, monitorName: mon.name,
      ok: false, status: "pending", dedupeKey: key,
    });
    const policyAt = vi.fn(async () => true);
    await dispatchAlert(repo, recOrgId, { kind: "incident.opened", incident: inc, monitor: mon }, [recChannelId], { ...unmetered, allowAlertChannel: policyAt });
    const rows = (await repo.incidentDeliveries(recOrgId, inc.id)).filter((d) => d.dedupeKey === key);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sent");
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === chEmail)).toHaveLength(1);

    // Calling dispatchAlert again with the same alertUpdateId does not duplicate delivery.
    vi.mocked(sendEmail).mockClear();
    await dispatchAlert(repo, recOrgId, { kind: "incident.opened", incident: inc, monitor: mon }, [recChannelId], { ...unmetered, allowAlertChannel: policyAt });
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === chEmail)).toHaveLength(0);
    // Clean up open incident so it does not affect later assertions.
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });

  it("classifies real PostgreSQL datatype/constraint rejection as rejected and respects workspace suspension in reconciler", async () => {
    const rejected = await repo.queueAlertDeliveries!([{
      organizationId: recOrgId, projectId: "not-a-uuid", channelId: recChannelId,
      channelName: "Ops Email", channelType: "email", kind: "incident.opened", ok: false, dedupeKey: `bad-${crypto.randomUUID()}`,
    }]);
    expect(rejected).toEqual({ status: "rejected", reason: "constraint_or_invalid" });

    const mon = await setupMonitor("Suspended Reconcile API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    await db.update(schema.incidentUpdate).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));
    await db.execute(sql`INSERT INTO workspace_suspension (organization_id, reason, suspended_by) VALUES (${recOrgId}, 'operator', ${recUserId})`);
    try {
      expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(0);
      expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    } finally {
      await db.execute(sql`DELETE FROM workspace_suspension WHERE organization_id = ${recOrgId}`);
    }
    // After unsuspension, reconciliation delivers the waiting alert cleanly once.
    expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(1);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => [chEmail, subEmail].includes(c[0].to))).toHaveLength(2);
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });

  it("deduplicates concurrent dispatchAlert and reconcileIncidentAlerts subscriber deliveries", async () => {
    const mon = await setupMonitor("Concurrent Dispatch Reconcile API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    await db.update(schema.incidentUpdate).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));

    await Promise.all([
      dispatchAlert(repo, recOrgId, { kind: "incident.opened", incident: inc, monitor: mon }, [recChannelId], unmetered),
      reconcileIncidentAlerts(scopedRepo(), unmetered, 100),
      reconcileIncidentAlerts(scopedRepo(), unmetered, 100),
    ]);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === chEmail)).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === subEmail)).toHaveLength(1);
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });

  it("preserves original transition routingAt across policy retries and retries subscriber policy failures cleanly", async () => {
    const mon = await setupMonitor("Policy Retry Timestamp API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    const originalAt = new Date(Date.now() - 180_000);
    await db.update(schema.incidentUpdate).set({ createdAt: originalAt }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await reconcileIncidentAlerts(
          scopedRepo(),
          {
            ...unmetered,
            allowAlertChannel: async () => { throw new Error("routing down"); },
            canNotifySubscriber: async () => { throw new Error("subscriber policy down"); },
          },
          100,
        ),
      ).toBe(1);
      expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();

      const rows = await repo.incidentDeliveries(recOrgId, inc.id);
      const channelRow = rows.find((d) => d.channelId === recChannelId)!;
      const subRow = rows.find((d) => d.dedupeKey === `alert:${inc.id}:opened:${inc.alertUpdateId}:subscribers`)!;
      expect(channelRow).toMatchObject({ status: "pending", attempts: 0, error: "alert routing policy unavailable" });
      expect(subRow).toMatchObject({ status: "pending", attempts: 0, error: "subscriber policy unavailable" });
      expect(new Date(channelRow.createdAt).getTime()).toBe(originalAt.getTime());

      // While backing off, reconciler skips re-invoking the subscriber row before nextAttemptAt.
      expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(0);
      expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();

      // Advance both retries to due now.
      await db.update(schema.alertDelivery).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(and(eq(schema.alertDelivery.incidentId, inc.id), eq(schema.alertDelivery.status, "pending")));
      const seenAt: Date[] = [];
      const allowChannel = vi.fn(async (_org: string, input: { at: Date }) => { seenAt.push(input.at); return true; });
      await retryDeliveries(repo, 100, { ...unmetered, allowAlertChannel: allowChannel });
      expect(allowChannel).toHaveBeenCalledOnce();
      expect(seenAt[0]!.getTime()).toBe(originalAt.getTime());
      expect(await reconcileIncidentAlerts(scopedRepo(), { ...unmetered, canNotifySubscriber: async () => true }, 100)).toBe(1);
      expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === chEmail)).toHaveLength(1);
      expect(vi.mocked(sendEmail).mock.calls.filter((c) => c[0].to === subEmail)).toHaveLength(1);
    } finally {
      log.mockRestore();
      await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
    }
  });

  it("does not retroactively alert channels or subscribers created after the incident transition", async () => {
    const mon = (await db.insert(schema.monitor).values({
      organizationId: recOrgId, projectId: recProjectId, name: "Retroactive Guard API", target: "https://example.test",
      channelIds: [], status: "down",
    }).returning())[0];
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    await db.update(schema.incidentUpdate).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));

    expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(1);
    expect(vi.mocked(sendEmail).mock.calls.filter((c) => [chEmail, subEmail].includes(c[0].to))).toHaveLength(1);
    vi.mocked(sendEmail).mockClear();

    const lateEmail = `late-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const lateSubEmail = `latesub-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const latePageId = (await db.insert(schema.statusPage).values({
      organizationId: recOrgId, projectId: recProjectId, slug: `late-${crypto.randomUUID().slice(0, 8)}`, title: "Late Page", visibility: "public", createdAt: new Date(),
    }).returning())[0].id;
    await db.insert(schema.alertChannel).values({ organizationId: recOrgId, projectId: recProjectId, name: "Late Channel", type: "email", config: { to: lateEmail }, createdAt: new Date() });
    await db.insert(schema.statusPageComponent).values({ statusPageId: latePageId, monitorId: mon.id, position: 0, visible: true });
    await db.insert(schema.statusSubscriber).values({ statusPageId: latePageId, email: lateSubEmail, token: `tok-${crypto.randomUUID()}`, locale: "en", confirmedAt: new Date() });

    expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(0);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });

  it("refunds email quota when workspace suspension interrupts a newly checkpointed routed delivery", async () => {
    const mon = await setupMonitor("Quota Refund Suspension API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    const keySeen: string[] = [];
    const refunded: string[] = [];
    let checks = 0;
    const raceRepo = new Proxy(repo, {
      get: (target, key) => {
        if (key === "organizationSuspended") {
          return async (id: string) => {
            if (id !== recOrgId) return target.organizationSuspended!(id);
            checks += 1;
            return checks >= 1;
          };
        }
        return (target as never)[key];
      },
    });
    await dispatchAlert(raceRepo, recOrgId, { kind: "incident.opened", incident: inc, monitor: mon }, [recChannelId], {
      ...unmetered,
      allowAlertChannel: async () => true,
      reserveEmailQuotaOnce: async (_org, k) => { keySeen.push(k); return { granted: true, newlyReserved: true }; },
      refundEmailQuotaOnce: async (_org, k) => { refunded.push(k); return true; },
    });
    expect(keySeen).toHaveLength(1);
    expect(refunded).toEqual(keySeen);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });

  it("does not reconcile superseded investigating updates after manual resolution", async () => {
    const mon = await setupMonitor("Superseded Reconcile API");
    const inc = (await repo.openAutoIncident(
      { organizationId: recOrgId, monitorId: mon.id, projectId: recProjectId, title: `${mon.name} is down`, auto: true },
      { status: "investigating", body: "failed" },
    ))!;
    const openedAt = new Date(Date.now() - 180_000);
    await db.update(schema.incidentUpdate).set({ createdAt: openedAt }).where(eq(schema.incidentUpdate.id, inc.alertUpdateId!));
    await db.insert(schema.incidentUpdate).values({
      incidentId: inc.id,
      status: "resolved",
      body: "Operator resolved",
      byPerson: true,
      createdAt: new Date(openedAt.getTime() + 10_000),
    });

    expect(await reconcileIncidentAlerts(scopedRepo(), unmetered, 100)).toBe(0);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    await db.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.incident.id, inc.id));
  });
});
