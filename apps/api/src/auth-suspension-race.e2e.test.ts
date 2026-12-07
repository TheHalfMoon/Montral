import { openDatabase } from "@montral/db-pg";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { setMailTransport } from "./email";
import { montralEdition } from "./montral-edition";
import { checkOne } from "./scheduler";
import { migrateMontralSchema } from "./schema-migrate";
import { newScimToken, sha256Hex } from "./scim";

const sharedUrl = process.env.TEST_DATABASE_URL;
const isolatedName = "montral_test_authrace_" + randomUUID().replaceAll("-", "");
const url = sharedUrl
  ? (() => {
      const target = new URL(sharedUrl);
      target.pathname = "/" + isolatedName;
      return target.href;
    })()
  : undefined;

const ORIGIN = "http://localhost:8787";
const PASSWORD = "correct horse battery staple";
const env = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "auth-suspension-race-e2e-only-secret-key",
  BETTER_AUTH_URL: ORIGIN,
  WEB_ORIGIN: ORIGIN,
  TRUST_PROXY: "true",
  EMAIL_FROM: "alerts@example.test",
};

type Res = { status: number; body: any; text: string; headers: Headers };
type Db = ReturnType<typeof openDatabase>;

function totp(uri: string, at = Date.now()): string {
  const secret = new URL(uri).searchParams.get("secret")!.replace(/=+$/, "").toUpperCase();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

function jar(current: string, res: Res): string {
  const map = new Map(
    current
      .split("; ")
      .filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const),
  );
  for (const c of res.headers.getSetCookie()) {
    const kv = c.split(";")[0];
    const name = kv.slice(0, kv.indexOf("="));
    const value = kv.slice(kv.indexOf("=") + 1);
    if (!value || /max-age=0/i.test(c)) map.delete(name);
    else map.set(name, value);
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function waitForLockWaiter(observer: Db, sqlFragment: string, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const rows = await observer.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = $1::text
         AND pid <> pg_backend_pid()
         AND state = 'active'
         AND wait_event_type = 'Lock'
         AND query LIKE $2::text`,
      [isolatedName, `%${sqlFragment}%`],
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for PostgreSQL Lock waiter matching: ${sqlFragment}`);
}

describe.skipIf(!sharedUrl)("workspace suspension transactional concurrency barriers and exemptions (PostgreSQL)", () => {
  const owner = sharedUrl ? openDatabase(sharedUrl, { max: 1 }) : null;
  const db = url ? openDatabase(url, { max: 4 }) : null;
  const app = createApp(openDatabase);
  const hooksApp = createApp(openDatabase, { edition: montralEdition });

  beforeAll(async () => {
    const source = new URL(sharedUrl!);
    expect(["127.0.0.1", "localhost"]).toContain(source.hostname);
    expect(source.pathname.slice(1)).toMatch(/^(?:montral_ci|montral_test_[a-z0-9_]+)$/);
    await owner!.query('CREATE DATABASE "' + isolatedName + '"');
    await migrateMontralSchema(db!, montralEdition);
  }, 90_000);

  afterAll(async () => {
    try {
      await db?.close(5);
    } finally {
      try {
        await owner?.query('DROP DATABASE IF EXISTS "' + isolatedName + '" WITH (FORCE)');
      } finally {
        await owner?.close(5);
      }
    }
  }, 30_000);

  async function fetchJson(
    target: typeof app,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown; env?: Record<string, string> } = {},
  ): Promise<Res> {
    const r = await target.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? "GET",
        headers: { "content-type": "application/json", ...(init.headers ?? {}) },
        body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
      }),
      { ...env, ...(init.env ?? {}) } as never,
    );
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* non-json */
    }
    return { status: r.status, body, text, headers: r.headers };
  }

  let ipSeq = 1;
  async function account(name: string) {
    const email = `${name}-${randomUUID()}@example.com`;
    const ip = `2001:db8:88:${(ipSeq++).toString(16)}::1`;
    const su = await fetchJson(app, "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin: ORIGIN, "x-forwarded-for": ip },
      body: { email, name, password: PASSWORD },
    });
    expect(su.status).toBe(200);
    const cookie = jar("", su);
    const id = su.body.user.id as string;
    const as = (path: string, init: Parameters<typeof fetchJson>[2] = {}) =>
      fetchJson(app, `/api${path}`, { ...init, headers: { origin: ORIGIN, cookie, ...(init.headers ?? {}) } });
    const orgId = (await as("/me")).body.organization.id as string;
    return { email, id, cookie, orgId, as };
  }

  const authCall = (cookie: string, path: string, body?: unknown, method = "POST") =>
    fetchJson(app, `/api/auth${path}`, { method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body });

  it("Ordering 1: blocks API-key and invitation mutations when suspension holds FOR UPDATE first and rolls back cleanly", async () => {
    const opUser = await account("ord1-op");
    const owner = await account("ord1-owner");

    // Pre-create a second unsuspended workspace + an unscoped API key before any suspension.
    const second = await authCall(owner.cookie, "/organization/create", {
      name: "Unsuspended second",
      slug: `second-${randomUUID().slice(0, 8)}`,
    });
    expect(second.status).toBe(200);
    const secondOrgId = second.body.id as string;

    const unscopedKey = await authCall(owner.cookie, "/api-key/create", { name: "unscoped-before" });
    expect(unscopedKey.status).toBe(200);
    const scopedKey = await authCall(owner.cookie, "/api-key/create", {
      name: "scoped-before",
      metadata: { organizationId: owner.orgId },
    });
    expect(scopedKey.status).toBe(200);

    // Switch activeOrganizationId to the SECOND (unsuspended) workspace.
    const switched = await authCall(owner.cookie, "/organization/set-active", { organizationId: secondOrgId });
    expect(switched.status).toBe(200);
    const switchedCookie = jar(owner.cookie, switched);

    const runLockedRace = async (call: () => Promise<Res>): Promise<Res> => {
      const blocker = openDatabase(url!, { max: 1 });
      let inFlight!: Promise<Res>;
      try {
        await blocker.transaction!(async (tx) => {
          await tx.query(`SELECT id FROM organization WHERE id = $1::text FOR UPDATE`, [owner.orgId]);
          inFlight = call();
          await waitForLockWaiter(db!, "FROM organization");
          await tx.query(
            `WITH customer_event AS (
               INSERT INTO audit_event (organization_id, actor_type, actor_label, action, target_type, target_id, changes, created_at)
               VALUES ($1::text, 'system', 'Montral operator', 'workspace.suspend', 'workspace', $1::text, $2::jsonb, clock_timestamp())
               RETURNING id
             )
             INSERT INTO workspace_operator_audit (audit_event_id, operator_id)
             SELECT id, $3::text FROM customer_event`,
            [owner.orgId, JSON.stringify({ fields: ["reason"], values: { reason: "operator" } }), opUser.id],
          );
          await tx.query(
            `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by)
             VALUES ($1::text, 'operator', 'ord1', $2::text)`,
            [owner.orgId, opUser.id],
          );
        });
        return await inFlight;
      } finally {
        await blocker.close(5);
      }
    };

    const unsuspend = () => db!.query(`DELETE FROM workspace_suspension WHERE organization_id = $1::text`, [owner.orgId]);
    const keyRows = () => db!.query<{ id: string; name: string }>(`SELECT id, name FROM apikey WHERE reference_id = $1::text`, [owner.id]);
    const customerAudits = () =>
      db!.query<{ action: string }>(
        `SELECT action FROM audit_event WHERE organization_id = $1::text AND action <> 'workspace.suspend'`,
        [owner.orgId],
      );

    const baselineAudits = (await customerAudits()).length;

    // 1a. Scoped /api-key/create blocked & rolled back.
    const res1a = await runLockedRace(() =>
      authCall(owner.cookie, "/api-key/create", { name: "raced-scoped", metadata: { organizationId: owner.orgId } }),
    );
    expect(res1a.status).toBe(403);
    expect(res1a.body.code).toBe("workspace_suspended");
    expect((await keyRows()).map((k) => k.name)).not.toContain("raced-scoped");
    expect(await customerAudits()).toHaveLength(baselineAudits);
    await unsuspend();

    // 1b. Scoped /api-key/update blocked & rolled back.
    const res1b = await runLockedRace(() =>
      authCall(owner.cookie, "/api-key/update", { keyId: scopedKey.body.id, name: "renamed-raced" }),
    );
    expect(res1b.status).toBe(403);
    expect(res1b.body.code).toBe("workspace_suspended");
    expect((await keyRows()).find((k) => k.id === scopedKey.body.id)?.name).toBe("scoped-before");
    await unsuspend();

    // 1c. Unscoped /api-key/create EVEN with activeOrganizationId switched to secondOrgId is blocked & rolled back.
    const res1c = await runLockedRace(() => authCall(switchedCookie, "/api-key/create", { name: "raced-unscoped" }));
    expect(res1c.status).toBe(403);
    expect(res1c.body.code).toBe("workspace_suspended");
    expect((await keyRows()).map((k) => k.name)).not.toContain("raced-unscoped");
    await unsuspend();

    // 1d. Unscoped /api-key/update EVEN with activeOrganizationId switched to secondOrgId is blocked & rolled back.
    const res1d = await runLockedRace(() =>
      authCall(switchedCookie, "/api-key/update", { keyId: unscopedKey.body.id, name: "unscoped-renamed-raced" }),
    );
    expect(res1d.status).toBe(403);
    expect(res1d.body.code).toBe("workspace_suspended");
    expect((await keyRows()).find((k) => k.id === unscopedKey.body.id)?.name).toBe("unscoped-before");
    await unsuspend();

    // 1e. /organization/invite-member blocked, rolled back (0 invitation rows), and sends 0 emails.
    const sentMails: Array<{ to: string; subject: string }> = [];
    setMailTransport(async (msg) => {
      sentMails.push({ to: msg.to, subject: msg.subject });
    });
    try {
      const res1e = await runLockedRace(() =>
        authCall(owner.cookie, "/organization/invite-member", {
          organizationId: owner.orgId,
          email: `raced-invite-${randomUUID()}@example.com`,
          role: "member",
        }),
      );
      expect(res1e.status).toBe(403);
      expect(res1e.body.code).toBe("workspace_suspended");
      expect(await db!.query(`SELECT id FROM invitation WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);
      expect(sentMails).toHaveLength(0);
    } finally {
      setMailTransport(undefined);
    }
  }, 60_000);

  it("Ordering 2: serializes operator suspension behind an in-flight FOR KEY SHARE auth mutation, preserves audit order, and keeps key deletion exempt", async () => {
    const operator = await account("ord2-operator");
    const customer = await account("ord2-customer");
    const opsEnv = { MONTRAL_OPERATOR_USER_IDS: operator.id };

    const enabled = await authCall(operator.cookie, "/two-factor/enable", { password: PASSWORD });
    expect(enabled.status).toBe(200);
    const verifiedEnroll = await authCall(operator.cookie, "/two-factor/verify-totp", { code: totp(enabled.body.totpURI) });
    expect(verifiedEnroll.status).toBe(200);
    const plainSignIn = await authCall("", "/sign-in/email", { email: operator.email, password: PASSWORD });
    const mfaVerified = await authCall(jar("", plainSignIn), "/two-factor/verify-backup-code", { code: enabled.body.backupCodes[0] });
    expect(mfaVerified.status).toBe(200);
    const opCookie = jar("", mfaVerified);

    let reachedAuthLock!: () => void;
    let releaseAuthLock!: () => void;
    const authLockHeld = new Promise<void>((resolve) => {
      reachedAuthLock = resolve;
    });
    const authLockRelease = new Promise<void>((resolve) => {
      releaseAuthLock = resolve;
    });
    let pausedOnce = false;

    const barrierOpenDatabase = ((...args: Parameters<typeof openDatabase>) => {
      const database = openDatabase(...args);
      const origQuery = database.query.bind(database);
      return new Proxy(database, {
        get(target, prop, receiver) {
          if (prop === "query") {
            return async (sql: string, params?: unknown[]) => {
              const res = await origQuery(sql, params);
              if (
                !pausedOnce &&
                sql.toLowerCase().includes("from workspace_suspension") &&
                (params ?? []).some((p) => String(p).includes(customer.orgId))
              ) {
                pausedOnce = true;
                reachedAuthLock();
                await authLockRelease;
              }
              return res;
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as Parameters<typeof createApp>[0];

    const barrierApp = createApp(barrierOpenDatabase);
    const keyPromise = fetchJson(barrierApp, "/api/auth/api-key/create", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: customer.cookie },
      body: { name: "committed-before-suspend", metadata: { organizationId: customer.orgId } },
    });

    await authLockHeld;
    const suspendPromise = fetchJson(app, `/api/operator/workspaces/${customer.orgId}/suspend`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: opCookie },
      body: { reason: "abuse", note: "concurrent suspend behind FOR KEY SHARE" },
      env: opsEnv,
    });

    await waitForLockWaiter(db!, "FOR UPDATE");
    releaseAuthLock();

    const [keyRes, suspendRes] = await Promise.all([keyPromise, suspendPromise]);
    expect(keyRes.status).toBe(200);
    expect(suspendRes.status).toBe(200);
    expect(suspendRes.body).toEqual({ id: customer.orgId, suspended: true, reason: "abuse" });

    // Audit timeline matches PostgreSQL lock commit order: api_key.create before workspace.suspend.
    const timeline = await db!.query<{ action: string; created_at: Date }>(
      `SELECT action, created_at FROM audit_event WHERE organization_id = $1::text ORDER BY created_at ASC`,
      [customer.orgId],
    );
    expect(timeline.map((r) => r.action)).toEqual(["api_key.create", "workspace.suspend"]);
    expect(new Date(timeline[0].created_at).getTime()).toBeLessThanOrEqual(new Date(timeline[1].created_at).getTime());

    // Subsequent mutations & API calls using the minted key are blocked cleanly while suspended.
    const nextCreate = await authCall(customer.cookie, "/api-key/create", {
      name: "after-suspend",
      metadata: { organizationId: customer.orgId },
    });
    expect(nextCreate.status).toBe(403);
    expect(nextCreate.body.code).toBe("workspace_suspended");

    const apiUse = await fetchJson(app, "/api/monitors", { headers: { "x-api-key": keyRes.body.key } });
    expect(apiUse.status).toBe(403);
    expect(apiUse.body.code).toBe("workspace_suspended");

    // Security exemption: deleting an existing API key remains available while suspended and audits `api_key.revoke`.
    const delRes = await authCall(customer.cookie, "/api-key/delete", { keyId: keyRes.body.id });
    expect(delRes.status).toBe(200);
    expect(await db!.query(`SELECT id FROM apikey WHERE id = $1::text`, [keyRes.body.id])).toHaveLength(0);
    const revokeAudit = await db!.query<{ action: string; target_id: string }>(
      `SELECT action, target_id FROM audit_event WHERE organization_id = $1::text AND action = 'api_key.revoke'`,
      [customer.orgId],
    );
    expect(revokeAudit).toEqual([{ action: "api_key.revoke", target_id: keyRes.body.id }]);
  }, 60_000);

  it("enforces transactional suspension fences on all remaining routes under concurrency and preserves privacy/security exemptions", async () => {
    const op = await account("fences-op");
    const owner = await account("fences-owner");

    // Seed an HTTP monitor and a heartbeat monitor before testing fences.
    const monRes = await owner.as("/monitors", {
      method: "POST",
      body: { name: "Fenced HTTP", type: "http", target: "https://example.com" },
    });
    expect(monRes.status).toBe(201);
    const hbMonRes = await owner.as("/monitors", {
      method: "POST",
      body: { name: "Fenced HB", type: "heartbeat", intervalSec: 3600 },
    });
    expect(hbMonRes.status).toBe(201);

    const raceAfterRequireOrg = async (
      path: string,
      init: { method: string; body?: unknown },
      editionOpt?: typeof montralEdition,
      interceptPattern = "from workspace_suspension",
    ): Promise<Res> => {
      let pausedOnce = false;
      let arrived!: () => void;
      let resume!: () => void;
      const reached = new Promise<void>((r) => {
        arrived = r;
      });
      const released = new Promise<void>((r) => {
        resume = r;
      });
      const proxyOpenDb = ((...args: Parameters<typeof openDatabase>) => {
        const database = openDatabase(...args);
        const origQuery = database.query.bind(database);
        return new Proxy(database, {
          get(target, prop, receiver) {
            if (prop === "query") {
              return async (sql: string, params?: unknown[]) => {
                const res = await origQuery(sql, params);
                if (!pausedOnce && sql.toLowerCase().includes(interceptPattern) && (params ?? []).some((p) => String(p).includes(owner.orgId))) {
                  pausedOnce = true;
                  arrived();
                  await released;
                }
                return res;
              };
            }
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }) as Parameters<typeof createApp>[0];

      const raceApp = createApp(proxyOpenDb, editionOpt ? { edition: editionOpt } : undefined);
      const reqPromise = fetchJson(raceApp, path, {
        method: init.method,
        headers: { origin: ORIGIN, cookie: owner.cookie },
        body: init.body,
      });
      await reached;
      await db!.query(
        `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, 'operator', 'route-fence', $2::text)
         ON CONFLICT (organization_id) DO NOTHING`,
        [owner.orgId, op.id],
      );
      resume();
      const out = await reqPromise;
      await db!.query(`DELETE FROM workspace_suspension WHERE organization_id = $1::text`, [owner.orgId]);
      return out;
    };

    const assertBlockedRace = async (path: string, init: { method: string; body?: unknown }, editionOpt?: typeof montralEdition) => {
      const res = await raceAfterRequireOrg(path, init, editionOpt);
      expect(res.status, path).toBe(403);
      expect(res.body?.code, path).toBe("workspace_suspended");
    };

    await assertBlockedRace("/api/incidents", { method: "POST", body: { title: "Blocked incident" } });
    expect(await db!.query(`SELECT id FROM incident WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/maintenance", {
      method: "POST",
      body: {
        name: "Blocked maint",
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 7_200_000).toISOString(),
      },
    });
    expect(await db!.query(`SELECT id FROM maintenance_window WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/oncall/schedules", {
      method: "POST",
      body: { name: "Blocked schedule", timeZone: "UTC", layers: [] },
    });
    expect(await db!.query(`SELECT id FROM oncall_schedule WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/oncall/calendar", { method: "POST" });
    expect(await db!.query(`SELECT id FROM oncall_calendar_token WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/settings", { method: "PATCH", body: { monthlyReport: true } });
    expect((await owner.as("/settings")).body.monthlyReport).toBe(false);

    await assertBlockedRace(`/api/monitors/${monRes.body.id}/check`, { method: "POST", body: {} });
    expect(await db!.query(`SELECT id FROM check_result WHERE monitor_id = $1::uuid`, [monRes.body.id])).toHaveLength(0);

    await assertBlockedRace("/api/sso/scim/token", { method: "POST" });
    expect(await db!.query(`SELECT id FROM scim_token WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/hooks/inboxes", { method: "POST", body: { name: "Blocked hook inbox" } }, montralEdition);
    expect(await db!.query(`SELECT id FROM montral_hook_inbox WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    await assertBlockedRace("/api/onboarding/dismissal", { method: "POST" });
    expect(await db!.query(`SELECT organization_id FROM onboarding_dismissal WHERE organization_id = $1::text`, [owner.orgId])).toHaveLength(0);

    // Heartbeat ping racing against suspension: pause right at monitorByHeartbeatToken lookup.
    {
      const [{ heartbeat_token: hb2 }] = await db!.query<{ heartbeat_token: string }>(
        `SELECT heartbeat_token FROM monitor WHERE id = $1::uuid`,
        [hbMonRes.body.id],
      );
      expect(hb2).toBeTruthy();
      let pausedHb = false;
      let arrivedHb!: () => void;
      let resumeHb!: () => void;
      const reachedHb = new Promise<void>((r) => {
        arrivedHb = r;
      });
      const releasedHb = new Promise<void>((r) => {
        resumeHb = r;
      });
      const hbProxyOpenDb = ((...args: Parameters<typeof openDatabase>) => {
        const database = openDatabase(...args);
        const origMonitor = database.repo.monitorByHeartbeatToken.bind(database.repo);
        return new Proxy(database, {
          get(target, prop, receiver) {
            if (prop === "repo") {
              return new Proxy(database.repo, {
                get(repoTarget, repoProp, repoReceiver) {
                  if (repoProp === "monitorByHeartbeatToken") {
                    return async (tok: string) => {
                      const m = await origMonitor(tok);
                      if (!pausedHb && m?.organizationId === owner.orgId) {
                        pausedHb = true;
                        arrivedHb();
                        await releasedHb;
                      }
                      return m;
                    };
                  }
                  const val = Reflect.get(repoTarget, repoProp, repoReceiver) as unknown;
                  return typeof val === "function" ? val.bind(repoTarget) : val;
                },
              });
            }
            const val = Reflect.get(target, prop, receiver) as unknown;
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      }) as Parameters<typeof createApp>[0];
      const hbRaceApp = createApp(hbProxyOpenDb);
      const hbReq = fetchJson(hbRaceApp, `/api/heartbeat/${hb2}`, { method: "POST" });
      await reachedHb;
      await db!.query(
        `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, 'operator', 'hb-race', $2::text)`,
        [owner.orgId, op.id],
      );
      resumeHb();
      const hbOut = await hbReq;
      expect(hbOut.status).toBe(403);
      expect(hbOut.body?.code).toBe("workspace_suspended");
      expect(await db!.query(`SELECT id FROM check_result WHERE monitor_id = $1::uuid`, [hbMonRes.body.id])).toHaveLength(0);
      await db!.query(`DELETE FROM workspace_suspension WHERE organization_id = $1::text`, [owner.orgId]);
    }

    // Seed member, status subscriber, and SCIM token/user before suspending workspace to verify exemptions.
    const leaver = await account("exempt-leaver");
    const inv = await authCall(owner.cookie, "/organization/invite-member", {
      organizationId: owner.orgId,
      email: leaver.email,
      role: "member",
    });
    expect(inv.status).toBe(200);
    expect((await authCall(leaver.cookie, "/organization/accept-invitation", { invitationId: inv.body.id })).status).toBe(200);

    const scimMember = await account("exempt-scim-member");
    const scimInv = await authCall(owner.cookie, "/organization/invite-member", {
      organizationId: owner.orgId,
      email: scimMember.email,
      role: "member",
    });
    expect(scimInv.status).toBe(200);
    expect((await authCall(scimMember.cookie, "/organization/accept-invitation", { invitationId: scimInv.body.id })).status).toBe(200);

    const scimRawToken = newScimToken();
    const scimHash = await sha256Hex(scimRawToken);
    await db!.query(`INSERT INTO scim_token (organization_id, token_hash, created_by) VALUES ($1::text, $2::text, $3::text)`, [
      owner.orgId,
      scimHash,
      owner.id,
    ]);
    const [scimRow] = await db!.query<{ id: string }>(
      `INSERT INTO scim_user (organization_id, user_name, display_name, active, user_id)
       VALUES ($1::text, $2::text, 'SCIM Member', true, $3::text) RETURNING id`,
      [owner.orgId, scimMember.email.toLowerCase(), scimMember.id],
    );

    const subToken = randomUUID().replaceAll("-", "");
    const [page] = await db!.query<{ id: string }>(
      `INSERT INTO status_page (organization_id, slug, title) VALUES ($1::text, $2::text, 'Exempt Status') RETURNING id`,
      [owner.orgId, `exempt-${randomUUID().slice(0, 8)}`],
    );
    await db!.query(
      `INSERT INTO status_subscriber (status_page_id, email, token, confirmed_at) VALUES ($1::uuid, $2::text, $3::text, now())`,
      [page.id, `sub-${randomUUID()}@example.com`, subToken],
    );

    // Suspend workspace cleanly and verify all privacy/security exemptions remain operational.
    await db!.query(
      `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, 'payment', 'exemptions', $2::text)`,
      [owner.orgId, op.id],
    );

    // Exemption 1: non-owner member can leave suspended workspace.
    const leaveRes = await authCall(leaver.cookie, "/organization/leave", { organizationId: owner.orgId });
    expect(leaveRes.status).toBe(200);
    expect(
      await db!.query(`SELECT 1 FROM member WHERE organization_id = $1::text AND user_id = $2::text`, [owner.orgId, leaver.id]),
    ).toHaveLength(0);

    // Exemption 2: status-page subscriber RFC 8058 unsubscribe remains functional while workspace is suspended.
    const unsubRes = await app.fetch(
      new Request(`${ORIGIN}/api/public/status/_/unsubscribe?token=${encodeURIComponent(subToken)}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
      env as never,
    );
    expect(unsubRes.status).toBe(200);
    expect(await unsubRes.text()).toBe("OK");
    expect(await db!.query(`SELECT 1 FROM status_subscriber WHERE token = $1::text`, [subToken])).toHaveLength(0);

    // Exemption 3: SCIM deprovisioning (active=false) succeeds while suspended, whereas metadata edit or reactivation is refused.
    const scimDenied = await app.fetch(
      new Request(`${ORIGIN}/api/scim/v2/Users/${scimRow.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${scimRawToken}` },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "displayName", value: "Changed While Suspended" }],
        }),
      }),
      env as never,
    );
    expect(scimDenied.status).toBe(403);

    const scimDeact = await app.fetch(
      new Request(`${ORIGIN}/api/scim/v2/Users/${scimRow.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${scimRawToken}` },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: false }],
        }),
      }),
      env as never,
    );
    expect(scimDeact.status).toBe(200);
    expect(await scimDeact.json()).toMatchObject({ active: false });
    expect(
      await db!.query(`SELECT 1 FROM member WHERE organization_id = $1::text AND user_id = $2::text`, [owner.orgId, scimMember.id]),
    ).toHaveLength(0);
  }, 90_000);

  it("blocks OAuth2 wildcard consent, update-consent scope changes, and API-key unpinning when a workspace is suspended", async () => {
    const op = await account("oauth-unpin-op");
    const owner = await account("oauth-unpin-owner");
    const second = await authCall(owner.cookie, "/organization/create", {
      name: "OAuth Second",
      slug: `oauth-second-${randomUUID().slice(0, 8)}`,
    });
    expect(second.status).toBe(200);
    const secondOrgId = second.body.id as string;

    const pinned = await authCall(owner.cookie, "/api-key/create", {
      name: "pinned-before-unpin",
      metadata: { organizationId: owner.orgId },
    });
    expect(pinned.status).toBe(200);

    const redirect = "http://127.0.0.1:33334/callback";
    const reg = await fetchJson(app, "/api/auth/oauth2/register", {
      method: "POST",
      headers: { origin: ORIGIN },
      body: {
        client_name: "Suspension Race Agent",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
    });
    expect(reg.status).toBeLessThan(300);
    const client = reg.body as { client_id: string };
    const prm = (await fetchJson(app, "/.well-known/oauth-protected-resource/api/mcp")).body as { resource: string };

    const driveConsent = async (grant: string, scope: string) => {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const grantCookieVal = `; montral_grant=${encodeURIComponent(`${challenge}~${grant}`)}`;
      const q = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: redirect,
        scope,
        state: "st",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: prm.resource,
      });
      const authRes = await app.fetch(
        new Request(`${ORIGIN}/api/auth/oauth2/authorize?${q}`, { headers: { cookie: owner.cookie }, redirect: "manual" }),
        env as never,
      );
      let loc = authRes.headers.get("location") ?? ((await authRes.clone().json().catch(() => ({}))) as { url?: string }).url ?? "";
      if (loc.includes("/oauth/workspace")) {
        const cont = await fetchJson(app, "/api/auth/oauth2/continue", {
          method: "POST",
          headers: { origin: ORIGIN, cookie: `${owner.cookie}${grantCookieVal}` },
          body: { postLogin: true, oauth_query: new URL(loc, ORIGIN).search.slice(1) },
        });
        if (cont.status !== 200) return cont;
        loc = (cont.body?.redirect_uri ?? cont.body?.url ?? "") as string;
      }
      return fetchJson(app, "/api/auth/oauth2/consent", {
        method: "POST",
        headers: { origin: ORIGIN, cookie: `${owner.cookie}${grantCookieVal}` },
        body: { accept: true, oauth_query: new URL(loc, ORIGIN).search.slice(1) },
      });
    };

    expect((await driveConsent("*", "mcp:read")).status).toBe(200);
    // Register a second client for scoped consent so both `*` and scoped rows coexist distinctly.
    const reg2 = await fetchJson(app, "/api/auth/oauth2/register", {
      method: "POST",
      headers: { origin: ORIGIN },
      body: {
        client_name: "Scoped Agent",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
    });
    expect(reg2.status).toBeLessThan(300);
    const scopedClientId = (reg2.body as { client_id: string }).client_id;
    const [consentAll] = await db!.query<{ id: string }>(
      `SELECT id FROM oauth_consent WHERE user_id = $1::text AND client_id = $2::text`,
      [owner.id, client.client_id],
    );
    expect(consentAll).toBeTruthy();

    // Create a workspace-scoped consent against the second client directly via the OAuth authorize+consent flow.
    const verifierScoped = randomBytes(32).toString("base64url");
    const challengeScoped = createHash("sha256").update(verifierScoped).digest("base64url");
    const grantScopedCookie = `; montral_grant=${encodeURIComponent(`${challengeScoped}~${owner.orgId}`)}`;
    const qScoped = new URLSearchParams({
      response_type: "code",
      client_id: scopedClientId,
      redirect_uri: redirect,
      scope: "mcp:read",
      state: "s2",
      code_challenge: challengeScoped,
      code_challenge_method: "S256",
      resource: prm.resource,
    });
    const authScoped = await app.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/authorize?${qScoped}`, { headers: { cookie: owner.cookie }, redirect: "manual" }),
      env as never,
    );
    let locScoped = authScoped.headers.get("location") ?? ((await authScoped.clone().json().catch(() => ({}))) as { url?: string }).url ?? "";
    if (locScoped.includes("/oauth/workspace")) {
      const contScoped = await fetchJson(app, "/api/auth/oauth2/continue", {
        method: "POST",
        headers: { origin: ORIGIN, cookie: `${owner.cookie}${grantScopedCookie}` },
        body: { postLogin: true, oauth_query: new URL(locScoped, ORIGIN).search.slice(1) },
      });
      expect(contScoped.status).toBe(200);
      locScoped = (contScoped.body?.redirect_uri ?? contScoped.body?.url ?? "") as string;
    }
    const consentScopedRes = await fetchJson(app, "/api/auth/oauth2/consent", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: `${owner.cookie}${grantScopedCookie}` },
      body: { accept: true, oauth_query: new URL(locScoped, ORIGIN).search.slice(1) },
    });
    expect(consentScopedRes.status).toBe(200);
    const [consentScoped] = await db!.query<{ id: string }>(
      `SELECT id FROM oauth_consent WHERE user_id = $1::text AND client_id = $2::text`,
      [owner.id, scopedClientId],
    );
    expect(consentScoped).toBeTruthy();

    // Switch active workspace to secondOrgId, then suspend owner.orgId.
    const switched = await authCall(owner.cookie, "/organization/set-active", { organizationId: secondOrgId });
    expect(switched.status).toBe(200);
    const switchedCookie = jar(owner.cookie, switched);

    await db!.query(
      `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, 'operator', 'oauth-unpin', $2::text)`,
      [owner.orgId, op.id],
    );

    // 1. Unpinning a scoped API key via metadata: {} or metadata: null is refused when another member workspace is suspended.
    const unpinEmpty = await authCall(switchedCookie, "/api-key/update", { keyId: pinned.body.id, metadata: {} });
    expect(unpinEmpty.status).toBe(403);
    expect(unpinEmpty.body.code).toBe("workspace_suspended");
    const unpinNull = await authCall(switchedCookie, "/api-key/update", { keyId: pinned.body.id, metadata: null });
    expect(unpinNull.status).toBe(403);
    expect(unpinNull.body.code).toBe("workspace_suspended");
    const [keyRow] = await db!.query<{ metadata: unknown }>(`SELECT metadata FROM apikey WHERE id = $1::text`, [pinned.body.id]);
    expect(JSON.stringify(keyRow?.metadata)).toContain(owner.orgId);

    // 2. Updating consent scopes on either a scoped or "*" consent touching a suspended workspace is refused.
    const updScoped = await authCall(switchedCookie, "/oauth2/update-consent", {
      id: consentScoped.id,
      update: { scopes: ["mcp:read", "mcp:write"] },
    });
    expect(updScoped.status).toBe(403);
    expect(updScoped.body.code).toBe("workspace_suspended");
    const updAll = await authCall(switchedCookie, "/oauth2/update-consent", {
      id: consentAll.id,
      update: { scopes: ["mcp:read", "mcp:write"] },
    });
    expect(updAll.status).toBe(403);
    expect(updAll.body.code).toBe("workspace_suspended");
    const persistedConsents = await db!.query<{ scopes: string[] }>(
      `SELECT scopes FROM oauth_consent WHERE id = ANY (string_to_array($1::text, ','))`,
      [`${consentAll.id},${consentScoped.id}`],
    );
    expect(persistedConsents.every((row) => !row.scopes.includes("mcp:write"))).toBe(true);

    // 3. Revoking (delete-consent) stays operational while suspended, and re-consenting with "*" fails closed.
    const delAll = await authCall(switchedCookie, "/oauth2/delete-consent", { id: consentAll.id });
    expect(delAll.status).toBeLessThan(300);
    const retryWildcard = await driveConsent("*", "mcp:read");
    expect(retryWildcard.status).toBe(403);
    expect(retryWildcard.body.code).toBe("workspace_suspended");
    expect(
      await db!.query(`SELECT 1 FROM oauth_consent WHERE user_id = $1::text AND client_id = $2::text`, [owner.id, client.client_id]),
    ).toHaveLength(0);
  }, 60_000);

  it("fences completeRecovery and checkOne post-probe persistence against workspace suspension", async () => {
    const op = await account("sched-fence-op");
    const owner = await account("sched-fence-owner");

    const mon1Res = await owner.as("/monitors", {
      method: "POST",
      body: { name: "Suspended Recovery Monitor", type: "heartbeat", failureThreshold: 1, recoveryThreshold: 2 },
    });
    expect(mon1Res.status).toBe(201);
    const mon2Res = await owner.as("/monitors", {
      method: "POST",
      body: { name: "Suspended CheckOne Monitor", type: "heartbeat", failureThreshold: 1, recoveryThreshold: 1 },
    });
    expect(mon2Res.status).toBe(201);

    const mon1Initial = await db!.repo.getMonitor(owner.orgId, mon1Res.body.id, null);
    expect(mon1Initial).toBeTruthy();
    expect(await checkOne(db!.repo, mon1Initial!)).toBe("done");
    expect(await db!.repo.hasOpenIncident(mon1Res.body.id, false)).toBe(true);

    // One ping increments consecutiveSuccesses = 1 while leaving mon1 down; set threshold=1 so completeRecovery would resolve if unfenced.
    const pingRes = await fetchJson(app, `/api/heartbeat/${mon1Res.body.heartbeatToken}`, { method: "POST" });
    expect(pingRes.status).toBe(200);
    await db!.query(`UPDATE monitor SET recovery_threshold = 1 WHERE id = $1::uuid`, [mon1Res.body.id]);
    const mon1Down = await db!.repo.getMonitor(owner.orgId, mon1Res.body.id, null);
    expect(mon1Down?.status).toBe("down");
    expect(mon1Down?.consecutiveSuccesses).toBe(1);

    const mon2Down = await db!.repo.getMonitor(owner.orgId, mon2Res.body.id, null);
    expect(mon2Down).toBeTruthy();
    const checksBefore = await db!.query(`SELECT id FROM check_result WHERE monitor_id = $1::uuid`, [mon2Res.body.id]);
    const obsBefore = await db!.query(`SELECT id FROM monitor_observation WHERE monitor_id = $1::uuid`, [mon2Res.body.id]);

    await db!.query(
      `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, 'operator', 'sched-fence', $2::text)`,
      [owner.orgId, op.id],
    );

    expect(await db!.repo.completeRecovery(mon1Down!, "up", 0)).toBeNull();
    expect(await db!.repo.hasOpenIncident(mon1Res.body.id, false)).toBe(true);
    expect((await db!.repo.getMonitor(owner.orgId, mon1Res.body.id, null))?.status).toBe("down");

    expect(await checkOne(db!.repo, mon2Down!)).toBe("skipped");
    expect(await db!.query(`SELECT id FROM check_result WHERE monitor_id = $1::uuid`, [mon2Res.body.id])).toHaveLength(checksBefore.length);
    expect(await db!.query(`SELECT id FROM monitor_observation WHERE monitor_id = $1::uuid`, [mon2Res.body.id])).toHaveLength(obsBefore.length);
    expect(await db!.repo.hasOpenIncident(mon2Res.body.id, false)).toBe(false);
  }, 60_000);
});
