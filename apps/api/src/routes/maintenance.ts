import { zValidator } from "../bounded-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { requireManager, uuidParams } from "../middleware";
import { audit, auditChanges } from "../audit";
import { runUnsuspendedTransaction } from "../suspension";

const timeZone = z.string().max(100).refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return value === "UTC" || value.includes("/"); } catch { return false; }
}, "Use an IANA time zone such as America/Toronto or UTC");

export const maintenanceCreateSchema = z.object({
  name: z.string().min(1).max(120).describe("Maintenance name shown in the dashboard, public status page and reminders."),
  startsAt: z.coerce.date().describe("First start as an ISO 8601 instant with UTC offset."),
  endsAt: z.coerce.date().describe("First end after startsAt; sets fixed elapsed duration for each recurrence, up to 24 hours for recurring windows."),
  monitorIds: z.array(z.string().uuid()).max(500).default([]).describe("Monitor UUIDs from this project; empty or omitted covers all project monitors."),
  recurrence: z.object({ frequency: z.enum(["daily", "weekly"]).describe("Every day or every seven days at the first start’s local time."), timeZone: timeZone.describe("IANA time zone such as America/Toronto, or UTC."), until: z.string().datetime({ offset: true }).describe("Inclusive last allowed start instant, within 366 days after startsAt.") }).nullable().optional().describe("Null or omitted schedules one window; otherwise a bounded daily/weekly series. DST gaps shift forward and overlaps choose the later instant."),
}).superRefine((v, ctx) => {
  if (v.endsAt <= v.startsAt) ctx.addIssue({ code: "custom", message: "End must be after start", path: ["endsAt"] });
  if (v.recurrence) {
    const until = new Date(v.recurrence.until).getTime();
    if (until < +v.startsAt || until - +v.startsAt > 366 * 86400_000) ctx.addIssue({ code: "custom", message: "Repeat until must be within 366 days after the first start", path: ["recurrence", "until"] });
    if (+v.endsAt - +v.startsAt > 86400_000) ctx.addIssue({ code: "custom", message: "A recurring window may last at most 24 hours", path: ["endsAt"] });
  }
});

/** JSON Schema cannot represent Date inputs; expose ISO strings while retaining REST's refinements/output. */
export const maintenanceMcpSchema = maintenanceCreateSchema.safeExtend({
  startsAt: z.string().datetime({ offset: true }).transform((v) => new Date(v)).describe("First start as an ISO 8601 instant with UTC offset."),
  endsAt: z.string().datetime({ offset: true }).transform((v) => new Date(v)).describe("First end after startsAt; recurring windows retain this elapsed duration, up to 24 hours."),
});

export const maintenance = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await c.get("repo").listMaintenance(c.get("orgId"), c.get("projectId"))))
  .post("/", zValidator("json", maintenanceCreateSchema), async (c) => {
    const v = c.req.valid("json");
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), async (tx) => {
      // Never attach monitors from another workspace/project to a generated series.
      if (v.monitorIds.length) {
        const owned = await tx.repo.ownedMonitorIds(c.get("orgId"), v.monitorIds, [c.get("projectId")]);
        if (new Set(v.monitorIds).size !== owned.length) return null;
      }
      return tx.repo.createMaintenance(c.get("orgId"), c.get("projectId"), v);
    });
    if (!txRes.ok) return txRes.response;
    if (!txRes.value) return c.json({ error: "Monitors must belong to this project" }, 400);
    const created = txRes.value;
    await audit(c, "maintenance.create", { type: "maintenance", id: created.id }, auditChanges(v, { frequency: v.recurrence?.frequency ?? null }));
    return c.json(created, 201);
  })
  // one window by id, also an ended one far down the capped list (the Terraform provider reads windows this way)
  .get("/:id", uuidParams, async (c) => {
    const row = await c.get("repo").getMaintenance(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    return row ? c.json(row) : c.json({ error: "Not found" }, 404);
  })
  // end, skip and cancel stay idempotent; an audit event is written only when a window actually changed, in its own project
  .post("/:id/end", uuidParams, requireManager, async (c) => {
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) => tx.repo.endMaintenance(c.get("orgId"), c.req.param("id"), c.get("projectScope")));
    if (!txRes.ok) return txRes.response;
    const [ended] = txRes.value;
    if (ended) await audit(c, "maintenance.update", { type: "maintenance", id: ended.id, projectId: ended.projectId }, auditChanges({ endsAt: true }));
    return c.json({ ok: true });
  })
  .delete("/series/:id", uuidParams, requireManager, async (c) => {
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) => tx.repo.cancelMaintenanceSeries(c.get("orgId"), c.req.param("id"), c.get("projectScope")));
    if (!txRes.ok) return txRes.response;
    const changed = txRes.value;
    if (changed.length) await audit(c, "maintenance.delete", { type: "maintenance_series", id: c.req.param("id"), projectId: changed[0].projectId }, auditChanges({}, { count: changed.length }));
    return c.body(null, 204);
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) => tx.repo.deleteMaintenance(c.get("orgId"), c.req.param("id"), c.get("projectScope")));
    if (!txRes.ok) return txRes.response;
    const [removed] = txRes.value;
    if (removed) await audit(c, "maintenance.delete", { type: "maintenance", id: removed.id, projectId: removed.projectId });
    return c.body(null, 204);
  });
