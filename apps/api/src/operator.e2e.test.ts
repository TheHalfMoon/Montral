import { openDatabase } from "@montral/db-pg";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { retryDeliveries } from "./alerts";
import { setTxtResolver } from "./custom-domain";
import { deliverDomainNotices } from "./domain-notice";
import { montralEdition } from "./montral-edition";
import { migrateMontralSchema } from "./schema-migrate";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "operator-e2e-only-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin, TRUST_PROXY: "true" };
const PASSWORD = "correct horse battery staple";

type Res = { status: number; body: any; text: string; headers: Headers };

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) from the base32 secret of an otpauth:// URI. */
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

/** Cookie jar: later Set-Cookie headers replace earlier values; an emptied cookie is dropped. */
function jar(current: string, res: Res): string {
  const map = new Map(current.split("; ").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const));
  for (const c of res.headers.getSetCookie()) {
    const kv = c.split(";")[0];
    const name = kv.slice(0, kv.indexOf("="));
    const value = kv.slice(kv.indexOf("=") + 1);
    if (!value || /max-age=0/i.test(c)) map.delete(name);
    else map.set(name, value);
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe.skipIf(!url)("operator control plane and workspace suspension (PostgreSQL)", () => {
  const db = url ? openDatabase(url, { max: 4 }) : null;
  // the core app for everything; the hosted edition's app only for the webhook inbox routes it mounts
  const app = createApp(openDatabase);
  const hooksApp = createApp(openDatabase, { edition: montralEdition });
  const monitorIds: string[] = [];
  const channelIds: string[] = [];
  beforeAll(async () => {
    await migrateMontralSchema(db!, montralEdition);
  });
  afterAll(async () => {
    // leave nothing due behind for other suites that share the database
    if (monitorIds.length) await db!.query(`UPDATE monitor SET paused = true, next_check_at = now() + interval '30 days' WHERE id = ANY(string_to_array($1::text, ',')::uuid[])`, [monitorIds.join(",")]);
    if (channelIds.length) await db!.query(`DELETE FROM alert_channel WHERE id = ANY(string_to_array($1::text, ',')::uuid[])`, [channelIds.join(",")]);
    await db?.close(1);
  });

  async function fetchJson(target: typeof app, path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; env?: Record<string, string> } = {}): Promise<Res> {
    const r = await target.fetch(new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
      body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    }), { ...env, ...(init.env ?? {}) } as never);
    const text = await r.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body, text, headers: r.headers };
  }
  const authCall = (cookie: string, path: string, body?: unknown, method = "POST") =>
    fetchJson(app, `/api/auth${path}`, { method, headers: { origin, ...(cookie ? { cookie } : {}) }, body });
  let rateLimitCounter = 1;
  async function account(name: string) {
    const email = `${name}-${crypto.randomUUID()}@example.com`;
    // Keep this large PostgreSQL suite from sharing the unknown-client auth bucket with parallel e2e files.
    const testIp = `2001:db8:72:${(rateLimitCounter++).toString(16)}::1`;
    const su = await fetchJson(app, "/api/auth/sign-up/email", { method: "POST", headers: { origin, "x-forwarded-for": testIp }, body: { email, name, password: PASSWORD } });
    expect(su.status).toBe(200);
    const cookie = jar("", su);
    const id = su.body.user.id as string;
    const as = (path: string, init: Parameters<typeof fetchJson>[2] = {}) =>
      fetchJson(app, `/api${path}`, { ...init, headers: { origin, cookie, ...(init.headers ?? {}) } });
    const orgId = (await as("/me")).body.organization.id as string;
    return { email, id, cookie, orgId, as };
  }

  type OperatorCallFn = (cookie: string | null, path: string, init?: Parameters<typeof fetchJson>[2]) => Promise<Res>;

  /** Pause a real request after its middleware suspension read, commit suspension, then verify the endpoint fails with 403. */
  async function raceSuspendedMutation(
    operatorCallFn: OperatorCallFn,
    opCookie: string,
    ownerAccount: Awaited<ReturnType<typeof account>>,
    path: string,
    init: { method: string; body?: unknown },
  ) {
    let reached!: () => void;
    let release!: () => void;
    const atRead = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    let blocked = false;
    const raceAppForMutation = createApp(((...args: Parameters<typeof openDatabase>) => {
      const database = openDatabase(...args);
      const query = database.query.bind(database);
      return new Proxy(database, {
        get(target, property, receiver) {
          if (property === "query") return async (statement: string, params?: unknown[]) => {
            const result = await query(statement, params);
            if (!blocked && String(statement).toLowerCase().includes("from workspace_suspension") && params?.includes(ownerAccount.orgId)) {
              blocked = true;
              reached();
              await released;
            }
            return result;
          };
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as Parameters<typeof createApp>[0]);
    const pending = fetchJson(raceAppForMutation, `/api${path}`, {
      ...init,
      headers: { origin, cookie: ownerAccount.cookie },
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([atRead, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error(`workspace mutation ${path} did not reach the middleware suspension check`)), 10_000); })]);
      if (deadline) clearTimeout(deadline);
      expect((await operatorCallFn(opCookie, `/workspaces/${ownerAccount.orgId}/suspend`, { method: "POST", body: { reason: "abuse" } })).status).toBe(200);
    } finally {
      if (deadline) clearTimeout(deadline);
      release();
    }
    try {
      const refused = await pending;
      expect(refused.status, path).toBe(403);
      expect(refused.body, path).toMatchObject({ code: "workspace_suspended" });
      return refused;
    } finally {
      await operatorCallFn(opCookie, `/workspaces/${ownerAccount.orgId}/unsuspend`, { method: "POST" });
    }
  }

  it("admits only operators signed in with a second factor, suspends a workspace everywhere and restores it", async () => {
    const operator = await account("operator");
    const outsider = await account("not-operator");
    const owner = await account("customer-owner");
    const other = await account("customer-other");
    const ops = { MONTRAL_OPERATOR_USER_IDS: ` ${operator.id} , ` };

    // ── the customer's workspace: a monitor, a status page, API key, webhook inbox and on-call calendar link ────────
    const monitor = await owner.as("/monitors", { method: "POST", body: { name: "Suspended heartbeat", type: "heartbeat", intervalSec: 3600 } });
    expect(monitor.status).toBe(201);
    const otherMonitor = await other.as("/monitors", { method: "POST", body: { name: "Other heartbeat", type: "heartbeat", intervalSec: 3600 } });
    expect(otherMonitor.status).toBe(201);
    monitorIds.push(monitor.body.id, otherMonitor.body.id);
    const slug = `op${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    expect((await owner.as("/status-pages", { method: "POST", body: { slug, title: "Customer status", monitorIds: [monitor.body.id] } })).status).toBe(201);
    const key = await owner.as("/auth/api-key/create", { method: "POST", body: { name: "customer-key", metadata: { organizationId: owner.orgId } } });
    expect(key.status).toBe(200);
    const withKey = (path: string) => fetchJson(app, `/api${path}`, { headers: { "x-api-key": key.body.key } });
    const inbox = await fetchJson(hooksApp, "/api/hooks/inboxes", { method: "POST", headers: { origin, cookie: owner.cookie }, body: { name: "Customer inbox" } });
    expect(inbox.status).toBe(201);
    const deliver = () => fetchJson(hooksApp, inbox.body.path, { method: "POST", body: '{"event":"while-suspended"}' });
    const storedEvents = async () => (await db!.query<{ n: number }>(`SELECT count(*)::int AS n FROM montral_hook_event WHERE inbox_id = $1::uuid`, [inbox.body.id]))[0].n;
    const [{ heartbeat_token: heartbeat }] = await db!.query<{ heartbeat_token: string }>(`SELECT heartbeat_token FROM monitor WHERE id = $1::uuid`, [monitor.body.id]);
    const calendar = await owner.as("/oncall/calendar", { method: "POST" });
    expect(calendar.status).toBe(201);
    const calendarPath = new URL(calendar.body.url).pathname;
    expect((await fetchJson(app, calendarPath)).status).toBe(200);

    // ── who is an operator ──────────────────────────────────────────────────────────────────────────────────────
    const operatorCall = (cookie: string | null, path: string, init: Parameters<typeof fetchJson>[2] = {}) =>
      fetchJson(app, `/api/operator${path}`, { ...init, headers: { origin, ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) }, env: { ...ops, ...(init.env ?? {}) } });
    const forbidden = (r: Res) => {
      expect(r.status).toBe(403);
      // the refusal is the same for everyone and names nothing
      expect(r.body).toEqual({ error: "Forbidden" });
      expect(r.headers.get("cache-control")).toBe("no-store");
    };
    forbidden(await operatorCall(null, "/workspaces"));
    forbidden(await operatorCall(null, "/audit"));
    forbidden(await operatorCall(outsider.cookie, "/audit"));
    forbidden(await operatorCall(null, "/audit", { headers: { "x-api-key": key.body.key } }));
    forbidden(await operatorCall(outsider.cookie, "/workspaces"));
    forbidden(await operatorCall(outsider.cookie, `/workspaces/${owner.orgId}`));
    forbidden(await operatorCall(outsider.cookie, `/workspaces/${owner.orgId}/suspension-history`));
    forbidden(await operatorCall(null, `/workspaces/${owner.orgId}/suspension-history`, { headers: { "x-api-key": key.body.key } }));
    forbidden(await operatorCall(outsider.cookie, `/workspaces/${owner.orgId}/suspend`, { method: "POST", body: { reason: "abuse" } }));
    expect(await db!.query(`SELECT 1 FROM workspace_suspension WHERE organization_id = $1`, [owner.orgId])).toHaveLength(0);
    // listed, but no two-factor authentication yet
    forbidden(await operatorCall(operator.cookie, "/workspaces"));

    // two-factor is turned on from the sign-up session: the session this mints did NOT pass a second factor at sign-in
    const enabled = await authCall(operator.cookie, "/two-factor/enable", { password: PASSWORD });
    expect(enabled.status).toBe(200);
    const confirmed = await authCall(operator.cookie, "/two-factor/verify-totp", { code: totp(enabled.body.totpURI) });
    expect(confirmed.status).toBe(200);
    const enrolledCookie = jar(operator.cookie, confirmed);
    expect((await db!.query<{ on: boolean }>(`SELECT two_factor_enabled AS on FROM "user" WHERE id = $1`, [operator.id]))[0].on).toBe(true);
    // two-factor enabled, but this session never passed a second factor (like a GitHub, SSO or handoff sign-in): refused
    forbidden(await operatorCall(enrolledCookie, "/workspaces"));
    // a session made without the second factor, even with the flag set directly, is refused
    const plainSession = await authCall("", "/sign-in/email", { email: operator.email, password: PASSWORD });
    expect(plainSession.body.twoFactorRedirect).toBe(true);
    expect(jar("", plainSession)).not.toMatch(/session_token=/);

    // a real second-factor sign-in (password, then a backup code) is recorded and admitted
    const verified = await authCall(jar("", plainSession), "/two-factor/verify-backup-code", { code: enabled.body.backupCodes[0] });
    expect(verified.status).toBe(200);
    const opCookie = jar("", verified);
    expect(opCookie).toMatch(/session_token=/);
    const recorded = await db!.query<{ session_id: string }>(`SELECT m.session_id FROM operator_mfa_session m JOIN session s ON s.id = m.session_id WHERE s.user_id = $1`, [operator.id]);
    expect(recorded).toHaveLength(1);
    expect((await operatorCall(opCookie, "/workspaces")).status).toBe(200);
    // it expires: an old second-factor sign-in no longer counts
    await db!.query(`UPDATE operator_mfa_session SET verified_at = now() - interval '13 hours' WHERE session_id = $1`, [recorded[0].session_id]);
    forbidden(await operatorCall(opCookie, "/workspaces"));
    await db!.query(`UPDATE operator_mfa_session SET verified_at = now() WHERE session_id = $1`, [recorded[0].session_id]);
    // turning two-factor off ends it at once (the session is read fresh, not from the cookie cache)
    await db!.query(`UPDATE "user" SET two_factor_enabled = false WHERE id = $1`, [operator.id]);
    forbidden(await operatorCall(opCookie, "/workspaces"));
    await db!.query(`UPDATE "user" SET two_factor_enabled = true WHERE id = $1`, [operator.id]);
    // with two-factor, but not listed (empty variable: no operators at all)
    forbidden(await operatorCall(opCookie, "/workspaces", { env: { MONTRAL_OPERATOR_USER_IDS: "" } }));
    forbidden(await operatorCall(opCookie, "/workspaces", { env: { MONTRAL_OPERATOR_USER_IDS: outsider.id } }));
    // the operator's own API key is not an operator credential, alone or next to the session cookie
    const opKey = await authCall(opCookie, "/api-key/create", { name: "operator-key", metadata: { organizationId: operator.orgId } });
    expect(opKey.status).toBe(200);
    forbidden(await operatorCall(null, "/workspaces", { headers: { "x-api-key": opKey.body.key } }));
    forbidden(await operatorCall(null, "/workspaces", { headers: { authorization: `Bearer ${opKey.body.key}` } }));
    forbidden(await operatorCall(opCookie, "/workspaces", { headers: { "x-api-key": opKey.body.key } }));
    // a write from another site is refused even with the operator's cookie
    forbidden(await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspend`, { method: "POST", headers: { origin: "https://evil.example" }, body: { reason: "abuse" } }));

    // ── list and search ─────────────────────────────────────────────────────────────────────────────────────────
    const listed = await operatorCall(opCookie, `/workspaces?q=${encodeURIComponent(owner.email)}`);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.body.workspaces).toEqual([expect.objectContaining({ id: owner.orgId, memberCount: 1, monitorCount: 1, ownerEmail: owner.email, suspended: false, plan: null })]);
    const page1 = await operatorCall(opCookie, "/workspaces?limit=1");
    expect(page1.body.workspaces).toHaveLength(1);
    expect(typeof page1.body.next).toBe("string");
    const page2 = await operatorCall(opCookie, `/workspaces?limit=1&cursor=${page1.body.next}`);
    expect(page2.status).toBe(200);
    expect(page2.body.workspaces[0].id).not.toBe(page1.body.workspaces[0].id);
    expect((await operatorCall(opCookie, "/workspaces?cursor=not-a-cursor")).status).toBe(400);
    expect((await operatorCall(opCookie, "/workspaces?q=" + "x".repeat(101))).status).toBe(400);
    expect((await operatorCall(opCookie, "/workspaces/does-not-exist")).status).toBe(404);
    const before = await operatorCall(opCookie, `/workspaces/${owner.orgId}`);
    expect(before.body).toMatchObject({ id: owner.orgId, suspended: false, suspension: null, usage: { credits: null, emails: null } });

    // ── suspend ─────────────────────────────────────────────────────────────────────────────────────────────────
    expect((await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspend`, { method: "POST", body: { reason: "because" } })).status).toBe(400);
    expect((await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspend`, { method: "POST", body: { reason: "abuse", note: "x".repeat(501) } })).status).toBe(400);
    expect((await operatorCall(opCookie, `/workspaces/nope/suspend`, { method: "POST", body: { reason: "abuse" } })).status).toBe(404);
    // Pause a real request after its middleware suspension read, commit suspension, then let the monitor write proceed.
    let reachedSuspensionRead!: () => void;
    let releaseSuspensionRead!: () => void;
    const suspensionReadReached = new Promise<void>((resolve) => { reachedSuspensionRead = resolve; });
    const suspensionReadRelease = new Promise<void>((resolve) => { releaseSuspensionRead = resolve; });
    let blockedSuspensionRead = false;
    const raceOwner = await account("suspension-race");
    const barrierOpenDatabase = ((...args: Parameters<typeof openDatabase>) => {
      const database = openDatabase(...args);
      const query = database.query.bind(database);
      return new Proxy(database, {
        get(target, property, receiver) {
          if (property === "query") return async (statement: string, params?: unknown[]) => {
            const result = await query(statement, params);
            if (!blockedSuspensionRead && String(statement).toLowerCase().includes("from workspace_suspension") && params?.includes(raceOwner.orgId)) {
              blockedSuspensionRead = true;
              reachedSuspensionRead();
              await suspensionReadRelease;
            }
            return result;
          };
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as Parameters<typeof createApp>[0];
    const barrierApp = createApp(barrierOpenDatabase);
    const raceMonitorName = `suspension-race-${crypto.randomUUID()}`;
    const createDuringSuspension = fetchJson(barrierApp, "/api/monitors", {
      method: "POST", headers: { origin, cookie: raceOwner.cookie },
      body: { name: raceMonitorName, type: "heartbeat", intervalSec: 3600 },
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        suspensionReadReached,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("monitor request did not reach the suspension check")), 10_000); }),
      ]);
      if (timeout) clearTimeout(timeout);
      expect((await operatorCall(opCookie, `/workspaces/${raceOwner.orgId}/suspend`, { method: "POST", body: { reason: "abuse" } })).status).toBe(200);
    } finally {
      if (timeout) clearTimeout(timeout);
      releaseSuspensionRead();
    }
    const refusedCreate = await createDuringSuspension;
    expect(refusedCreate.status).toBe(403);
    expect(refusedCreate.body).toMatchObject({ code: "workspace_suspended" });
    expect(await db!.query(`SELECT id FROM monitor WHERE organization_id = $1 AND name = $2`, [raceOwner.orgId, raceMonitorName])).toHaveLength(0);

    // Exercise other monitor write boundaries after a request has passed middleware but before its repository write.
    const runSuspendedMutation = (ownerAccount: Awaited<ReturnType<typeof account>>, path: string, init: { method: string; body?: unknown }) =>
      raceSuspendedMutation(operatorCall, opCookie, ownerAccount, path, init);

    const updateOwner = await account("monitor-update-race");
    const updateTarget = await updateOwner.as("/monitors", { method: "POST", body: { name: "Before suspension", type: "heartbeat", intervalSec: 3600 } });
    expect(updateTarget.status).toBe(201);
    monitorIds.push(updateTarget.body.id);
    const updateStartedAt = Date.now();
    const rescheduled = await updateOwner.as(`/monitors/${updateTarget.body.id}`, { method: "PATCH", body: { intervalSec: 7200 } });
    expect(rescheduled.status).toBe(200);
    const scheduledState = (await db!.query<{ interval_sec: number; next_check_at: string }>(`SELECT interval_sec, next_check_at FROM monitor WHERE id = $1::uuid`, [updateTarget.body.id]))[0];
    expect(scheduledState.interval_sec).toBe(7200);
    expect(new Date(scheduledState.next_check_at).getTime()).toBeGreaterThanOrEqual(updateStartedAt + 7_199_000);
    const beforeRefusedUpdate = await db!.query<{ name: string; interval_sec: number; next_check_at: string }>(`SELECT name, interval_sec, next_check_at FROM monitor WHERE id = $1::uuid`, [updateTarget.body.id]);
    await runSuspendedMutation(updateOwner, `/monitors/${updateTarget.body.id}`, { method: "PATCH", body: { name: "After suspension", intervalSec: 10800 } });
    expect(await db!.query<{ name: string; interval_sec: number; next_check_at: string }>(`SELECT name, interval_sec, next_check_at FROM monitor WHERE id = $1::uuid`, [updateTarget.body.id])).toEqual(beforeRefusedUpdate);

    const deleteOwner = await account("monitor-delete-race");
    const deleteTarget = await deleteOwner.as("/monitors", { method: "POST", body: { name: "Keep after suspension", type: "heartbeat", intervalSec: 3600 } });
    expect(deleteTarget.status).toBe(201);
    monitorIds.push(deleteTarget.body.id);
    await runSuspendedMutation(deleteOwner, `/monitors/${deleteTarget.body.id}`, { method: "DELETE" });
    expect(await db!.query(`SELECT id FROM monitor WHERE id = $1::uuid`, [deleteTarget.body.id])).toHaveLength(1);

    const importOwner = await account("monitor-import-race");
    const importId = `suspension-race-${crypto.randomUUID()}`;
    await runSuspendedMutation(importOwner, "/monitors/import", {
      method: "POST", body: { source: "json", monitors: [{ sourceId: importId, name: "Blocked import", type: "heartbeat", intervalSec: 3600 }] },
    });
    expect(await db!.query(`SELECT id FROM monitor WHERE organization_id = $1 AND import_source_id = $2`, [importOwner.orgId, importId])).toHaveLength(0);

    // Project writes have their own persistence fence; each race pauses after requireOrg observed the workspace active.
    const projectOwner = await account("project-mutation-race");
    const [{ id: projectId }] = await db!.query<{ id: string }>(`SELECT id FROM project WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [projectOwner.orgId]);
    const blockedProjectName = `blocked-${crypto.randomUUID()}`;
    await runSuspendedMutation(projectOwner, "/projects", { method: "POST", body: { name: blockedProjectName } });
    expect(await db!.query(`SELECT id FROM project WHERE organization_id = $1 AND name = $2`, [projectOwner.orgId, blockedProjectName])).toHaveLength(0);

    const projectBeforeRename = await db!.query<{ name: string }>(`SELECT name FROM project WHERE id = $1::uuid`, [projectId]);
    await runSuspendedMutation(projectOwner, `/projects/${projectId}`, { method: "PATCH", body: { name: `blocked-rename-${crypto.randomUUID()}` } });
    expect(await db!.query<{ name: string }>(`SELECT name FROM project WHERE id = $1::uuid`, [projectId])).toEqual(projectBeforeRename);

    const projectPath = `/projects/${projectId}/alerting`;
    const savedAlerting = await projectOwner.as(projectPath, { method: "PUT", body: { reminderIntervalMin: 15, reminderEmail: true, escalation: [] } });
    expect(savedAlerting.status).toBe(200);
    const alertingBeforeRefusedUpdate = (await projectOwner.as(projectPath)).body;
    await runSuspendedMutation(projectOwner, projectPath, { method: "PUT", body: { reminderIntervalMin: null, reminderEmail: false, escalation: [] } });
    expect((await projectOwner.as(projectPath)).body).toEqual(alertingBeforeRefusedUpdate);

    const projectDeleteTarget = await projectOwner.as("/projects", { method: "POST", body: { name: `delete-target-${crypto.randomUUID()}` } });
    expect(projectDeleteTarget.status).toBe(201);
    await runSuspendedMutation(projectOwner, `/projects/${projectDeleteTarget.body.id}`, { method: "DELETE" });
    expect(await db!.query(`SELECT id FROM project WHERE id = $1::uuid AND organization_id = $2`, [projectDeleteTarget.body.id, projectOwner.orgId])).toHaveLength(1);
    expect((await projectOwner.as(`/projects/${projectDeleteTarget.body.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await projectOwner.as(`/projects/${projectId}`, { method: "DELETE" })).toMatchObject({ status: 400, body: { error: "A workspace needs at least one project" } });
    expect(await db!.query(`SELECT id FROM project WHERE id = $1::uuid AND organization_id = $2`, [projectId, projectOwner.orgId])).toHaveLength(1);

    const channelCreateOwner = await account("channel-create-race");
    await runSuspendedMutation(channelCreateOwner, "/channels", {
      method: "POST", body: { type: "email", name: "Blocked channel", config: { to: "blocked@example.test" } },
    });
    expect(await db!.query(`SELECT id FROM alert_channel WHERE organization_id = $1 AND name = 'Blocked channel'`, [channelCreateOwner.orgId])).toHaveLength(0);

    const channelMutationOwner = await account("channel-mutation-race");
    const channel = await channelMutationOwner.as("/channels", { method: "POST", body: { type: "email", name: "Before suspension", config: { to: "before@example.test" } } });
    expect(channel.status).toBe(201);
    channelIds.push(channel.body.id);
    const beforeChannelUpdate = await db!.query<{ name: string; enabled: boolean }>(`SELECT name, enabled FROM alert_channel WHERE id = $1::uuid`, [channel.body.id]);
    await runSuspendedMutation(channelMutationOwner, `/channels/${channel.body.id}`, { method: "PATCH", body: { name: "After suspension" } });
    expect(await db!.query<{ name: string; enabled: boolean }>(`SELECT name, enabled FROM alert_channel WHERE id = $1::uuid`, [channel.body.id])).toEqual(beforeChannelUpdate);
    await runSuspendedMutation(channelMutationOwner, `/channels/${channel.body.id}`, { method: "DELETE" });
    expect(await db!.query(`SELECT id FROM alert_channel WHERE id = $1::uuid`, [channel.body.id])).toHaveLength(1);

    const testChannel = await db!.repo.createChannel(channelMutationOwner.orgId, null, {
      type: "slack", name: "Synthetic dispatch", config: { url: "https://hooks.slack.com/services/T000/B000/TEST" }, enabled: true, autoEnable: false,
    });
    channelIds.push(testChannel.id);
    const outboundFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", outboundFetch);
    try {
      await runSuspendedMutation(channelMutationOwner, `/channels/${testChannel.id}/test`, { method: "POST" });
      expect(outboundFetch).not.toHaveBeenCalled();
      expect(await db!.query(`SELECT id FROM alert_delivery WHERE channel_id = $1::uuid`, [testChannel.id])).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }

    const NOTE = "internal ticket 4711: phishing kit";
    const suspended = await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspend`, { method: "POST", body: { reason: "abuse", note: NOTE } });
    expect(suspended.status).toBe(200);
    expect(suspended.body).toEqual({ id: owner.orgId, suspended: true, reason: "abuse" });
    const detail = await operatorCall(opCookie, `/workspaces/${owner.orgId}`);
    expect(detail.body).toMatchObject({ suspended: true, suspension: { reason: "abuse", note: NOTE, suspendedBy: operator.id } });

    // the member API refuses sessions and API keys alike, reads and writes
    for (const r of [await owner.as("/monitors"), await owner.as("/me"), await owner.as("/monitors", { method: "POST", body: { name: "x", type: "heartbeat", intervalSec: 3600 } }), await withKey("/monitors")]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("workspace_suspended");
      expect(r.text).not.toContain(NOTE);
    }
    // other workspaces are untouched
    expect((await other.as("/monitors")).status).toBe(200);

    // Better Auth's own workspace endpoints: no invitations, renames, deletion, new or changed keys, account deletion
    // switching to the suspended workspace is allowed (and makes it the session's active workspace, which Better Auth
    // falls back to when a call names no organizationId)
    const activated = await authCall(owner.cookie, "/organization/set-active", { organizationId: owner.orgId });
    expect(activated.status).toBe(200);
    const ownerCookie = jar(owner.cookie, activated);
    const refusedAuth = async (path: string, body: unknown, status = 403) => {
      const r = await authCall(ownerCookie, path, body);
      expect(r.status, path).toBe(status);
      if (status === 403) expect(r.body?.code, path).toBe("workspace_suspended");
    };
    const invitee = () => `invitee-${crypto.randomUUID()}@example.com`;
    const invitations = async () => (await db!.query(`SELECT 1 FROM invitation WHERE organization_id = $1`, [owner.orgId])).length;
    const name = async () => (await db!.query<{ name: string }>(`SELECT name FROM organization WHERE id = $1`, [owner.orgId]))[0].name;
    const nameBefore = await name();
    await refusedAuth("/organization/invite-member", { organizationId: owner.orgId, email: invitee(), role: "member" });
    await refusedAuth("/organization/invite-member", { email: invitee(), role: "member" });
    await refusedAuth("/organization/update", { organizationId: owner.orgId, data: { name: "Renamed while suspended" } });
    await refusedAuth("/organization/update", { data: { name: "Renamed via active workspace" } });
    // decoy fields that Better Auth ignores never replace the active workspace: a real slug or invitation of another
    // workspace adds that workspace to the check, the active one is still checked; an unknown one is refused outright
    const [{ slug: otherSlug }] = await db!.query<{ slug: string }>(`SELECT slug FROM organization WHERE id = $1`, [other.orgId]);
    const otherInvite = await authCall(other.cookie, "/organization/invite-member", { organizationId: other.orgId, email: invitee(), role: "member" });
    expect(otherInvite.status).toBe(200);
    await refusedAuth("/organization/invite-member", { email: invitee(), role: "member", organizationSlug: otherSlug });
    await refusedAuth("/organization/invite-member", { email: invitee(), role: "member", invitationId: otherInvite.body.id });
    await refusedAuth("/organization/invite-member", { email: invitee(), role: "member", organizationSlug: `nope-${crypto.randomUUID()}` }, 400);
    await refusedAuth("/organization/invite-member?invitationId=missing", { email: invitee(), role: "member" }, 400);
    await refusedAuth("/organization/update", { data: { name: "Renamed via decoy slug" }, organizationSlug: otherSlug });
    await refusedAuth("/organization/update", { data: { name: "Renamed via decoy invitation" }, invitationId: otherInvite.body.id });
    await refusedAuth("/organization/update", { data: { name: "Renamed via unknown slug" }, organizationSlug: `nope-${crypto.randomUUID()}` }, 400);
    await refusedAuth("/organization/update?invitationId=missing", { data: { name: "Renamed via unknown invitation" } }, 400);
    // an organizationId in the query string of a POST is ignored by Better Auth (it acts on the active workspace): it never
    // replaces the active workspace in the check, whether it names another real workspace or nothing at all
    await refusedAuth(`/organization/update?organizationId=${encodeURIComponent(other.orgId)}`, { data: { name: "Renamed via query id" } });
    await refusedAuth(`/organization/update?organizationId=nonexistent-${crypto.randomUUID()}`, { data: { name: "Renamed via unknown query id" } });
    await refusedAuth(`/organization/invite-member?organizationId=${encodeURIComponent(other.orgId)}`, { email: invitee(), role: "member" });
    await refusedAuth(`/organization/invite-member?organizationId=nonexistent-${crypto.randomUUID()}`, { email: invitee(), role: "member" });
    expect(await invitations()).toBe(0);
    expect(await name()).toBe(nameBefore);
    await refusedAuth("/organization/delete", { organizationId: owner.orgId });
    await refusedAuth("/api-key/create", { name: "while-suspended", metadata: { organizationId: owner.orgId } });
    await refusedAuth("/api-key/update", { keyId: key.body.id, name: "renamed-while-suspended" });
    await refusedAuth("/delete-user", { password: PASSWORD });
    expect(await db!.query(`SELECT 1 FROM "user" WHERE id = $1`, [owner.id])).toHaveLength(1);
    expect(await db!.query(`SELECT 1 FROM organization WHERE id = $1`, [owner.orgId])).toHaveLength(1);
    // nor can anything delete it by cascade while the suspension stands
    await expect(db!.query(`DELETE FROM organization WHERE id = $1`, [owner.orgId])).rejects.toThrow();
    expect(await db!.query(`SELECT 1 FROM workspace_suspension WHERE organization_id = $1`, [owner.orgId])).toHaveLength(1);
    // reading, switching and listing workspaces still work
    expect((await authCall(ownerCookie, "/organization/set-active", { organizationId: owner.orgId })).status).toBe(200);
    expect((await authCall(ownerCookie, "/organization/list", undefined, "GET")).status).toBe(200);

    // the scheduler does not claim the suspended workspace's monitors: the earliest due monitor is skipped
    await db!.query(`UPDATE monitor SET paused = false, next_check_at = '1970-01-01T00:00:00Z' WHERE id = $1::uuid`, [monitor.body.id]);
    await db!.query(`UPDATE monitor SET paused = false, next_check_at = '1970-01-01T00:00:01Z' WHERE id = $1::uuid`, [otherMonitor.body.id]);
    expect((await db!.repo.claimDue(1)).map((m) => m.id)).toEqual([otherMonitor.body.id]);
    await db!.query(`UPDATE monitor SET next_check_at = now() + interval '30 days' WHERE id = $1::uuid`, [otherMonitor.body.id]);

    // webhook capture is refused before anything is stored; a wrong secret still gets the plain 404
    expect((await deliver()).status).toBe(403);
    expect((await deliver()).body.code).toBe("workspace_suspended");
    expect(await storedEvents()).toBe(0);
    expect((await fetchJson(hooksApp, inbox.body.path.slice(0, -1) + (inbox.body.path.endsWith("0") ? "1" : "0"), { method: "POST", body: "{}" })).status).toBe(404);

    // heartbeats are not recorded; the on-call calendar feed is not served
    expect((await fetchJson(app, `/api/heartbeat/${heartbeat}`, { method: "POST" })).status).toBe(403);
    expect((await fetchJson(app, calendarPath)).status).toBe(404);

    // the public status page, its summary and its feeds do not exist while suspended
    for (const path of ["", "/summary", "/rss.xml", "/maintenance.ics", "/incidents", "/llms.txt"]) {
      expect((await fetchJson(app, `/api/public/status/${slug}${path}`)).status, path).toBe(404);
    }
    // the badge answers like it does for a page that does not exist: "unknown"
    const badge = await fetchJson(app, `/api/public/status/${slug}/badge.svg`);
    expect(badge.text).toContain("unknown");
    expect((await fetchJson(app, `/api/public/status/${slug}/subscribe`, { method: "POST", body: { email: "visitor@example.com" } })).status).toBe(404);

    // ── unsuspend restores everything; the data was kept ────────────────────────────────────────────────────────
    expect((await operatorCall(outsider.cookie, `/workspaces/${owner.orgId}/unsuspend`, { method: "POST" })).status).toBe(403);
    const restored = await operatorCall(opCookie, `/workspaces/${owner.orgId}/unsuspend`, { method: "POST" });
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual({ id: owner.orgId, suspended: false });
    const monitors = await owner.as("/monitors");
    expect(monitors.status).toBe(200);
    expect(JSON.stringify(monitors.body)).toContain(monitor.body.id);
    expect((await withKey("/monitors")).status).toBe(200);
    expect((await db!.repo.claimDue(1)).map((m) => m.id)).toEqual([monitor.body.id]);
    expect((await deliver()).status).toBe(202);
    expect(await storedEvents()).toBe(1);
    expect((await fetchJson(app, `/api/public/status/${slug}`)).status).toBe(200);
    expect((await fetchJson(app, `/api/heartbeat/${heartbeat}`, { method: "POST" })).status).toBe(200);
    expect((await fetchJson(app, calendarPath)).status).toBe(200);
    expect((await authCall(owner.cookie, "/api-key/update", { keyId: key.body.id, name: "renamed-after" })).status).toBe(200);
    // unsuspending again changes and records nothing
    expect((await operatorCall(opCookie, `/workspaces/${owner.orgId}/unsuspend`, { method: "POST" })).status).toBe(200);

    // ── the customer sees both actions in their own audit log, attributed to the operator role, without the note ──
    const audit = await owner.as("/audit-events?action=workspace&limit=50");
    expect(audit.status).toBe(200);
    const events = audit.body.events as { action: string; actorType: string; actorId: string | null; actorLabel: string; changes: any; targetId: string }[];
    expect(events.map((e) => e.action).sort()).toEqual(["workspace.suspend", "workspace.unsuspend"]);
    for (const e of events) {
      expect(e).toMatchObject({ actorType: "system", actorId: null, actorLabel: "Montral operator", targetId: owner.orgId, changes: { values: { reason: "abuse" } } });
    }
    expect(audit.text).not.toContain(NOTE);
    expect(audit.text).not.toContain(operator.id);

    // Operator-only read of the same retained, privacy-scrubbed workspace actions.
    const history = await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspension-history?limit=2`);
    expect(history.status).toBe(200);
    expect(history.headers.get("cache-control")).toBe("no-store");
    expect(history.body.workspaceId).toBe(owner.orgId);
    expect(history.body.events).toHaveLength(2);
    expect(history.body.events.map((e: { action: string }) => e.action).sort()).toEqual(["workspace.suspend", "workspace.unsuspend"]);
    for (const action of history.body.events) {
      expect(action).toMatchObject({ reason: "abuse" });
      expect(new Date(action.createdAt).toISOString()).toBe(action.createdAt);
    }
    expect(history.text).not.toContain(NOTE);
    expect(history.text).not.toContain(operator.id);
    expect(history.text).not.toContain("owner_email");

    // Unified, read-only platform timeline includes only *operator* events,
    // with microsecond keyset pagination and no customer notes or unrelated activity.
    const workspaceAudit = await operatorCall(opCookie, `/audit?source=workspace&q=${encodeURIComponent(owner.orgId)}&limit=1`);
    expect(workspaceAudit.status).toBe(200);
    expect(workspaceAudit.headers.get("cache-control")).toBe("no-store");
    expect(workspaceAudit.body.events).toHaveLength(1);
    expect(workspaceAudit.body.events[0]).toMatchObject({ source: "workspace", target: owner.orgId, operatorId: operator.id, reason: "abuse" });
    expect(workspaceAudit.body.next).toEqual(expect.any(String));
    const nextAudit = await operatorCall(opCookie,
      `/audit?source=workspace&q=${encodeURIComponent(owner.orgId)}&limit=1&cursor=${encodeURIComponent(workspaceAudit.body.next)}`);
    expect(nextAudit.status).toBe(200);
    expect(nextAudit.body.events).toHaveLength(1);
    expect(nextAudit.body.events[0].id).not.toBe(workspaceAudit.body.events[0].id);
    expect(nextAudit.body.next).toBeNull();
    expect(workspaceAudit.text + nextAudit.text).not.toContain(NOTE);
    expect(nextAudit.body.events[0].operatorId).toBe(operator.id);
    expect([workspaceAudit.body.events[0].action, nextAudit.body.events[0].action].sort())
      .toEqual(["workspace.suspend", "workspace.unsuspend"]);

    // Older replicas/historical actions carry no private identity: never infer it
    // from the current suspension row, the operator allowlist or another event.
    const [legacy] = await db!.query<{ id: string }>(`INSERT INTO audit_event
      (organization_id,actor_type,actor_label,action,target_type,target_id)
      VALUES ($1,'system','Montral operator','workspace.unsuspend','workspace',$1) RETURNING id`, [other.orgId]);
    const historical = await operatorCall(opCookie, `/audit?source=workspace&q=${other.orgId}`);
    expect(historical.body.events).toEqual([expect.objectContaining({ id: legacy.id, operatorId: null })]);

    // Private identity is immutable, and its retention follows the customer event.
    const eventId = workspaceAudit.body.events[0].id;
    await expect(db!.query(`UPDATE workspace_operator_audit SET operator_id='forged' WHERE audit_event_id=$1::uuid`, [eventId])).rejects.toThrow();
    await expect(db!.query(`DELETE FROM workspace_operator_audit WHERE audit_event_id=$1::uuid`, [eventId])).rejects.toThrow();

    // Match the same safe target prefix across operator sources and every probe audit family.
    const probeRegion = owner.orgId.slice(0, 16);
    const probeNote = "private-probe-note-must-never-leak";
    const fingerprint = "a".repeat(64);
    try {
      const eventAt = "2026-11-25T12:00:00.000Z";
      await db!.query(`INSERT INTO probe_region_drain_event(region,action,operator_id,note,created_at)
        VALUES ($1,'drain',$2,$3,$4)`, [probeRegion, operator.id, probeNote, eventAt]);
      await db!.query(`INSERT INTO probe_region_lifecycle_event(region,action,operator_id,created_at)
        VALUES ($1,'deactivate',$2,$3)`, [probeRegion, operator.id, eventAt]);
      await db!.query(`INSERT INTO probe_region_validation_event(region,outcome,configuration_fingerprint,operator_id,created_at)
        VALUES ($1,'validated',$2,$3,$4), ($1,'credential_mismatch',$2,$3,$4)`,
      [probeRegion, fingerprint, operator.id, eventAt]);

      // Multiple append-only tables can reuse the same numeric ID. Namespace IDs
      // in the union cursor so tied events remain distinct and keyset paging cannot skip one.
      const probeEvents: any[] = [];
      let next: string | null = null;
      do {
        const page = await operatorCall(opCookie,
          `/audit?source=probe&q=${probeRegion}&limit=1${next ? `&cursor=${encodeURIComponent(next)}` : ""}`);
        expect(page.status).toBe(200);
        expect(page.body.events).toHaveLength(1);
        probeEvents.push(...page.body.events);
        next = page.body.next;
      } while (next);
      expect(probeEvents).toHaveLength(4);
      expect(new Set(probeEvents.map((event) => event.id)).size).toBe(4);
      expect(probeEvents.map((event) => event.action).sort()).toEqual([
        "probe.deactivate", "probe.drain", "probe.validation.credential_mismatch", "probe.validation.validated",
      ]);
      for (const event of probeEvents) expect(event).toMatchObject({
        source: "probe", target: probeRegion, operatorId: operator.id, reason: null,
      });
      expect(probeEvents.map((event) => event.id)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^drain:/), expect.stringMatching(/^lifecycle:/),
        expect.stringMatching(/^validation:/),
      ]));
      const platform = await operatorCall(opCookie, `/audit?source=probe&q=${probeRegion}&limit=5`);
      expect(platform.body.events).toHaveLength(4);
      expect(platform.text).not.toContain(probeNote);
      expect(platform.text).not.toContain(fingerprint);
      expect(platform.text).not.toContain(NOTE);
      // A search for a private note returns nothing; only safe target IDs are searchable.
      expect((await operatorCall(opCookie, `/audit?q=${probeNote}`)).body.events).toEqual([]);
      const combined = await operatorCall(opCookie, `/audit?q=${probeRegion}&limit=10`);
      expect(combined.status).toBe(200);
      expect(combined.body.events).toHaveLength(6);
      expect(combined.body.events.map((entry: { action: string }) => entry.action).sort()).toEqual([
        "probe.deactivate", "probe.drain", "probe.validation.credential_mismatch", "probe.validation.validated",
        "workspace.suspend", "workspace.unsuspend",
      ]);
      expect(combined.text).not.toContain(probeNote);
      expect(combined.text).not.toContain(NOTE);
      expect((await operatorCall(opCookie, `/audit?source=workspace&q=${probeRegion}`)).body.events).toHaveLength(2);
      for (const bad of ["/audit?source=other", "/audit?limit=0", "/audit?limit=101",
        "/audit?limit=1.5", "/audit?cursor=not-a-cursor", "/audit?q=" + "x".repeat(101)]) {
        expect((await operatorCall(opCookie, bad)).status, bad).toBe(400);
      }
    } finally {
      await db!.query("DELETE FROM probe_region_drain_event WHERE region=$1", [probeRegion]);
    }
    expect((await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspension-history?limit=1`)).body.events).toHaveLength(1);
    for (const badLimit of ["0", "51", "-1", "1.5", "not-a-number"]) {
      expect((await operatorCall(opCookie, `/workspaces/${owner.orgId}/suspension-history?limit=${badLimit}`)).status).toBe(400);
    }
    expect((await operatorCall(opCookie, "/workspaces/does-not-exist/suspension-history")).status).toBe(404);
    const untouchedHistory = await operatorCall(opCookie, `/workspaces/${other.orgId}/suspension-history`);
    expect(untouchedHistory.status).toBe(200);
    expect(untouchedHistory.body.events).toEqual([expect.objectContaining({ id: legacy.id, action: "workspace.unsuspend" })]);
    // Only the deliberate legacy fixture reached the other workspace's log.
    expect((await other.as("/audit-events?action=workspace")).body.events.map((e: { id: string }) => e.id)).toEqual([legacy.id]);
  });

  it("couples private attribution to audit rollback and workspace deletion", async () => {
    const orgId = `operator-identity-${crypto.randomUUID()}`;
    await db!.query(`INSERT INTO organization (id,name,slug,created_at) VALUES ($1,$1,$1,now())`, [orgId]);
    const eventId = crypto.randomUUID();
    try {
      await expect(db!.transaction!(async (tx) => {
        await tx.query(`INSERT INTO audit_event (id,organization_id,actor_type,actor_label,action,target_type,target_id)
          VALUES ($1::uuid,$2,'system','Montral operator','workspace.suspend','workspace',$2)`, [eventId, orgId]);
        // The private identity constraint fails after the customer event insert.
        await tx.query(`INSERT INTO workspace_operator_audit (audit_event_id,operator_id) VALUES ($1::uuid,'')`, [eventId]);
      })).rejects.toThrow();
      expect(await db!.query(`SELECT id FROM audit_event WHERE id=$1::uuid`, [eventId])).toEqual([]);
      await db!.query(`INSERT INTO audit_event (id,organization_id,actor_type,actor_label,action,target_type,target_id)
        VALUES ($1::uuid,$2,'system','Montral operator','workspace.suspend','workspace',$2)`, [eventId, orgId]);
      await db!.query(`INSERT INTO workspace_operator_audit (audit_event_id,operator_id) VALUES ($1::uuid,'deleted-operator')`, [eventId]);
      // No user FK: removing an operator account never erases attribution.
      expect(await db!.query(`SELECT operator_id FROM workspace_operator_audit WHERE audit_event_id=$1::uuid`, [eventId]))
        .toEqual([{ operator_id: "deleted-operator" }]);
      // Even if a broken guard allowed TRUNCATE, the sentinel rolls it back.
      await expect(db!.transaction!(async (tx) => {
        await tx.query(`TRUNCATE workspace_operator_audit`);
        throw new Error("truncate guard missing");
      })).rejects.toThrow("workspace_operator_audit is append-only");

      const oldEventId = crypto.randomUUID();
      await db!.query(`INSERT INTO audit_event (id,organization_id,actor_type,actor_label,action,target_type,target_id,created_at)
        VALUES ($1::uuid,$2,'system','Montral operator','workspace.unsuspend','workspace',$2,now()-interval '40 days')`, [oldEventId, orgId]);
      await db!.query(`INSERT INTO workspace_operator_audit (audit_event_id,operator_id) VALUES ($1::uuid,'old-operator')`, [oldEventId]);
      // Use the parent's existing retention gate on this fixture only; a global
      // prune would interfere with unrelated tests sharing the database.
      await db!.transaction!(async (tx) => {
        await tx.query(`SELECT set_config('montral.audit_prune_before', extract(epoch FROM now()-interval '30 days')::text, true)`);
        await tx.query(`DELETE FROM audit_event WHERE id=$1::uuid`, [oldEventId]);
      });
      expect(await db!.query(`SELECT audit_event_id FROM workspace_operator_audit WHERE audit_event_id=$1::uuid`, [oldEventId])).toEqual([]);
      await db!.query(`DELETE FROM organization WHERE id=$1`, [orgId]);
      expect(await db!.query(`SELECT audit_event_id FROM workspace_operator_audit WHERE audit_event_id=$1::uuid`, [eventId])).toEqual([]);
    } finally {
      await db!.query(`DELETE FROM organization WHERE id=$1`, [orgId]);
    }
  });

  it("leaves suspended workspaces out of every scheduled claim (alerts, retries, reminders, escalations, mails, reports)", async () => {
    const owner = await account("claims-owner");
    // two workspaces seeded directly; ids sort before any generated id, so the ordered claims meet them first
    const tag = crypto.randomUUID().slice(0, 8);
    const S = `00000000-opS-${tag}`; // suspended
    const T = `00000000-opT-${tag}`; // active, otherwise identical
    const seed = async (org: string) => {
      await db!.query(`INSERT INTO organization (id, name, slug, created_at) VALUES ($1, $1, lower($1), now())`, [org]);
      await db!.query(`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1 || '-m', $1, $2, 'owner', now())`, [org, owner.id]);
      const [p] = await db!.query<{ id: string }>(`INSERT INTO project (organization_id, name, reminder_interval_min) VALUES ($1, 'P', 5) RETURNING id`, [org]);
      const [m] = await db!.query<{ id: string }>(
        `INSERT INTO monitor (organization_id, project_id, name, target, type, paused, next_check_at) VALUES ($1, $2::uuid, 'M', 'https://example.com', 'browser', false, now() + interval '30 days') RETURNING id`,
        [org, p.id],
      );
      monitorIds.push(m.id);
      return { project: p.id, monitor: m.id };
    };
    const s = await seed(S);
    const t = await seed(T);
    const [deferredHttp] = await db!.query<{ id: string }>(
      `INSERT INTO monitor (organization_id, project_id, name, target, type, paused, next_check_at)
       VALUES ($1, $2::uuid, 'Deferred customer API', 'https://example.com/health', 'http', false, now() + interval '30 days') RETURNING id`,
      [T, t.project],
    );
    monitorIds.push(deferredHttp.id);
    try {
      await db!.query(`INSERT INTO workspace_suspension (organization_id, reason) VALUES ($1, 'operator')`, [S]);
      const at = (org: string) => (org === S ? "1970-01-01T00:00:00Z" : "1970-01-01T00:00:01Z");

      // claimDelivery: a queued alert of the suspended workspace is not claimed
      const queued = async (org: string, next: string | null) =>
        (await db!.query<{ id: string }>(
          `INSERT INTO alert_delivery (organization_id, channel_name, channel_type, kind, ok, status, attempts, next_attempt_at) VALUES ($1, 'c', 'email', 'incident.opened', false, 'pending', 0, $2::timestamptz) RETURNING id`,
          [org, next],
        ))[0].id;
      expect(await db!.repo.claimDelivery(await queued(S, null))).toBeNull();
      expect((await db!.repo.claimDelivery(await queued(T, null)))?.organizationId).toBe(T);

      // claimRetries: the earliest due retry belongs to the suspended workspace and is passed over
      const retryS = await queued(S, at(S));
      const retryT = await queued(T, at(T));
      await db!.repo.claimRetries(1);
      const status = async (id: string) => (await db!.query<{ status: string }>(`SELECT status FROM alert_delivery WHERE id = $1::uuid`, [id]))[0].status;
      expect(await status(retryS)).toBe("pending");
      expect(await status(retryT)).not.toBe("pending");

      // claimReminders and claimEscalations: the earliest due incident belongs to the suspended workspace
      const incident = async (org: string, ids: { project: string; monitor: string }) =>
        (await db!.query<{ id: string }>(
          `INSERT INTO incident (organization_id, project_id, monitor_id, title, next_reminder_at, next_escalation_at) VALUES ($1, $2::uuid, $3::uuid, 'down', $4::timestamptz, $4::timestamptz) RETURNING id`,
          [org, ids.project, ids.monitor, at(org)],
        ))[0].id;
      const incS = await incident(S, s);
      const incT = await incident(T, t);
      expect((await db!.repo.claimReminders(1)).map((r) => r.incident.id)).toEqual([incT]);
      await db!.repo.claimEscalations(1);
      const inc = async (id: string) => (await db!.query<{ reminder_count: number; escalation_level: number }>(`SELECT reminder_count, escalation_level FROM incident WHERE id = $1::uuid`, [id]))[0];
      expect(await inc(incS)).toEqual({ reminder_count: 0, escalation_level: 0 });
      expect((await inc(incT)).escalation_level).toBe(1);

      // A retry claimed while active must recheck suspension before calling its provider.
      const [webhook] = await db!.query<{ id: string }>(
        `INSERT INTO alert_channel (organization_id, project_id, name, type, config, enabled)
         VALUES ($1, $2::uuid, 'Race webhook', 'webhook', $3::jsonb, true) RETURNING id`,
        [T, t.project, JSON.stringify({ url: "https://hooks.example.invalid/suspension-race" })],
      );
      const [racingDelivery] = await db!.query<{ id: string }>(
        `INSERT INTO alert_delivery (organization_id, project_id, channel_id, channel_name, channel_type, kind, incident_id, monitor_name, ok, status, attempts, next_attempt_at)
         VALUES ($1, $2::uuid, $3::uuid, 'Race webhook', 'webhook', 'incident.opened', $4::uuid, 'M', false, 'pending', 0, now() - interval '1 minute') RETURNING id`,
        [T, t.project, webhook.id, incT],
      );
      const claimRetries = db!.repo.claimRetries.bind(db!.repo);
      let suspendedAfterClaim = false;
      const raceRepo = {
        ...db!.repo,
        claimRetries: async (limit: number) => {
          const claimed = await claimRetries(limit);
          if (claimed.some((item) => item.delivery.id === racingDelivery.id)) {
            await db!.query(`INSERT INTO workspace_suspension (organization_id, reason) VALUES ($1, 'operator')`, [T]);
            suspendedAfterClaim = true;
          }
          return claimed;
        },
      };
      const providerFetch = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", providerFetch);
      try {
        await retryDeliveries(raceRepo as never);
        expect(suspendedAfterClaim).toBe(true);
        expect(providerFetch).not.toHaveBeenCalled();
        expect(await status(racingDelivery.id)).toBe("skipped");
        await db!.query(`DELETE FROM workspace_suspension WHERE organization_id = $1`, [T]);
      } finally {
        vi.unstubAllGlobals();
      }

      // claimMaintenanceReminders: a followed status page of each, a window starting within the reminder period
      const window = async (org: string) => {
        const [page] = await db!.query<{ id: string }>(
          `INSERT INTO status_page (organization_id, slug, title, maintenance_reminder_hours) VALUES ($1, lower($1) || '-p', 'Page', 24) RETURNING id`, [org]);
        await db!.query(`INSERT INTO status_subscriber (status_page_id, email, token, confirmed_at) VALUES ($1::uuid, $2, $3, now())`, [page.id, `sub-${crypto.randomUUID()}@example.com`, crypto.randomUUID()]);
        const [w] = await db!.query<{ id: string }>(
          `INSERT INTO maintenance_window (organization_id, name, starts_at, ends_at) VALUES ($1, 'Upgrade', now() + interval '1 hour', now() + interval '2 hours') RETURNING id`, [org]);
        return { id: w.id, page: page.id };
      };
      const { id: wS, page: pageS } = await window(S);
      const { id: wT, page: pageT } = await window(T);
      const claimedWindows = (await db!.repo.claimMaintenanceReminders(500)).map((r) => r.window.id);
      expect(claimedWindows).toContain(wT);
      expect(claimedWindows).not.toContain(wS);
      expect(await db!.query(`SELECT 1 FROM maintenance_reminder WHERE maintenance_id = $1::uuid`, [wS])).toHaveLength(0);

      // custom-domain notices: a queued notice of each page; only the active workspace's is claimed for sending
      const notice = async (org: string, page: string) =>
        (await db!.query<{ id: string }>(
          `INSERT INTO alert_delivery (organization_id, channel_name, channel_type, kind, ok, status, attempts, target_user_id, status_page_id, monitor_name)
           VALUES ($1, 'o', 'email', 'domain.failing', false, 'pending', 0, $2, $3::uuid, 'status.example.com') RETURNING id`,
          [org, owner.id, page],
        ))[0].id;
      const noticeS = await notice(S, pageS);
      const noticeT = await notice(T, pageT);
      await deliverDomainNotices((sql, params) => db!.query(sql, params), { pageIds: [pageS, pageT] });
      const claimedAt = async (id: string) => (await db!.query<{ claimed_at: Date | null; status: string }>(`SELECT claimed_at, status FROM alert_delivery WHERE id = $1::uuid`, [id]))[0];
      expect(await claimedAt(noticeS)).toEqual({ claimed_at: null, status: "pending" });
      expect((await claimedAt(noticeT)).claimed_at).not.toBeNull();

      // pendingUncheckedDigests: both browser monitors and the active non-browser monitor are unchecked.
      // One workspace gets one digest containing all types; the suspended workspace stays excluded.
      await db!.query(`UPDATE monitor SET unchecked_since = now(), unchecked_notified_at = NULL WHERE id = ANY(string_to_array($1::text, ',')::uuid[])`, [`${s.monitor},${t.monitor},${deferredHttp.id}`]);
      const digests = await db!.repo.pendingUncheckedDigests!();
      expect(digests.map((d) => d.organizationId)).toContain(T);
      expect(digests.map((d) => d.organizationId)).not.toContain(S);
      const active = digests.find((d) => d.organizationId === T)!;
      expect(active.monitors.map((m) => m.id).sort()).toEqual([t.monitor, deferredHttp.id].sort());
      expect(active.monitors.find((m) => m.id === deferredHttp.id)).toMatchObject({
        name: "Deferred customer API", type: "http", reason: "Scheduled check deferred because workspace plan information was unavailable",
      });
      // A paused or already-notified monitor must not reappear in the digest.
      await db!.query(`UPDATE monitor SET paused = true WHERE id = $1::uuid`, [deferredHttp.id]);
      expect((await db!.repo.pendingUncheckedDigests!()).find((d) => d.organizationId === T)?.monitors.map((m) => m.id)).not.toContain(deferredHttp.id);
      await db!.query(`UPDATE monitor SET paused = false, unchecked_notified_at = now() WHERE id = $1::uuid`, [deferredHttp.id]);
      expect((await db!.repo.pendingUncheckedDigests!()).find((d) => d.organizationId === T)?.monitors.map((m) => m.id)).not.toContain(deferredHttp.id);

      // monthly reports, legacy and with recipients: both workspaces opted in; the first by id is the suspended one
      await db!.query(`INSERT INTO workspace_setting (organization_id, monthly_report) VALUES ($1, true), ($2, true)`, [S, T]);
      const month = `19${String(10 + Math.floor(Math.random() * 89)).padStart(2, "0")}-0${1 + Math.floor(Math.random() * 9)}`;
      expect(await db!.repo.claimMonthlyReports(month, 1)).toEqual([T]);
      await db!.query(`UPDATE workspace_setting SET last_report_month = NULL WHERE organization_id = $1`, [T]);
      const month2 = month.replace(/^19/, "18");
      expect(await db!.repo.claimMonthlyReportsWithRecipients(month2, 1)).toEqual([T]);
    } finally {
      await db!.query(`DELETE FROM workspace_suspension WHERE organization_id = ANY(string_to_array($1::text, ','))`, [`${S},${T}`]);
      await db!.query(`DELETE FROM organization WHERE id = ANY(string_to_array($1::text, ','))`, [`${S},${T}`]).catch(() => {});
    }
  });

  it("fences every status-page management route against concurrent suspension over HTTP", async () => {
    const opUser = await account("status-op");
    const statusOwner = await account("status-page-race");
    const opEnv = { MONTRAL_OPERATOR_USER_IDS: opUser.id };
    const enabled = await authCall(opUser.cookie, "/two-factor/enable", { password: PASSWORD });
    expect(enabled.status).toBe(200);
    expect((await authCall(opUser.cookie, "/two-factor/verify-totp", { code: totp(enabled.body.totpURI) })).status).toBe(200);
    const plain = await authCall("", "/sign-in/email", { email: opUser.email, password: PASSWORD });
    const verified = await authCall(jar("", plain), "/two-factor/verify-backup-code", { code: enabled.body.backupCodes[0] });
    expect(verified.status).toBe(200);
    const opCookie = jar("", verified);
    const opCall: OperatorCallFn = (cookie, path, init = {}) =>
      fetchJson(app, `/api/operator${path}`, { ...init, headers: { origin, ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) }, env: { ...opEnv, ...(init.env ?? {}) } });

    const uid = crypto.randomUUID().slice(0, 8);
    const pageSlug = `sp-race-${uid}`;
    const blockedSlug = `sp-blk-${uid}`;
    const created = await statusOwner.as("/status-pages", {
      method: "POST",
      body: { slug: pageSlug, title: "Before", visibility: "password", password: PASSWORD },
    });
    expect(created.status).toBe(201);
    const pageId = created.body.id as string;

    await raceSuspendedMutation(opCall, opCookie, statusOwner, "/status-pages", {
      method: "POST", body: { slug: blockedSlug, title: "Blocked create" },
    });
    expect(await db!.query(`SELECT id FROM status_page WHERE slug = $1`, [blockedSlug])).toHaveLength(0);

    const emptyPatch = await statusOwner.as(`/status-pages/${pageId}`, { method: "PATCH", body: {} });
    expect(emptyPatch.status).toBe(400);

    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}`, {
      method: "PATCH", body: { title: "After" },
    });
    expect((await db!.query<{ title: string }>(`SELECT title FROM status_page WHERE id = $1::uuid`, [pageId]))[0].title).toBe("Before");

    const beforeVersion = (await db!.query<{ access_version: number }>(`SELECT access_version FROM status_page WHERE id = $1::uuid`, [pageId]))[0].access_version;
    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/access/revoke`, { method: "POST" });
    expect((await db!.query<{ access_version: number }>(`SELECT access_version FROM status_page WHERE id = $1::uuid`, [pageId]))[0].access_version).toBe(beforeVersion);

    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/share-links`, {
      method: "POST", body: { label: "Blocked link" },
    });
    expect(await db!.query(`SELECT id FROM status_page_share_link WHERE status_page_id = $1::uuid`, [pageId])).toHaveLength(0);

    const linkRes = await statusOwner.as(`/status-pages/${pageId}/share-links`, { method: "POST", body: { label: "Active link" } });
    expect(linkRes.status).toBe(201);
    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/share-links/${linkRes.body.id}`, { method: "DELETE" });
    expect((await db!.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM status_page_share_link WHERE id = $1::uuid`, [linkRes.body.id]))[0].revoked_at).toBeNull();

    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/domain`, {
      method: "PUT", body: { domain: `blocked-${uid}.example.com` },
    });
    expect((await db!.query<{ custom_domain: string | null }>(`SELECT custom_domain FROM status_page WHERE id = $1::uuid`, [pageId]))[0].custom_domain).toBeNull();

    const verifyDomain = `verify-${uid}.example.com`;
    const domainSet = await statusOwner.as(`/status-pages/${pageId}/domain`, { method: "PUT", body: { domain: verifyDomain } });
    expect(domainSet.status).toBe(200);
    setTxtResolver(async () => [[domainSet.body.customDomainRecord.value]]);
    try {
      await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/domain/verify`, { method: "POST" });
    } finally {
      setTxtResolver(undefined);
    }
    expect((await db!.query<{ custom_domain_verified_at: Date | null }>(`SELECT custom_domain_verified_at FROM status_page WHERE id = $1::uuid`, [pageId]))[0].custom_domain_verified_at).toBeNull();

    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/domain`, { method: "DELETE" });
    expect((await db!.query<{ custom_domain: string | null }>(`SELECT custom_domain FROM status_page WHERE id = $1::uuid`, [pageId]))[0].custom_domain).toBe(verifyDomain);

    const [{ id: subId }] = await db!.query<{ id: string }>(
      `INSERT INTO status_subscriber (status_page_id, email, token, locale) VALUES ($1::uuid, $2, $3, 'en') RETURNING id`,
      [pageId, `sub-${uid}@example.test`, crypto.randomUUID().replace(/-/g, "")],
    );
    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}/subscribers/${subId}`, { method: "DELETE" });
    expect(await db!.query(`SELECT id FROM status_subscriber WHERE id = $1::uuid`, [subId])).toHaveLength(1);

    await raceSuspendedMutation(opCall, opCookie, statusOwner, `/status-pages/${pageId}`, { method: "DELETE" });
    expect(await db!.query(`SELECT id FROM status_page WHERE id = $1::uuid`, [pageId])).toHaveLength(1);

    const [{ n: auditCount }] = await db!.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_event WHERE organization_id = $1 AND action LIKE 'status_page.%'`,
      [statusOwner.orgId],
    );
    expect(auditCount).toBe(3);
  }, 30_000);
});
