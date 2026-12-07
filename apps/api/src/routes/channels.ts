import { zValidator } from "../bounded-validator";
import { Hono } from "hono";
import { z } from "zod";
import { deliver, safeDeliveryReason } from "../alerts";
import { apnsConfigured } from "../apns";
import type { AppEnv } from "../env";
import { isManager, requireManager, uuidParams } from "../middleware";
import { WorkspaceSuspendedError, type AlertChannel } from "@montral/repo";
import { audit, auditChanges } from "../audit";
import { urlProblem } from "../netguard";
import { MASK, maskConfig, restoreConfig, sameJson } from "../secrets";
import { suspendedResponse, workspaceSuspended } from "../suspension";

const TYPES = ["email", "slack", "telegram", "webhook", "pagerduty", "lark", "push", "discord", "teams", "ntfy", "googlechat", "mattermost", "gotify", "pushover"] as const;
type ChannelType = (typeof TYPES)[number];

const url = z.string().trim().max(2000).url().refine((u) => /^https?:\/\//i.test(u), "Must be an http(s) URL");
/** What each channel type needs; anything else in `config` is dropped. */
const CONFIG: Record<ChannelType, z.ZodType<Record<string, unknown>>> = {
  email: z.object({ to: z.string().trim().max(254).email() }),
  slack: z.object({ url }),
  discord: z.object({ url }),
  teams: z.object({ url }),
  ntfy: z.object({
    url: url.refine((v) => { const u = new URL(v); return u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password; }, "Use the server origin without a topic, query or credentials"),
    topic: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Use 1–64 letters, digits, underscores or hyphens"),
    // printable ASCII only: anything else cannot be sent in a header and would surface as "Could not reach host"; empty clears it
    token: z.string().trim().max(500).regex(/^[\x20-\x7E]*$/, "Use printable ASCII characters only").transform((v) => v || undefined).optional(),
    priority: z.enum(["1", "2", "3", "4", "5"]).default("3"),
  }).refine((v) => !v.token || v.url.toLowerCase().startsWith("https://"), { path: ["token"], message: "An access token is only sent to an https:// server" }),
  /** an incoming webhook of a Chat space: always https://chat.googleapis.com/v1/spaces/<space>/messages?key=…&token=… */
  googlechat: z.object({
    url: url.refine((v) => {
      const u = new URL(v);
      return u.protocol === "https:" && u.host === "chat.googleapis.com" && /^\/v1\/spaces\/[^/]+\/messages$/.test(u.pathname) && u.searchParams.has("key") && u.searchParams.has("token") && !u.username && !u.password && !u.hash;
    }, "Use the webhook URL Google Chat gives you (https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…)"),
  }),
  /** self-hosted: any server the SSRF guard allows, http included; the hook id in the path is the credential */
  mattermost: z.object({
    url: url.refine((v) => { const u = new URL(v); return /\/hooks\/[A-Za-z0-9]+$/.test(u.pathname) && !u.username && !u.password && !u.hash; }, "Use the incoming webhook URL (https://<your server>/hooks/<id>)"),
  }),
  /** the server's base URL (a reverse-proxy path prefix is fine); the token travels in a header, so only to https */
  gotify: z.object({
    url: url.refine((v) => { const u = new URL(v); return !u.search && !u.hash && !u.username && !u.password && !/\/message\/?$/.test(u.pathname); }, "Use the server URL without /message, a query or credentials")
      .refine((v) => v.toLowerCase().startsWith("https://"), "An application token is only sent to an https:// server"),
    token: z.string().trim().min(1).max(200).regex(/^[\x21-\x7E]+$/, "Use the application token as shown in Gotify"),
  }),
  /** Pushover's app tokens and user/group keys are 30 letters and digits; devices are comma-separated names of up to 25 */
  pushover: z.object({
    token: z.string().trim().regex(/^[A-Za-z0-9]{30}$/, "Use the 30-character application token"),
    userKey: z.string().trim().regex(/^[A-Za-z0-9]{30}$/, "Use the 30-character user or group key"),
    device: z.string().trim().max(200).regex(/^([A-Za-z0-9_-]{1,25}(,[A-Za-z0-9_-]{1,25})*)?$/, "Use device names (letters, digits, _ or -), comma-separated").transform((v) => v || undefined).optional(),
  }),
  webhook: z.object({
    url,
    secret: z.string().trim().max(200).regex(/^[\x20-\x7E]*$/, "Use printable ASCII characters only").transform((v) => v || undefined).refine((v) => !v || v.length >= 16, "Signing secret must be at least 16 characters").optional(),
  }),
  lark: z.object({ url, secret: z.string().max(200).optional() }),
  telegram: z.object({ botToken: z.string().trim().min(1).max(200), chatId: z.string().trim().min(1).max(100) }),
  pagerduty: z.object({ routingKey: z.string().trim().min(1).max(200) }),
  /** every member's registered phones; nothing to configure */
  push: z.object({}),
};
/** Exported for unit tests of the per-type settings. */
export const parseConfig = (type: ChannelType, config: unknown) => CONFIG[type].safeParse(config);
const configError = (e: z.ZodError) => `Invalid channel settings: ${e.issues.map((i) => `${i.path.join(".") || "config"} ${i.message}`).join("; ")}`;

/** A webhook-style URL must point at a public address (see netguard.ts). */
async function configProblem(config: Record<string, unknown>): Promise<string | null> {
  return typeof config.url === "string" ? urlProblem(config.url) : null;
}

const body = z.object({
  type: z.enum(TYPES),
  name: z.string().min(1).max(80),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
  /** New monitors of this project start out alerting this channel. */
  autoEnable: z.boolean().default(false),
  /** "workspace" (default): shared by every project. "project": only the active project. */
  scope: z.enum(["workspace", "project"]).default("workspace"),
});

/** Credentials in the settings are shown to owners and admins only. Previous rotated secrets stay masked for everyone. */
const shown = async <T extends { config: unknown }>(c: Parameters<typeof isManager>[0], rows: T[]) =>
  (await isManager(c))
    ? rows.map((r) => {
        const cfg = r.config as Record<string, unknown>;
        return typeof cfg?.previousSecret === "string" ? { ...r, config: { ...cfg, previousSecret: MASK } } : r;
      })
    : rows.map((r) => ({ ...r, config: maskConfig(r.config as Record<string, unknown>) }));

export const channels = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await shown(c, await c.get("repo").listChannels(c.get("orgId"), c.get("projectId")))))
  .post("/", requireManager, zValidator("json", body), async (c) => {
    const v = c.req.valid("json");
    if (v.type === "push" && !apnsConfigured()) return c.json({ error: "Push notifications are not set up on this server. Configure APNs first (see the self-hosting docs).", code: "push_not_configured" }, 400);
    const cfg = parseConfig(v.type, v.config);
    if (!cfg.success) return c.json({ error: configError(cfg.error) }, 400);
    const refused = await configProblem(cfg.data);
    if (refused) return c.json({ error: refused, code: "target_not_allowed" }, 400);
    // a key limited to some projects cannot create what other projects would share
    const projectId = v.scope === "project" || c.get("projectScope") ? c.get("projectId") : null;
    const { scope: _scope, ...channel } = v;
    let created: AlertChannel;
    try {
      created = await c.get("repo").createChannel(c.get("orgId"), projectId, { ...channel, config: cfg.data });
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      throw error;
    }
    // "config" is recorded by name only: it holds webhook URLs, bot tokens and routing keys
    await audit(c, "channel.create", { type: "channel", id: created.id, projectId }, auditChanges(v));
    return c.json((await shown(c, [created]))[0], 201);
  })
  .patch("/:id", uuidParams, zValidator("json", z.object({ name: z.string().min(1).max(80).optional(), enabled: z.boolean().optional(), autoEnable: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() })), async (c) => {
    const repo = c.get("repo");
    const patch = c.req.valid("json");
    if (patch.config) {
      // the settings are checked against the channel's own type
      const current = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      // placeholders stand for the stored credential; settings that end up identical are not a change
      const next = restoreConfig(patch.config, current.config as Record<string, unknown>);
      if (sameJson(next, current.config)) delete patch.config;
      else {
        // where alerts go (and the credentials used) is a manager's call; a member may still rename or toggle
        if (!(await isManager(c))) return c.json({ error: "Only workspace owners and admins can change a channel's destination" }, 403);
        const cfg = parseConfig(current.type as ChannelType, next);
        if (!cfg.success) return c.json({ error: configError(cfg.error) }, 400);
        const refused = await configProblem(cfg.data);
        if (refused) return c.json({ error: refused, code: "target_not_allowed" }, 400);
        const curCfg = current.config as Record<string, unknown>;
        if (current.type === "webhook" && cfg.data.secret && cfg.data.secret === curCfg.secret && curCfg.previousSecret) {
          patch.config = {
            ...cfg.data,
            previousSecret: curCfg.previousSecret,
            ...(curCfg.previousSecretExpiresAt ? { previousSecretExpiresAt: curCfg.previousSecretExpiresAt } : {}),
          };
        } else {
          patch.config = cfg.data;
        }
      }
    }
    let row: Awaited<ReturnType<typeof repo.updateChannel>>;
    try {
      row = await repo.updateChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"), patch);
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      throw error;
    }
    if (!row) return c.json({ error: "Not found" }, 404);
    await audit(c, "channel.update", { type: "channel", id: row.id, projectId: row.projectId }, auditChanges(patch));
    return c.json((await shown(c, [row]))[0]);
  })
  // sends a harmless test message so people can verify the destination before an outage
  .post("/:id/test", uuidParams, async (c) => {
    const repo = c.get("repo");
    // each call makes an outbound request to a destination of the caller's choosing
    if (!(await repo.withinLimit(`chtest:${c.get("userId")}`, 20, 600))) return c.json({ error: "Too many test messages, try again in a few minutes" }, 429);
    const ch = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!ch) return c.json({ error: "Not found" }, 404);
    // The provider call is an external side effect: serialize against workspace suspension on the organization row
    // lock immediately before dispatch so concurrent suspension commits prevent outbound provider I/O.
    const database = c.get("database");
    if (!database.transaction) return c.json({ error: "Channel test dispatch requires transactional database support" }, 503);
    const blocked = await database.transaction(async (scoped) => {
      const org = await scoped.query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text FOR KEY SHARE`, [ch.organizationId]);
      if (!org.length) return true;
      return workspaceSuspended((sql, params) => scoped.query(sql, params), ch.organizationId);
    });
    if (blocked) return suspendedResponse(c);
    const log = (error: string | null) =>
      repo.logDeliveries([{ organizationId: ch.organizationId, projectId: ch.projectId, channelId: ch.id, channelName: ch.name, channelType: ch.type, kind: "test", ok: !error, error, statusMessage: error && (error.startsWith("skipped:") ? error : `failed: ${error}`), status: !error ? "sent" : error.startsWith("skipped:") ? "skipped" : "failed" }]);
    try {
      await deliver(ch, { kind: "incident.resolved", incident: { id: crypto.randomUUID(), title: "Test alert" }, monitor: { name: "Montral test", target: "" }, test: true }, "🔔 Test alert from Montral — this channel is connected.", "en", repo);
      await log(null);
      return c.json({ ok: true });
    } catch (e) {
      // SMTP, push and third-party webhook exceptions can include credentials,
      // private recipients, and token-bearing destination paths. Never relay or
      // persist raw provider errors via this user-triggered test endpoint.
      const error = safeDeliveryReason(e);
      await log(error).catch(() => console.error("channel test delivery audit unavailable"));
      return c.json({ error }, 502);
    }
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const id = c.req.param("id");
    const scope = c.get("projectScope");
    const existing = await repo.getChannel(c.get("orgId"), id, scope);
    // Workspace channels are readable by a scoped grant, but only an unrestricted manager may mutate them.
    if (!existing || (scope && (existing.projectId == null || !scope.includes(existing.projectId)))) return c.body(null, 204);
    // a channel some monitors still alert through is only removed once they have let go of it
    const consumers = await repo.monitorsUsingChannel(c.get("orgId"), id);
    if (scope && consumers.some((m) => m.projectId == null || !scope.includes(m.projectId))) {
      return c.json({ error: "This channel is still used by monitors. Remove their channel references before deleting it.", code: "channel_in_use" }, 409);
    }
    const using = consumers.map(({ id, name }) => ({ id, name }));
    if (using.length) {
      const names = using.slice(0, 5).map((m) => m.name).join(", ") + (using.length > 5 ? ", …" : "");
      return c.json({ error: `This channel is used by ${using.length} monitor${using.length === 1 ? "" : "s"} (${names}). Turn it off on ${using.length === 1 ? "that monitor" : "those monitors"} before removing it.`, code: "channel_in_use", monitors: using }, 409);
    }
    try {
      await repo.deleteChannel(c.get("orgId"), id, c.get("projectScope"));
    } catch (error) {
      if (error instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      throw error;
    }
    if (!existing) return c.json({ error: "Not found" }, 404);
    await audit(c, "channel.delete", { type: "channel", id: existing.id, projectId: existing.projectId }, auditChanges({}, { name: existing.name, type: existing.type }));
    return c.body(null, 204);
  })
  /** Rotate a webhook channel's Standard Webhooks HMAC signing secret with an optional dual-key overlap window. */
  .post("/:id/rotate-secret", uuidParams, requireManager, zValidator("json", z.object({ overlapHours: z.number().int().min(0).max(168).default(24) }).optional()), async (c) => {
    const repo = c.get("repo");
    const id = c.req.param("id");
    const orgId = c.get("orgId");
    const scope = c.get("projectScope");
    const existing = await repo.getChannel(orgId, id, scope);
    if (!existing || (scope && (existing.projectId == null || !scope.includes(existing.projectId)))) {
      return c.json({ error: "Not found" }, 404);
    }
    if (existing.type !== "webhook") {
      return c.json({ error: "Signing secret rotation is supported on webhook channels only" }, 400);
    }
    const { overlapHours = 24 } = c.req.valid("json") ?? {};
    const randomBytes = crypto.getRandomValues(new Uint8Array(32));
    const nextSecret = `whsec_${Buffer.from(randomBytes).toString("base64")}`;
    const database = c.get("database");
    if (!database.transaction) return c.json({ error: "Secret rotation requires transactional database support" }, 503);
    const rotated = await database.transaction(async (scoped) => {
      const org = await scoped.query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text FOR KEY SHARE`, [orgId]);
      if (!org.length || await workspaceSuspended((sql, params) => scoped.query(sql, params), orgId)) {
        return { suspended: true as const };
      }
      const locked = await scoped.query<{ config: Record<string, unknown> }>(
        `SELECT config FROM alert_channel WHERE id = $1::uuid AND organization_id = $2::text FOR UPDATE`,
        [id, orgId],
      );
      if (!locked.length) return { suspended: false as const, missing: true as const };
      const cur = locked[0].config ?? {};
      const curSecret = typeof cur.secret === "string" && cur.secret.length > 0 ? cur.secret : undefined;
      const expiresAt = curSecret && overlapHours > 0 ? new Date(Date.now() + overlapHours * 3600_000).toISOString() : null;
      const nextCfg: Record<string, unknown> = { ...cur, secret: nextSecret };
      if (expiresAt && curSecret) {
        nextCfg.previousSecret = curSecret;
        nextCfg.previousSecretExpiresAt = expiresAt;
      } else {
        delete nextCfg.previousSecret;
        delete nextCfg.previousSecretExpiresAt;
      }
      await scoped.query(
        `UPDATE alert_channel SET config = $1::jsonb WHERE id = $2::uuid AND organization_id = $3::text`,
        [JSON.stringify(nextCfg), id, orgId],
      );
      return { suspended: false as const, missing: false as const, expiresAt };
    });
    if (rotated.suspended) return suspendedResponse(c);
    if (rotated.missing) return c.json({ error: "Not found" }, 404);
    await audit(c, "channel.secret_rotate", { type: "channel", id: existing.id, projectId: existing.projectId }, auditChanges({ expiresInHours: overlapHours }));
    return c.json({ id: existing.id, secret: nextSecret, previousExpiresAt: rotated.expiresAt });
  });
