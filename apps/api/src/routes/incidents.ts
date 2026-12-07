import { zValidator } from "../bounded-validator";
import { Hono } from "hono";
import { z } from "zod";
import { notifyIncidentUpdate } from "../alerts";
import type { AppEnv } from "../env";
import { listedProjects, uuidParams } from "../middleware";
import { audit, auditChanges } from "../audit";
import { runUnsuspendedTransaction } from "../suspension";
import { purgePublicStatus } from "./status";

const visibility = z.enum(["public", "internal"]);
/** Limits for the write-up fields: a short cause and a longer postmortem. */
export const ROOT_CAUSE_MAX = 500;
export const POSTMORTEM_MAX = 20000;

/** Matches "INC-12", "inc12" or "12" against the incident number. */
const asNumber = (q: string) => {
  const m = /^(?:inc-?)?(\d{1,9})$/i.exec(q.trim());
  return m ? Number(m[1]) : null;
};

export const incidents = new Hono<AppEnv>()
  // ?q= filters by incident number (INC-12 or 12) or by a word in the title
  .get("/", async (c) => {
    const list = await c.get("repo").listIncidents(c.get("orgId"), await listedProjects(c));
    const q = c.req.query("q")?.trim();
    if (!q) return c.json(list);
    const n = asNumber(q);
    const needle = q.toLowerCase();
    return c.json(list.filter((i) => (n != null && i.number === n) || i.title.toLowerCase().includes(needle)));
  })
  .post(
    "/",
    zValidator("json", z.object({ title: z.string().min(1).max(200), body: z.string().max(4000).optional(), severity: z.enum(["minor", "major"]).default("major"), monitorId: z.string().uuid().nullish(), visibility: visibility.default("public") })),
    async (c) => {
      const v = c.req.valid("json");
      const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), async (tx) => {
        if (v.monitorId && !(await tx.repo.getMonitor(c.get("orgId"), v.monitorId, c.get("projectScope")))) return null;
        return tx.repo.createIncident(
          { organizationId: c.get("orgId"), monitorId: v.monitorId ?? null, projectId: c.get("projectId"), title: v.title, severity: v.severity, auto: false, assigneeId: c.get("userId") },
          v.body ? { status: "investigating", body: v.body, authorId: c.get("userId"), visibility: v.visibility } : undefined,
        );
      });
      if (!txRes.ok) return txRes.response;
      if (!txRes.value) return c.json({ error: "Monitor not found" }, 404);
      const inc = txRes.value;
      purgePublicStatus();
      await audit(c, "incident.create", { type: "incident", id: inc.id, projectId: inc.projectId ?? null }, auditChanges({ title: v.title, severity: v.severity, monitorId: v.monitorId ?? undefined, body: v.body, visibility: v.visibility }));
      return c.json(inc, 201);
    },
  )
  .get("/:id", uuidParams, async (c) => {
    const repo = c.get("repo");
    const id = c.req.param("id");
    // a project-limited key only sees incidents of its own monitors (or ones not tied to a monitor)
    if (!(await repo.incidentVisible(c.get("orgId"), id, c.get("projectScope")))) return c.json({ error: "Not found" }, 404);
    const d = await repo.incidentDetail(c.get("orgId"), id);
    if (!d) return c.json({ error: "Not found" }, 404);
    const deliveries = await repo.incidentDeliveries(c.get("orgId"), id);
    return c.json({ ...d.incident, updates: d.updates, monitor: d.monitor, assignee: d.assignee, checks: d.checks, deliveries });
  })
  .patch(
    "/:id",
    uuidParams,
    zValidator("json", z.object({ rootCause: z.string().trim().max(ROOT_CAUSE_MAX).nullable().optional(), postmortem: z.string().max(POSTMORTEM_MAX).nullable().optional(), publishPostmortem: z.boolean().optional() })),
    async (c) => {
      const id = c.req.param("id");
      const v = c.req.valid("json");
      // an empty string clears the field, like null
      const blank = (x: string | null | undefined) => (x === undefined ? undefined : x?.trim() ? x : null);
      const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), async (tx) => {
        if (!(await tx.repo.incidentVisible(c.get("orgId"), id, c.get("projectScope")))) return null;
        return tx.repo.updateIncidentWriteUp(c.get("orgId"), id, { rootCause: blank(v.rootCause), postmortem: blank(v.postmortem), publish: v.publishPostmortem });
      });
      if (!txRes.ok) return txRes.response;
      const inc = txRes.value;
      if (!inc) return c.json({ error: "Not found" }, 404);
      // publishing or taking down a postmortem changes the public page at once
      purgePublicStatus();
      await audit(c, "incident.update", { type: "incident", id: inc.id, projectId: inc.projectId ?? null }, auditChanges(v));
      return c.json(inc);
    },
  )
  .post(
    "/:id/updates",
    uuidParams,
    zValidator("json", z.object({ status: z.enum(["investigating", "identified", "monitoring", "resolved"]), body: z.string().min(1).max(4000), visibility: visibility.default("public") })),
    async (c) => {
      const v = c.req.valid("json");
      const id = c.req.param("id");
      // the resolution is what subscribers are mailed about, so it cannot be kept internal
      if (v.status === "resolved" && v.visibility === "internal") return c.json({ error: "A resolved update must be public" }, 400);
      const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), async (tx) => {
        if (!(await tx.repo.incidentVisible(c.get("orgId"), id, c.get("projectScope")))) return null;
        return tx.repo.postIncidentUpdate(c.get("orgId"), id, { ...v, authorId: c.get("userId") });
      });
      if (!txRes.ok) return txRes.response;
      const r = txRes.value;
      if (!r) return c.json({ error: "Not found" }, 404);
      purgePublicStatus();
      // the update's text is not recorded, only its status and visibility
      await audit(c, v.status === "resolved" ? "incident.resolve" : "incident.update", { type: "incident", id: r.incident.id, projectId: r.incident.projectId ?? null }, auditChanges({ status: v.status, body: v.body, visibility: v.visibility }));
      // internal updates stay inside the team: no subscriber email
      if (r.update.visibility === "public") await notifyIncidentUpdate(c.get("repo"), r.incident, v, c.get("entitlements"));
      return c.json(r.update, 201);
    },
  )
  .post("/:id/ack", uuidParams, async (c) => {
    const id = c.req.param("id");
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), async (tx) => {
      if (!(await tx.repo.incidentVisible(c.get("orgId"), id, c.get("projectScope")))) return null;
      return tx.repo.acknowledgeIncident(c.get("orgId"), id, c.get("userId"));
    });
    if (!txRes.ok) return txRes.response;
    const inc = txRes.value;
    if (!inc) return c.json({ error: "Not found" }, 404);
    await audit(c, "incident.acknowledge", { type: "incident", id: inc.id, projectId: inc.projectId ?? null });
    return c.json(inc);
  });
