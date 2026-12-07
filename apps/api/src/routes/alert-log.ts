import { zValidator } from "../bounded-validator";
import { Hono } from "hono";
import { z } from "zod";
import { eventOf, executeReplayDelivery, languageFor, withProject } from "../alerts";
import type { AppEnv } from "../env";
import { requireManager, uuidParams } from "../middleware";
import { allow } from "../ratelimit";
import { audit, auditChanges } from "../audit";
import { runUnsuspendedTransaction, suspendedResponse, workspaceSuspended } from "../suspension";

/** Alert delivery history and manual replay for the current project, newest first. */
export const alertLog = new Hono<AppEnv>()
  .get(
    "/",
    zValidator("query", z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      before: z.string().datetime().optional(), // legacy timestamp cursor
      beforeId: z.string().uuid().optional(), // preferred stable keyset cursor
    })),
    async (c) => {
      const { limit, before, beforeId } = c.req.valid("query");
      return c.json(await c.get("repo").listDeliveries(c.get("orgId"), c.get("projectId"), {
        limit, before: before && !beforeId ? new Date(before) : undefined, beforeId,
      }));
    },
  )
  .post("/:id/replay", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const projectId = c.get("projectId");
    const id = c.req.param("id");
    if (!(await allow(repo, `alertreplay:${c.get("userId")}`, 20, 600))) {
      return c.json({ error: "Too many replay requests, try again in a few minutes" }, 429);
    }
    if (!repo.getDelivery || !repo.getDeliveryContext || !repo.queueAlertDeliveries) {
      return c.json({ error: "Delivery replay requires PostgreSQL repository support" }, 503);
    }
    const scoped = await repo.getDelivery(orgId, projectId, id);
    if (!scoped) return c.json({ error: "Not found" }, 404);
    if (scoped.status !== "failed") {
      return c.json({ error: "Only failed alert deliveries can be replayed", code: "delivery_not_failed" }, 409);
    }
    const ctx = await repo.getDeliveryContext(orgId, id);
    if (!ctx || !ctx.incident || !ctx.monitor || !ctx.channel) {
      return c.json({ error: "Original incident, monitor, or channel is no longer available", code: "replay_context_missing" }, 409);
    }
    if (!ctx.channel.enabled) {
      return c.json({ error: "Target notification channel is disabled", code: "channel_disabled" }, 409);
    }
    const scope = c.get("projectScope");
    if (scope && (!ctx.delivery.projectId || !scope.includes(ctx.delivery.projectId))) {
      return c.json({ error: "Not found" }, 404);
    }
    if (ctx.channel.organizationId !== orgId || (ctx.channel.projectId != null && ctx.channel.projectId !== ctx.monitor.projectId)) {
      return c.json({ error: "Not found" }, 404);
    }
    const database = c.get("database");
    if (!database.transaction) return c.json({ error: "Delivery replay requires transactional database support" }, 503);

    // Insert directly in `sending` state inside an unsuspended transaction so an interrupted
    // or suspended replay never leaves an orphan `pending` delivery queued for background retry.
    const txRow = await runUnsuspendedTransaction(c, orgId, async (tx) => {
      const rows = await tx.query<{ id: string; created_at: Date | string }>(
        `INSERT INTO alert_delivery (
           organization_id, project_id, channel_id, channel_name, channel_type, kind,
           incident_id, monitor_name, ok, status, claimed_at, attempts, target_user_id, replayed_from_id, dedupe_key
         ) VALUES ($1::text, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::uuid, $8::text, false, 'sending', now(), 0, $9::text, $10::uuid, $11::text)
         RETURNING id, created_at`,
        [
          orgId,
          ctx.delivery.projectId,
          ctx.delivery.channelId,
          ctx.channel!.name,
          ctx.delivery.channelType,
          ctx.delivery.kind,
          ctx.delivery.incidentId,
          ctx.delivery.monitorName,
          ctx.delivery.targetUserId ?? null,
          ctx.delivery.id,
          `replay:${ctx.delivery.id}:${crypto.randomUUID()}`,
        ],
      );
      return rows[0] ?? null;
    });
    if (!txRow.ok) return txRow.response;
    const claimed = txRow.value;
    if (!claimed) return c.json({ error: "Could not queue delivery replay" }, 503);

    const ev = await withProject(repo, orgId, eventOf(ctx.delivery.kind, ctx.incident, ctx.monitor, ctx.delivery.kind === "incident.escalated" ? ctx.incident.escalationLevel : ctx.incident.reminderCount));
    const lang = await languageFor(repo, ctx.channel);
    await audit(c, "alert_delivery.replay", { type: "alert_delivery", id: ctx.delivery.id, projectId: ctx.delivery.projectId });

    const beforeSend = async () => !(await database.transaction!(async (scopedTx) => {
      const org = await scopedTx.query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text FOR KEY SHARE`, [orgId]);
      if (!org.length) return true;
      return workspaceSuspended((sql, params) => scopedTx.query(sql, params), orgId);
    }));

    const outcome = await executeReplayDelivery(
      repo,
      orgId,
      { id: claimed.id, kind: ctx.delivery.kind, attempts: 0, emailQuotaAttempted: false, createdAt: new Date(claimed.created_at) },
      ctx.channel,
      ev,
      lang,
      c.get("entitlements"),
      beforeSend,
    );
    if (outcome.status === "sent") return c.json({ ok: true, deliveryId: claimed.id });
    if (outcome.suspended) return suspendedResponse(c);
    if (outcome.status === "skipped") return c.json({ error: outcome.error ?? "Delivery skipped", deliveryId: claimed.id }, 409);
    return c.json({ error: outcome.error ?? "Delivery failed", deliveryId: claimed.id }, 502);
  });

/** Workspace preferences. */
export const settings = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await c.get("repo").getSettings(c.get("orgId"))))
  .patch(
    "/",
    requireManager,
    zValidator("json", z.object({ alertLogRetentionDays: z.number().int().min(1).max(365).optional(), checkRetentionDays: z.number().int().min(1).max(365).optional(), incidentRetentionDays: z.number().int().min(30).max(3650).optional(), monthlyReport: z.boolean().optional() })),
    async (c) => {
      if (c.get("projectScope")) return c.json({ error: "This API key is limited to specific projects" }, 403);
      const v = c.req.valid("json");
      if (Object.values(v).every((x) => x === undefined)) return c.json({ error: "No changes" }, 400);
      const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) => tx.repo.saveSettings(c.get("orgId"), v));
      if (!txRes.ok) return txRes.response;
      const saved = txRes.value;
      await audit(c, "workspace.settings.update", { type: "workspace", id: c.get("orgId"), projectId: null }, auditChanges(v));
      return c.json(saved);
    },
  );
