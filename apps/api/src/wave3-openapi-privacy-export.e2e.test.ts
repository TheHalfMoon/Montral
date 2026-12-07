import { openDatabase } from "@montral/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { montralEdition } from "./montral-edition";
import { configureNetGuard } from "./netguard";
import { migrateMontralSchema } from "./schema-migrate";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave3-e2e-test-auth-val",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

describe.skipIf(!url)("Wave 3: OpenAPI 3.1, incident retention pruning, and workspace export", () => {
  it("serves OpenAPI 3.1.0, prunes resolved incidents only, and masks workspace export secrets", async () => {
    const db = openDatabase(url!, { max: 2 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const call = async (cookie: string, method: string, path: string, body?: unknown, ip = "198.51.100.245", extraHeaders: Record<string, string> = {}) => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            origin,
            "x-forwarded-for": ip,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...extraHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env as never,
      );
      const text = await r.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* plain or empty */
      }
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
        email: `w3-${tag}-${crypto.randomUUID()}@example.com`,
        name: `User ${tag}`,
        password: "correct horse battery",
      }, ip);
      expect(r.status).toBe(200);
      return r.cookie;
    };

    try {
      // 1. Public OpenAPI 3.1.0 discovery document
      const oaRes = await app.fetch(new Request(`${origin}/api/openapi.json`), env as never);
      expect(oaRes.status).toBe(200);
      expect(oaRes.headers.get("cache-control")).toContain("max-age=300");
      const spec = (await oaRes.json()) as { openapi: string; paths: Record<string, unknown>; components: { securitySchemes: Record<string, unknown> } };
      expect(spec.openapi).toBe("3.1.0");
      expect(spec.paths["/api/monitors"]).toBeDefined();
      expect(spec.paths["/api/workspace/export"]).toBeDefined();
      expect(spec.paths["/api/settings"]).toBeDefined();

      // 2. Incident retention setting validation + persistence + audit
      const ownerCookie = await signup("owner", "198.51.100.245");
      const memberCookie = await signup("member", "198.51.100.246");
      const ownerMe = (await call(ownerCookie, "GET", "/me")).body;
      const memberMe = (await call(memberCookie, "GET", "/me")).body;
      const orgId = ownerMe.organization.id as string;
      const [project] = await db.repo.listProjects(orgId, null);

      expect((await call(ownerCookie, "PATCH", "/settings", { incidentRetentionDays: 29 })).status).toBe(400);
      expect((await call(ownerCookie, "PATCH", "/settings", { incidentRetentionDays: 3651 })).status).toBe(400);

      const patchOk = await call(ownerCookie, "PATCH", "/settings", { incidentRetentionDays: 30 });
      expect(patchOk.status).toBe(200);
      expect(patchOk.body.incidentRetentionDays).toBe(30);

      const getSet = await call(ownerCookie, "GET", "/settings");
      expect(getSet.status).toBe(200);
      expect(getSet.body.incidentRetentionDays).toBe(30);

      // 3. Create monitor with secret header + status page with password + webhook channel with hook URL & secret
      const headerSecret = "hdr_priv_val_31";
      const bodyMarker = "payload-marker-31";
      const hookSecretPath = "hook_path_val_31";
      const pagePass = "page-pass-secret-31";
      const monRes = await call(ownerCookie, "POST", "/monitors", {
        name: "Wave 3 Service",
        type: "http",
        target: "https://example.com/health",
        method: "POST",
        requestBody: `{"payload":"${bodyMarker}"}`,
        headers: { Authorization: `Bearer ${headerSecret}` },
      });
      expect(monRes.status).toBe(201);
      const monitorId = monRes.body.id as string;

      const chRes = await call(ownerCookie, "POST", "/channels", {
        type: "webhook",
        name: "Wave 3 Hook",
        config: { url: `https://hooks.example.com/${hookSecretPath}` },
      });
      expect(chRes.status).toBe(201);
      const rot = await call(ownerCookie, "POST", `/channels/${chRes.body.id}/rotate-secret`, { overlapHours: 12 });
      expect(rot.status).toBe(200);
      const webhookSigningSecret = rot.body.secret as string;

      const spRes = await call(ownerCookie, "POST", "/status-pages", {
        slug: `w3-${crypto.randomUUID().slice(0, 8)}`,
        title: "Wave 3 Private Status",
        visibility: "password",
        password: pagePass,
        monitorIds: [monitorId],
      });
      expect(spRes.status).toBe(201);

      // 4. Resolved-only incident retention pruning in purgeExpired()
      const [oldResolved] = await db.query<{ id: string }>(
        `INSERT INTO incident (organization_id, project_id, number, monitor_id, title, status, severity, auto, started_at, resolved_at)
         VALUES ($1, $2, 901, $3, 'Old Resolved Outage', 'resolved', 'major', true, NOW() - INTERVAL '40 days', NOW() - INTERVAL '35 days')
         RETURNING id`,
        [orgId, project.id, monitorId],
      );
      const [oldOpen] = await db.query<{ id: string }>(
        `INSERT INTO incident (organization_id, project_id, number, monitor_id, title, status, severity, auto, started_at)
         VALUES ($1, $2, 902, $3, 'Long Open Outage', 'investigating', 'major', false, NOW() - INTERVAL '40 days')
         RETURNING id`,
        [orgId, project.id, monitorId],
      );
      const [recentResolved] = await db.query<{ id: string }>(
        `INSERT INTO incident (organization_id, project_id, number, monitor_id, title, status, severity, auto, started_at, resolved_at)
         VALUES ($1, $2, 903, $3, 'Recent Resolved Outage', 'resolved', 'minor', false, NOW() - INTERVAL '6 days', NOW() - INTERVAL '5 days')
         RETURNING id`,
        [orgId, project.id, monitorId],
      );

      await db.repo.purgeExpired();

      const remaining = await db.query<{ id: string }>(
        `SELECT id FROM incident WHERE id IN ($1::uuid, $2::uuid, $3::uuid)`,
        [oldResolved.id, oldOpen.id, recentResolved.id],
      );
      const remainingIds = new Set(remaining.map((r) => r.id));
      expect(remainingIds.has(oldResolved.id)).toBe(false);
      expect(remainingIds.has(oldOpen.id)).toBe(true);
      expect(remainingIds.has(recentResolved.id)).toBe(true);

      // 5. Manager workspace export: secret masking, content-disposition, no-store, and audit log
      const expRes = await call(ownerCookie, "GET", "/workspace/export");
      expect(expRes.status).toBe(200);
      expect(expRes.headers.get("content-disposition")).toContain("montral-workspace-export.json");
      expect(expRes.headers.get("cache-control")).toContain("no-store");
      expect(expRes.text).not.toContain(headerSecret);
      expect(expRes.text).not.toContain(bodyMarker);
      expect(expRes.text).not.toContain(hookSecretPath);
      expect(expRes.text).not.toContain(webhookSigningSecret);
      expect(expRes.text).not.toContain(pagePass);
      expect(expRes.body.settings.incidentRetentionDays).toBe(30);
      expect(expRes.body.monitors[0].headers.Authorization).toBe("••••••••");
      expect(expRes.body.monitors[0].request_body).toBe("••••••••");
      expect(expRes.body.channels[0].config.secret).toBe("••••••••");
      expect(expRes.body.channels[0].config.url).toBe("https://hooks.example.com/••••••••");
      expect(expRes.body.statusPages[0].access_password_hash).toBeUndefined();

      const auditRows = await db.query<{ action: string }>(
        `SELECT action FROM audit_event WHERE organization_id = $1 AND action IN ('workspace.export', 'workspace.settings.update')`,
        [orgId],
      );
      const actions = new Set(auditRows.map((r) => r.action));
      expect(actions.has("workspace.export")).toBe(true);
      expect(actions.has("workspace.settings.update")).toBe(true);

      // 6. RBAC: project-scoped API key, plain member, and suspended workspace are refused (403)
      const scopedKey = await call(ownerCookie, "POST", "/auth/api-key/create", {
        name: "scoped-w3",
        metadata: { organizationId: orgId, projectIds: [project.id] },
      });
      expect(scopedKey.status).toBe(200);
      const scopedExp = await call("", "GET", "/workspace/export", undefined, "198.51.100.245", { "x-api-key": scopedKey.body.key });
      expect(scopedExp.status).toBe(403);

      await db.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', NOW()) ON CONFLICT DO NOTHING`,
        [crypto.randomUUID(), orgId, memberMe.userId],
      );
      const switched = await call(memberCookie, "POST", "/auth/organization/set-active", { organizationId: orgId }, "198.51.100.246");
      expect(switched.status).toBe(200);
      const memberExp = await call(memberCookie, "GET", "/workspace/export", undefined, "198.51.100.246");
      expect(memberExp.status).toBe(403);

      await db.query(`INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1, 'abuse', 'Hold export', 'op')`, [orgId]);
      const suspExp = await call(ownerCookie, "GET", "/workspace/export");
      expect(suspExp.status).toBe(403);
      await db.query(`DELETE FROM workspace_suspension WHERE organization_id = $1`, [orgId]);
    } finally {
      configureNetGuard({});
      await db.close(3);
    }
  });
});
