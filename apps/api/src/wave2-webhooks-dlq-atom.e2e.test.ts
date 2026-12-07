import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "@montral/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { unmetered } from "./entitlements";
import { montralEdition } from "./montral-edition";
import { configureNetGuard } from "./netguard";
import { migrateMontralSchema } from "./schema-migrate";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave2-e2e-test-auth-value-01",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

describe.skipIf(!url)("Wave 2: Standard Webhooks rotation, inbox token overlap, DLQ replay, and Atom feeds", () => {
  it("verifies signed webhook rotation, inbox overlap expiry, suspension-fenced delivery replay, and Atom feed gating", async () => {
    const db = openDatabase(url!, { max: 2 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const received: { body: string; headers: Record<string, string | string[] | undefined> }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push({ body: Buffer.concat(chunks).toString("utf8"), headers: req.headers });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const hookUrl = `http://127.0.0.1:${port}/webhook`;

    const call = async (cookie: string, method: string, path: string, body?: unknown, ip = "198.51.100.243") => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: { cookie, origin, "x-forwarded-for": ip, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env as never,
      );
      const text = await r.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch { /* xml or empty */ }
      return {
        status: r.status,
        headers: r.headers,
        text,
        body: parsed,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };

    const signup = async (tag: string, ip: string) => {
      const r = await call("", "POST", "/auth/sign-up/email", {
        email: `w2-${tag}-${crypto.randomUUID()}@example.com`,
        name: `User ${tag}`,
        password: "correct horse battery",
      }, ip);
      expect(r.status).toBe(200);
      return r.cookie;
    };

    try {
      const ownerCookie = await signup("owner", "198.51.100.243");
      const otherCookie = await signup("other", "198.51.100.244");
      const orgId = (await call(ownerCookie, "GET", "/me")).body.organization.id as string;

      // 1. Webhook channel signing secret creation + overlap rotation + dual signature delivery
      const chRes = await call(ownerCookie, "POST", "/channels", {
        type: "webhook",
        name: "Signed Webhook",
        config: { url: hookUrl },
      });
      expect(chRes.status).toBe(201);
      const channelId = chRes.body.id as string;

      const rot1 = await call(ownerCookie, "POST", `/channels/${channelId}/rotate-secret`, { overlapHours: 24 });
      expect(rot1.status).toBe(200);
      expect(rot1.body.secret).toMatch(/^whsec_/);
      expect(rot1.body.previousExpiresAt).toBeNull();

      const rot2 = await call(ownerCookie, "POST", `/channels/${channelId}/rotate-secret`, { overlapHours: 24 });
      expect(rot2.status).toBe(200);
      expect(rot2.body.secret).toMatch(/^whsec_/);
      expect(rot2.body.secret).not.toBe(rot1.body.secret);
      expect(typeof rot2.body.previousExpiresAt).toBe("string");

      // Previous rotated secret stays masked even for owners/managers on GET /channels
      const channelsList = await call(ownerCookie, "GET", "/channels");
      expect(channelsList.status).toBe(200);
      const listedCh = (channelsList.body as any[]).find((x) => x.id === channelId);
      expect(listedCh.config.previousSecret).toBe("••••••••");

      // Cross-tenant rotate blocked with 404
      expect((await call(otherCookie, "POST", `/channels/${channelId}/rotate-secret`, { overlapHours: 12 }, "198.51.100.244")).status).toBe(404);

      const testSend = await call(ownerCookie, "POST", `/channels/${channelId}/test`);
      expect(testSend.status).toBe(200);
      expect(received).toHaveLength(1);
      const whId = String(received[0].headers["webhook-id"] ?? "");
      const whTs = String(received[0].headers["webhook-timestamp"] ?? "");
      const whSig = String(received[0].headers["webhook-signature"] ?? "");
      expect(whId).toMatch(/^msg_/);
      expect(whTs).toMatch(/^\d+$/);
      const sigParts = whSig.split(" ");
      expect(sigParts).toHaveLength(2);
      const expectedCur = `v1,${createHmac("sha256", Buffer.from(rot2.body.secret.slice(6), "base64")).update(`${whId}.${whTs}.${received[0].body}`).digest("base64")}`;
      const expectedPrev = `v1,${createHmac("sha256", Buffer.from(rot1.body.secret.slice(6), "base64")).update(`${whId}.${whTs}.${received[0].body}`).digest("base64")}`;
      expect(sigParts[0]).toBe(expectedCur);
      expect(sigParts[1]).toBe(expectedPrev);

      // 2. Inbound webhook inbox token overlap rotation & expiry
      const createdInbox = await call(ownerCookie, "POST", "/hooks/inboxes", { name: "Payment Hooks" });
      expect(createdInbox.status).toBe(201);
      const inboxId = createdInbox.body.id as string;
      const oldPath = createdInbox.body.path as string;

      const rotatedInbox = await call(ownerCookie, "POST", `/hooks/inboxes/${inboxId}/rotate-token`, { overlapHours: 24 });
      expect(rotatedInbox.status).toBe(200);
      expect(typeof rotatedInbox.body.previousExpiresAt).toBe("string");
      const newPath = rotatedInbox.body.path as string;
      expect(newPath).not.toBe(oldPath);

      // Both old and new paths accept events during overlap
      expect((await app.fetch(new Request(`${origin}${oldPath}`, { method: "POST", body: "v1" }), env as never)).status).toBe(202);
      expect((await app.fetch(new Request(`${origin}${newPath}`, { method: "POST", body: "v2" }), env as never)).status).toBe(202);

      // Expire the previous token and verify old URL rejects with 404 while new URL works
      await db.query(`UPDATE montral_hook_inbox SET previous_token_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1::uuid`, [inboxId]);
      expect((await app.fetch(new Request(`${origin}${oldPath}`, { method: "POST", body: "stale" }), env as never)).status).toBe(404);
      expect((await app.fetch(new Request(`${origin}${newPath}`, { method: "POST", body: "fresh" }), env as never)).status).toBe(202);

      // Zero-hour rotation revokes immediately
      const zeroRot = await call(ownerCookie, "POST", `/hooks/inboxes/${inboxId}/rotate-token`, { overlapHours: 0 });
      expect(zeroRot.status).toBe(200);
      expect(zeroRot.body.previousExpiresAt).toBeNull();
      expect((await app.fetch(new Request(`${origin}${newPath}`, { method: "POST", body: "revoked" }), env as never)).status).toBe(404);

      // 3. Dead-letter marking & suspension-fenced delivery replay
      const monRes = await call(ownerCookie, "POST", "/monitors", { name: "Replay API", type: "http", target: hookUrl });
      expect(monRes.status).toBe(201);
      const monitorId = monRes.body.id as string;
      const incRes = await call(ownerCookie, "POST", "/incidents", { title: "DB stall", severity: "major", monitorId });
      expect(incRes.status).toBe(201);
      const incidentId = incRes.body.id as string;

      const project = (await call(ownerCookie, "GET", "/projects")).body[0];
      const [dlqRow] = await db.query<{ id: string }>(
        `INSERT INTO alert_delivery (organization_id, project_id, channel_id, channel_name, channel_type, kind, incident_id, monitor_name, ok, error, status, status_message, attempts, dead_lettered_at)
         VALUES ($1, $2, $3, 'Signed Webhook', 'webhook', 'incident.opened', $4, 'Replay API', false, 'HTTP 500', 'failed', 'failed: HTTP 500 (gave up after 3 attempts)', 3, NOW())
         RETURNING id`,
        [orgId, project.id, channelId, incidentId],
      );

      // Cross-tenant replay denied with 404
      expect((await call(otherCookie, "POST", `/alert-log/${dlqRow.id}/replay`, undefined, "198.51.100.244")).status).toBe(404);

      // Suspended workspace cannot replay OR rotate secrets (fail-closed before outbound HTTP)
      const receivedBeforeSuspend = received.length;
      await db.query(`INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1, 'abuse', 'Abuse check', 'op')`, [orgId]);
      expect((await call(ownerCookie, "POST", `/channels/${channelId}/rotate-secret`, { overlapHours: 12 })).status).toBe(403);
      expect((await call(ownerCookie, "POST", `/alert-log/${dlqRow.id}/replay`)).status).toBe(403);
      expect(received).toHaveLength(receivedBeforeSuspend);
      await db.query(`DELETE FROM workspace_suspension WHERE organization_id = $1`, [orgId]);

      // Replay succeeds after unsuspension, records replayedFromId, and rejects replaying the sent child row (409)
      const replayRes = await call(ownerCookie, "POST", `/alert-log/${dlqRow.id}/replay`);
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.ok).toBe(true);
      const childDeliveryId = replayRes.body.deliveryId as string;
      expect(received).toHaveLength(receivedBeforeSuspend + 1);
      expect(received.at(-1)!.headers["webhook-id"]).toBe(`msg_${childDeliveryId}`);
      expect((await call(ownerCookie, "POST", `/alert-log/${childDeliveryId}/replay`)).status).toBe(409);

      const logRows = (await call(ownerCookie, "GET", "/alert-log?limit=20")).body as any[];
      const dlqLog = logRows.find((r) => r.id === dlqRow.id);
      const childLog = logRows.find((r) => r.id === childDeliveryId);
      expect(dlqLog.deadLetteredAt).toBeTruthy();
      expect(childLog.replayedFromId).toBe(dlqRow.id);
      expect(childLog.status).toBe("sent");

      // Routing policy denial blocks replay (409) without firing webhook and leaves zero pending orphans
      const routedDenyApp = createApp(openDatabase, {
        edition: { ...montralEdition, entitlements: () => ({ ...unmetered, allowAlertChannel: async () => false }) },
      });
      const deniedRes = await routedDenyApp.fetch(
        new Request(`${origin}/api/alert-log/${dlqRow.id}/replay`, {
          method: "POST",
          headers: { cookie: ownerCookie, origin, "x-forwarded-for": "198.51.100.243" },
        }),
        env as never,
      );
      expect(deniedRes.status).toBe(409);
      expect(received).toHaveLength(receivedBeforeSuspend + 1);
      const orphanPending = await db.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM alert_delivery WHERE organization_id = $1 AND status = 'pending'`,
        [orgId],
      );
      expect(Number(orphanPending[0]?.c ?? 0)).toBe(0);

      // Email quota exhaustion blocks email replay (409) instead of bypassing monthly allowance
      const emailCh = await call(ownerCookie, "POST", "/channels", { type: "email", name: "Ops Mail", config: { to: "ops@example.com" } });
      expect(emailCh.status).toBe(201);
      const [emailDlq] = await db.query<{ id: string }>(
        `INSERT INTO alert_delivery (organization_id, project_id, channel_id, channel_name, channel_type, kind, incident_id, monitor_name, ok, error, status, status_message, attempts, dead_lettered_at)
         VALUES ($1, $2, $3, 'Ops Mail', 'email', 'incident.opened', $4, 'Replay API', false, 'SMTP 421', 'failed', 'failed: SMTP 421', 3, NOW())
         RETURNING id`,
        [orgId, project.id, emailCh.body.id, incidentId],
      );
      const quotaDenyApp = createApp(openDatabase, {
        edition: { ...montralEdition, entitlements: () => ({ ...unmetered, spendEmails: async () => 0 }) },
      });
      const quotaRes = await quotaDenyApp.fetch(
        new Request(`${origin}/api/alert-log/${emailDlq.id}/replay`, {
          method: "POST",
          headers: { cookie: ownerCookie, origin, "x-forwarded-for": "198.51.100.243" },
        }),
        env as never,
      );
      expect(quotaRes.status).toBe(409);
      expect((await quotaRes.json() as { error: string }).error).toContain("skipped: email allowance");

      // 4. Atom /atom.xml status feed public + members-only denial
      const spRes = await call(ownerCookie, "POST", "/status-pages", {
        slug: `atom-${crypto.randomUUID().slice(0, 8)}`,
        title: "Wave 2 Status",
        monitorIds: [monitorId],
      });
      expect(spRes.status).toBe(201);
      const spSlug = spRes.body.slug as string;

      const atomRes = await app.fetch(new Request(`${origin}/api/public/status/${spSlug}/atom.xml`), env as never);
      expect(atomRes.status).toBe(200);
      expect(atomRes.headers.get("content-type")).toContain("application/atom+xml");
      const atomXml = await atomRes.text();
      expect(atomXml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
      expect(atomXml).toContain("DB stall");

      expect((await call(ownerCookie, "PATCH", `/status-pages/${spRes.body.id}`, { visibility: "members" })).status).toBe(200);
      const privateAtom = await app.fetch(new Request(`${origin}/api/public/status/${spSlug}/atom.xml`), env as never);
      expect(privateAtom.status).toBe(404);
      expect(privateAtom.headers.get("cache-control")).toContain("no-store");
    } finally {
      configureNetGuard({});
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close(3);
    }
  });
});
