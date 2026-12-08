import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { auditChanges } from "./audit";
import type { AppEnv, Bindings } from "./env";
import { limitedJsonBody, strictJsonObjectBody } from "./json-body-budget";
import { crossOriginSessionWrite } from "./middleware";
import { operatorMfaSatisfied } from "./operator-mfa";
import { allow, clientIp } from "./ratelimit";
import {
  allAvailableRegions,
  availableRegions,
  invalidateManagedProbeCache,
  isRegionAvailable,
  isRegionConfigured,
  parseProbeRegions,
  probeCredentialMode,
  probeConfigurationFingerprint,
  resetProbeRegionCache,
  validateProbeRegion,
} from "./probes";
import { AUTO, REGION_ID } from "./regions";
import { parseManagedProbeRegistrationInput } from "./managed-probe-registration";
import type { ProbeRegionState } from "@montral/repo";
import { isSuspensionReason, SUSPENSION_NOTE_MAX } from "./suspension";
import { createPrivateKey } from "node:crypto";
import { generateAndPrepareManagedProbeCredential } from "./managed-probe-credential-prepare";
import { deliverManagedProbeEnrollment } from "./managed-probe-enrollment-delivery";
import { deliverManagedProbeActivation, flushPendingManagedProbeRevocations } from "./managed-probe-lifecycle-delivery";
import { MAX_MANAGED_PROBE_OVERLAP_MS } from "./managed-probe-lifecycle-protocol";

/**
 * Operator (platform staff) control plane, mounted at /api/operator outside requireOrg. See docs/OPERATOR.md.
 *
 * Who is an operator: a user whose id is listed in MONTRAL_OPERATOR_USER_IDS, signed in with a browser session (never
 * an API key or an OAuth/MCP agent token), with two-factor authentication enabled. Everyone else gets the same 403,
 * whether or not they are signed in, so the API tells a non-operator nothing about workspaces or operators.
 *
 * What an operator can do: list and look up workspaces (name, slug, size, owner email, plan and usage, suspension) and
 * suspend or unsuspend one; list probe regions with their health and drain, undrain, deactivate or reactivate one. Monitor targets, alert
 * channels, incidents and member lists are not exposed here.
 */

/** The configured operator user ids; an empty or unset variable means there are no operators. */
export function operatorIds(env: Pick<Bindings, "MONTRAL_OPERATOR_USER_IDS"> | undefined): Set<string> {
  return new Set((env?.MONTRAL_OPERATOR_USER_IDS ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 200));
}

const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function encodeOperatorCursor(at: string, id: string): string {
  return b64url(`${at}|${id}`);
}
/** null for anything this API did not issue. */
export function decodeOperatorCursor(raw: string): { at: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(raw)) return null;
  try {
    const [at, id, ...rest] = atob(raw.replace(/-/g, "+").replace(/_/g, "/")).split("|");
    return !rest.length && CURSOR_AT.test(at ?? "") && ORG_ID.test(id ?? "") ? { at, id } : null;
  } catch {
    return null;
  }
}

const OPERATOR_AUDIT_CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
/** A keyset cursor over two distinct, existing append-only audit sources. */
export function encodePlatformAuditCursor(at: string, source: "workspace" | "probe", id: string): string {
  return b64url(JSON.stringify([at, source, id]));
}
export function decodePlatformAuditCursor(raw: string): { at: string; source: "workspace" | "probe"; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(raw)) return null;
  try {
    const parsed: unknown = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/")));
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [at, source, id] = parsed;
    const parsedTime = typeof at === "string" && OPERATOR_AUDIT_CURSOR_AT.test(at)
      ? Date.parse(at.slice(0, 19) + "Z") : NaN;
    const validProbeId = typeof id === "string" && /^(?:[1-9]\d{0,18}|(?:drain|lifecycle|validation|managed_reg|managed_cred):[1-9]\d{0,18})$/.test(id);
    if (!Number.isFinite(parsedTime) || new Date(parsedTime).toISOString().slice(0, 19) !== at.slice(0, 19)
      || (source !== "workspace" && source !== "probe")
      || typeof id !== "string"
      || (source === "workspace" ? !UUID.test(id) : !validProbeId)) return null;
    return { at, source, id };
  } catch { return null; }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const deny = (c: Context) => {
  c.header("cache-control", "no-store");
  return c.json({ error: "Forbidden" }, 403);
};

/**
 * Admits platform operators only. Order matters: credentials other than a session are refused before anything is
 * looked up; a known client address is limited before the session lookup, and every session is limited after it (a
 * deployment without a trusted proxy cannot tell addresses apart, and one shared bucket would let anyone lock
 * operators out).
 *
 * The session is read from the database, never from the 5-minute cookie cache, so a revoked session or a disabled
 * second factor ends operator access at once. It must have been created by a second-factor sign-in (operator-mfa.ts).
 */
export const requireOperator = createMiddleware<AppEnv>(async (c, next) => {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  const repo = c.get("repo");
  const ip = clientIp(c);
  if (ip && !(await allow(repo, `operator:ip:${ip}`, 120, 60))) return c.json({ error: "Too many requests, try again later" }, 429);
  // API keys and OAuth/MCP agent tokens travel in these headers: an operator request is a browser session or nothing
  if (c.req.header("authorization") !== undefined || c.req.header("x-api-key") !== undefined) return deny(c);
  const operators = operatorIds(c.env);
  if (!operators.size) return deny(c);
  const session = (await c.get("auth").api.getSession({ headers: c.req.raw.headers, query: { disableCookieCache: true } }).catch(() => null)) as
    { user: { id: string }; session: { id: string } } | null;
  if (!session?.user?.id || !session.session?.id) return deny(c);
  if (!(await allow(repo, `operator:session:${session.session.id}`, 120, 60))) return c.json({ error: "Too many requests, try again later" }, 429);
  if (!operators.has(session.user.id)) return deny(c);
  if (crossOriginSessionWrite(c)) return deny(c);
  const database = c.get("database");
  if (!(await operatorMfaSatisfied((sql, params) => database.query(sql, params), session.user.id, session.session.id))) return deny(c);
  if (!(await allow(repo, `operator:user:${session.user.id}`, 120, 60))) return c.json({ error: "Too many requests, try again later" }, 429);
  c.set("operatorId", session.user.id);
  await next();
});

type WorkspaceRow = {
  id: string; name: string; slug: string; created_at: Date | string; cursor_at: string;
  member_count: number; owner_email: string | null; monitor_count: number; suspended: boolean;
};

const WORKSPACE_COLUMNS = `o.id, o.name, o.slug, o.created_at,
  to_char(o.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_at,
  (SELECT count(*)::int FROM member m WHERE m.organization_id = o.id) AS member_count,
  (SELECT u.email FROM member m JOIN "user" u ON u.id = m.user_id
     WHERE m.organization_id = o.id AND 'owner' = ANY (string_to_array(m.role, ','))
     ORDER BY m.created_at, m.user_id LIMIT 1) AS owner_email,
  (SELECT count(*)::int FROM monitor mo WHERE mo.organization_id = o.id) AS monitor_count,
  EXISTS (SELECT 1 FROM workspace_suspension s WHERE s.organization_id = o.id) AS suspended`;

const likeContains = (s: string) => "%" + s.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";

async function planOf(c: Context<AppEnv>, orgId: string): Promise<string | null> {
  try {
    return (await c.get("entitlements").plan(orgId))?.id ?? null;
  } catch {
    return null;
  }
}

const toWorkspace = async (c: Context<AppEnv>, r: WorkspaceRow) => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  createdAt: new Date(r.created_at).toISOString(),
  memberCount: Number(r.member_count),
  ownerEmail: r.owner_email,
  monitorCount: Number(r.monitor_count),
  suspended: !!r.suspended,
  plan: await planOf(c, r.id),
});

/** One server log line per operator action: who, what, which workspace and the reason, never the note. */
function logAction(operatorId: string, action: "suspend" | "unsuspend", orgId: string, reason: string | null) {
  console.log(`operator action: ${action} workspace=${orgId} operator=${operatorId}${reason ? ` reason=${reason}` : ""}`);
}

/** A probe that has not answered for this long, without being seen failing either, is reported as "unknown". */
export const PROBE_SILENT_AFTER_MS = 15 * 60_000;
export const PROBE_DRAIN_NOTE_MAX = 200;

/** One region's line in the operator view: configuration, drain flag, last-seen health and how many monitors use it. */
export function probeRegionView(id: string, name: string | null, state: ProbeRegionState | undefined, monitors: number, now = Date.now()) {
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  const status = state?.enabled === false ? "deactivated"
    : state?.drained ? "drained"
    : state?.unreachableSince ? "unreachable"
    : state?.lastAnswerAt && now - new Date(state.lastAnswerAt).getTime() <= PROBE_SILENT_AFTER_MS ? "up"
    : "unknown";
  return {
    id, name: name ?? id, configured: name !== null, status, monitors, enabled: state?.enabled ?? true,
    drained: state?.drained ?? false, drainedAt: iso(state?.drainedAt), drainedBy: state?.drainedBy ?? null, drainNote: state?.drainNote ?? null,
    lastUndrainedAt: iso(state?.lastUndrainedAt), lastUndrainedBy: state?.lastUndrainedBy ?? null,
    lastAnswerAt: iso(state?.lastAnswerAt), lastUnreachableAt: iso(state?.lastUnreachableAt),
    lastUnreachableReason: state?.lastUnreachableReason ?? null, unreachableSince: iso(state?.unreachableSince),
  };
}

function logProbeAction(operatorId: string, action: "drain" | "undrain" | "activate" | "deactivate", region: string) {
  console.log(`operator action: ${action} region=${region} operator=${operatorId}`);
}

async function changeProbeEnabled(c: Context<AppEnv>, enabled: boolean) {
  const id = c.req.param("id");
  if (!id || !REGION_ID.test(id) || id === AUTO || !isRegionConfigured(id)) return c.json({ error: "Not found" }, 404);
  const repo = c.get("repo");
  if (!repo.setProbeRegionEnabled) return c.json({ error: "Probe lifecycle is not available on this backend" }, 501);
  const operatorId = c.get("operatorId")!;
  if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
  const body = await strictJsonObjectBody(c.req.raw, 2048);
  if (Object.keys(body).length) return c.json({ error: "Lifecycle actions accept an empty object only" }, 400);
  let result: Awaited<ReturnType<NonNullable<typeof repo.setProbeRegionEnabled>>>;
  let configurationFingerprint: string | null = null;
  try {
    if (enabled) configurationFingerprint = await probeConfigurationFingerprint(id, c.env.BETTER_AUTH_SECRET);
    result = await repo.setProbeRegionEnabled(id, enabled, operatorId, configurationFingerprint);
  }
  catch { return c.json({ error: "Probe lifecycle action could not be recorded" }, 503); }
  if (result.validationRequired) return c.json({ error: "A successful credential-possession validation from the last five minutes is required", code: "probe_activation_requires_recent_validation" }, 409);
  if (result.changed) {
    resetProbeRegionCache();
    logProbeAction(operatorId, enabled ? "activate" : "deactivate", id);
  }
  return c.json({ id, enabled: result.enabled, changed: result.changed });
}

function managedProbeRegistrationView(registration: {
  region: string; displayName: string; endpointUrl: string; state: string; createdBy: string; updatedBy: string; createdAt: Date; updatedAt: Date;
}) {
  return {
    ...registration,
    createdAt: new Date(registration.createdAt).toISOString(),
    updatedAt: new Date(registration.updatedAt).toISOString(),
    // Registration metadata is not proof of credential possession and is never an execution target.
    executionEnabled: false as const,
  };
}

export function managedProbeSignerFromEnv(
  env: Pick<Bindings, "MONTRAL_MANAGED_PROBE_ENROLLMENT_KEY_ID" | "MONTRAL_MANAGED_PROBE_ENROLLMENT_PRIVATE_KEY">,
) {
  const keyId = env.MONTRAL_MANAGED_PROBE_ENROLLMENT_KEY_ID?.trim();
  const pem = env.MONTRAL_MANAGED_PROBE_ENROLLMENT_PRIVATE_KEY;
  if (!keyId || !/^[A-Za-z0-9_-]{1,32}$/.test(keyId) || !pem || pem.length > 8192) return null;
  try {
    const signingKey = createPrivateKey(pem.replace(/\\n/g, "\n"));
    if (signingKey.asymmetricKeyType !== "ed25519" || signingKey.type !== "private") return null;
    return { keyId, signingKey };
  } catch {
    return null;
  }
}

function managedProbeGrantSigner(c: Context<AppEnv>) {
  return managedProbeSignerFromEnv(c.env);
}

async function changeManagedProbeRegistrationState(c: Context<AppEnv>, state: "registered" | "suspended" | "revoked") {
  const region = c.req.param("id");
  if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
  const repo = c.get("repo");
  if (!repo.transitionManagedProbeRegistration) return c.json({ error: "Managed probe registration is not available on this backend" }, 501);
  const operatorId = c.get("operatorId")!;
  if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
  const body = await strictJsonObjectBody(c.req.raw, 2048);
  if (Object.keys(body).length) return c.json({ error: "Lifecycle actions accept an empty object only" }, 400);
  let result: Awaited<ReturnType<NonNullable<typeof repo.transitionManagedProbeRegistration>>>;
  try { result = await repo.transitionManagedProbeRegistration(region, state, operatorId); }
  catch { return c.json({ error: "Managed probe lifecycle action could not be recorded" }, 503); }
  if (result.outcome === "missing") return c.json({ error: "Not found" }, 404);
  if (result.outcome === "invalid_transition") return c.json({ error: "Invalid managed probe lifecycle transition", state: result.current }, 409);
  if (result.outcome === "changed" && (state === "revoked" || state === "suspended")) {
    invalidateManagedProbeCache(region);
  }
  if (result.outcome === "changed" && state === "revoked") {
    const signer = managedProbeGrantSigner(c);
    if (signer && repo.pendingManagedProbeRevocations && repo.ackManagedProbeRevocation) {
      try { await flushPendingManagedProbeRevocations({ repo, region, ...signer }); } catch { /* outbox retains pending delivery */ }
    }
  }
  return c.json({ registration: managedProbeRegistrationView(result.registration) });
}

type Query = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

/**
 * Runs a suspension change and its audit event together: in one transaction when the backend has them, so a failed
 * audit write rolls the change back; otherwise the callers write the audit event before the change.
 */
async function atomically<T>(c: Context<AppEnv>, work: (query: Query) => Promise<T>): Promise<T> {
  const database = c.get("database");
  if (database.transaction) return database.transaction((scoped) => work((sql, params) => scoped.query(sql, params)));
  return work((sql, params) => database.query(sql, params));
}

/** One statement writes the customer-safe event and its private operator identity.
 * The surrounding mutation transaction fails closed if either insert fails. */
function recordOperatorAudit(query: Query, orgId: string, action: string, reason: string, operatorId: string) {
  return query(`WITH customer_event AS (
    INSERT INTO audit_event (organization_id, actor_type, actor_label, action, target_type, target_id, changes, created_at)
    VALUES ($1::text, 'system', 'Montral operator', $2::text, 'workspace', $1::text, $3::jsonb, clock_timestamp())
    RETURNING id
  )
  INSERT INTO workspace_operator_audit (audit_event_id, operator_id)
  SELECT id, $4::text FROM customer_event`, [orgId, action, JSON.stringify(auditChanges({ reason })), operatorId]);
}

export const operatorApi = new Hono<AppEnv>()
  .use("*", requireOperator)
  /** Read-only, bounded unified platform timeline from existing operator actions.
   * Other customer audit rows and private operator notes are excluded entirely.
   * Private workspace identities are joined only here, never in customer reads.
   */
  .get("/audit", async (c) => {
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "limit must be between 1 and 100" }, 400);
    const source = c.req.query("source") ?? "all";
    if (source !== "all" && source !== "workspace" && source !== "probe")
      return c.json({ error: "source must be all, workspace or probe" }, 400);
    const q = (c.req.query("q") ?? "").trim();
    if (q.length > 100) return c.json({ error: "q must be at most 100 characters" }, 400);
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor ? decodePlatformAuditCursor(rawCursor) : null;
    if (rawCursor && !cursor) return c.json({ error: "Invalid cursor" }, 400);
    const params: unknown[] = [];
    const filters: string[] = [];
    if (source !== "all") {
      params.push(source);
      filters.push(`source = $${params.length}::text`);
    }
    if (q) {
      params.push(likeContains(q.toLowerCase()));
      filters.push(`lower(target) LIKE $${params.length}::text`);
    }
    if (cursor) {
      params.push(cursor.at, cursor.source, cursor.id);
      const n = params.length;
      filters.push(`(created_at AT TIME ZONE 'UTC', source, sort_id) < ($${n - 2}::timestamp, $${n - 1}::text, $${n}::text)`);
    }
    params.push(limit + 1);
    const rows = await c.get("database").query<{
      source: "workspace" | "probe"; id: string; sort_id: string; action: string; target: string;
      operator_id: string | null; reason: string | null;
      created_at: Date | string; cursor_at: string;
    }>(`
      WITH actions AS (
        SELECT 'workspace'::text AS source, a.id::text AS id, a.id::text AS sort_id,
          a.action, a.organization_id::text AS target,
          w.operator_id, a.changes->'values'->>'reason' AS reason,
          a.created_at
        FROM audit_event a
        LEFT JOIN workspace_operator_audit w ON w.audit_event_id = a.id
        WHERE a.actor_type='system' AND a.actor_label='Montral operator'
          AND a.target_type='workspace' AND a.target_id=a.organization_id
          AND a.action IN ('workspace.suspend','workspace.unsuspend')
        UNION ALL
        SELECT 'probe'::text AS source, ('drain:' || p.id)::text AS id, p.id::text AS sort_id,
          ('probe.' || p.action)::text AS action, p.region::text AS target,
          p.operator_id::text AS operator_id, NULL::text AS reason, p.created_at
        FROM probe_region_drain_event p
        WHERE p.action IN ('drain','undrain')
        UNION ALL
        SELECT 'probe'::text AS source, ('lifecycle:' || p.id)::text AS id, ('lifecycle:' || p.id)::text AS sort_id,
          ('probe.' || p.action)::text AS action, p.region::text AS target,
          p.operator_id::text AS operator_id, NULL::text AS reason, p.created_at
        FROM probe_region_lifecycle_event p
        WHERE p.action IN ('activate','deactivate')
        UNION ALL
        SELECT 'probe'::text AS source, ('validation:' || p.id)::text AS id, ('validation:' || p.id)::text AS sort_id,
          ('probe.validation.' || p.outcome)::text AS action, p.region::text AS target,
          p.operator_id::text AS operator_id, NULL::text AS reason, p.created_at
        FROM probe_region_validation_event p
        WHERE p.outcome IN ('validated','identity_mismatch','credential_mismatch','unavailable')
        UNION ALL
        SELECT 'probe'::text AS source, ('managed_reg:' || m.id)::text AS id, ('managed_reg:' || m.id)::text AS sort_id,
          ('managed_probe.' || m.action)::text AS action, m.region::text AS target,
          m.operator_id::text AS operator_id, NULL::text AS reason, m.created_at
        FROM managed_probe_registration_event m
        UNION ALL
        SELECT 'probe'::text AS source, ('managed_cred:' || mc.id)::text AS id, ('managed_cred:' || mc.id)::text AS sort_id,
          ('managed_probe.credential.' || mc.action)::text AS action, mc.region::text AS target,
          mc.operator_id::text AS operator_id, NULL::text AS reason, mc.created_at
        FROM managed_probe_credential_event mc
      )
      SELECT source,id,sort_id,action,target,operator_id,reason,created_at,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_at
      FROM actions
      ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
      ORDER BY created_at DESC, source DESC, sort_id DESC LIMIT $${params.length}::int
    `, params);
    const more = rows.length > limit;
    const shown = more ? rows.slice(0, limit) : rows;
    const last = shown[shown.length - 1];
    return c.json({ events: shown.map((r) => ({
      source: r.source, id: r.id, action: r.action, target: r.target,
      // Historical/older-replica actions have no private identity; keep null.
      operatorId: r.operator_id, reason: r.reason,
      createdAt: new Date(r.created_at).toISOString(),
    })), next: more && last ? encodePlatformAuditCursor(last.cursor_at, last.source, last.sort_id) : null });
  })
  .get("/workspaces", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (q.length > 100) return c.json({ error: "q must be at most 100 characters" }, 400);
    const limitRaw = Number(c.req.query("limit") ?? 50);
    const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 50;
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor ? decodeOperatorCursor(rawCursor) : null;
    if (rawCursor && !cursor) return c.json({ error: "Invalid cursor" }, 400);
    const params: unknown[] = [];
    let where = "TRUE";
    if (q) {
      params.push(likeContains(q.toLowerCase()), q);
      where += ` AND (lower(o.name) LIKE $1::text OR lower(o.slug) LIKE $1::text OR o.id = $2::text
        OR EXISTS (SELECT 1 FROM member m JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = o.id AND lower(u.email) LIKE $1::text))`;
    }
    if (cursor) {
      params.push(cursor.at, cursor.id);
      where += ` AND (o.created_at, o.id) < ($${params.length - 1}::timestamp, $${params.length}::text)`;
    }
    const rows = await c.get("database").query<WorkspaceRow>(
      `SELECT ${WORKSPACE_COLUMNS} FROM organization o WHERE ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit + 1}`,
      params,
    );
    const more = rows.length > limit;
    const shown = more ? rows.slice(0, limit) : rows;
    const last = shown[shown.length - 1];
    return c.json({
      workspaces: await Promise.all(shown.map((r) => toWorkspace(c, r))),
      next: more && last ? encodeOperatorCursor(last.cursor_at, last.id) : null,
    });
  })
  .get("/workspaces/:id", async (c) => {
    const id = c.req.param("id");
    if (!ORG_ID.test(id)) return c.json({ error: "Not found" }, 404);
    const database = c.get("database");
    const [row] = await database.query<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM organization o WHERE o.id = $1::text`, [id]);
    if (!row) return c.json({ error: "Not found" }, 404);
    const [suspension] = await database.query<{ reason: string; note: string | null; suspended_by: string | null; suspended_at: Date | string }>(
      `SELECT reason, note, suspended_by, suspended_at FROM workspace_suspension WHERE organization_id = $1::text`, [id],
    );
    const e = c.get("entitlements");
    const [credits, emails] = await Promise.all([e.creditBalance(id).catch(() => null), e.emailBalance(id).catch(() => null)]);
    return c.json({
      ...(await toWorkspace(c, row)),
      suspension: suspension
        ? { reason: suspension.reason, note: suspension.note, suspendedBy: suspension.suspended_by, suspendedAt: new Date(suspension.suspended_at).toISOString() }
        : null,
      usage: { credits, emails },
    });
  })
  // The workspace audit already records operator suspensions as system actions with a safe reason.
  // Operators can read this narrow history without disclosing private notes or identity in customer logs.
  // This is not a unified platform audit; only existing retained workspace actions are included.
  .get("/workspaces/:id/suspension-history", async (c) => {
    const id = c.req.param("id");
    if (!ORG_ID.test(id)) return c.json({ error: "Not found" }, 404);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return c.json({ error: "limit must be between 1 and 50" }, 400);
    const db = c.get("database");
    const [org] = await db.query<{ id: string }>("SELECT id FROM organization WHERE id = $1::text", [id]);
    if (!org) return c.json({ error: "Not found" }, 404);
    const rows = await db.query<{ id: string; action: string; reason: string | null; created_at: Date | string }>(
      `SELECT id, action, changes->'values'->>'reason' AS reason, created_at
         FROM audit_event
        WHERE organization_id = $1::text AND target_type = 'workspace' AND target_id = $1::text
          AND actor_type = 'system' AND actor_label = 'Montral operator'
          AND action IN ('workspace.suspend', 'workspace.unsuspend')
        ORDER BY created_at DESC, id DESC LIMIT $2::int`,
      [id, limit],
    );
    return c.json({
      workspaceId: id,
      events: rows.map((row) => ({
        id: row.id, action: row.action, reason: row.reason,
        createdAt: new Date(row.created_at).toISOString(),
      })),
    });
  })
  .post("/workspaces/:id/suspend", async (c) => {
    const id = c.req.param("id");
    if (!ORG_ID.test(id)) return c.json({ error: "Not found" }, 404);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(c.get("repo"), `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = (await limitedJsonBody(c.req.raw, 4096)) as { reason?: unknown; note?: unknown } | null;
    if (!isSuspensionReason(body?.reason)) return c.json({ error: "reason must be one of abuse, payment, legal, operator" }, 400);
    const note = body.note === undefined || body.note === null ? null : body.note;
    if (note !== null && (typeof note !== "string" || note.length > SUSPENSION_NOTE_MAX)) return c.json({ error: `note must be text of at most ${SUSPENSION_NOTE_MAX} characters` }, 400);
    const trimmed = note?.trim() || null;
    const reason = body.reason;
    // the audit event and the suspension commit together (or not at all)
    const done = await atomically(c, async (query) => {
      const [org] = await query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text FOR UPDATE`, [id]);
      if (!org) return false;
      await recordOperatorAudit(query, id, "workspace.suspend", reason, operatorId);
      await query(
        `INSERT INTO workspace_suspension (organization_id, reason, note, suspended_by) VALUES ($1::text, $2::text, $3::text, $4::text)
         ON CONFLICT (organization_id) DO UPDATE SET reason = EXCLUDED.reason, note = EXCLUDED.note, suspended_by = EXCLUDED.suspended_by`,
        [id, reason, trimmed, operatorId],
      );
      return true;
    });
    if (!done) return c.json({ error: "Not found" }, 404);
    logAction(operatorId, "suspend", id, reason);
    return c.json({ id, suspended: true, reason });
  })
  .post("/workspaces/:id/unsuspend", async (c) => {
    const id = c.req.param("id");
    if (!ORG_ID.test(id)) return c.json({ error: "Not found" }, 404);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(c.get("repo"), `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const outcome = await atomically(c, async (query) => {
      const [org] = await query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text`, [id]);
      if (!org) return "missing" as const;
      const [current] = await query<{ reason: string }>(`SELECT reason FROM workspace_suspension WHERE organization_id = $1::text FOR UPDATE`, [id]);
      // unsuspending a workspace that is not suspended changes nothing and records nothing
      if (!current) return "unchanged" as const;
      await recordOperatorAudit(query, id, "workspace.unsuspend", current.reason, operatorId);
      await query(`DELETE FROM workspace_suspension WHERE organization_id = $1::text`, [id]);
      return "lifted" as const;
    });
    if (outcome === "missing") return c.json({ error: "Not found" }, 404);
    if (outcome === "lifted") logAction(operatorId, "unsuspend", id, null);
    return c.json({ id, suspended: false });
  })
  // Managed registration is a metadata-only inventory. The scheduler continues to use deployment configuration only.
  .get("/managed-probes", async (c) => {
    const repo = c.get("repo");
    if (!repo.listManagedProbeRegistrations) return c.json({ error: "Managed probe registration is not available on this backend" }, 501);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "limit must be between 1 and 100" }, 400);
    const afterRegion = c.req.query("after");
    if (afterRegion !== undefined && (!REGION_ID.test(afterRegion) || afterRegion === AUTO)) return c.json({ error: "after must be a valid region id" }, 400);
    try {
      const page = await repo.listManagedProbeRegistrations(limit, afterRegion);
      return c.json({ registrations: page.registrations.map(managedProbeRegistrationView), nextCursor: page.nextCursor });
    } catch {
      return c.json({ error: "Managed probe registrations could not be loaded" }, 503);
    }
  })
  .post("/managed-probes", async (c) => {
    const repo = c.get("repo");
    if (!repo.createManagedProbeRegistration) return c.json({ error: "Managed probe registration is not available on this backend" }, 501);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 4096);
    const parsed = parseManagedProbeRegistrationInput(body);
    if (!parsed.ok) return c.json({ error: "Invalid managed probe registration", code: parsed.code }, 400);
    const configured = parseProbeRegions(c.env.PROBE_REGIONS).regions;
    if (configured.some((region) => region.id === parsed.value.region || region.url === parsed.value.endpointUrl)) {
      return c.json({ error: "Managed probe conflicts with deployment configuration", code: "probe_registration_configuration_conflict" }, 409);
    }
    let result: Awaited<ReturnType<NonNullable<typeof repo.createManagedProbeRegistration>>>;
    try {
      result = await repo.createManagedProbeRegistration({ ...parsed.value, createdBy: operatorId });
    } catch {
      return c.json({ error: "Managed probe registration could not be recorded" }, 503);
    }
    if (!result.created) return c.json({ error: "Managed probe registration already exists", code: result.conflict === "region" ? "probe_registration_region_exists" : "probe_registration_endpoint_exists" }, 409);
    return c.json({ registration: managedProbeRegistrationView(result.registration) }, 201);
  })
  .post("/managed-probes/:id/credentials", async (c) => {
    const region = c.req.param("id");
    if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    if (Object.keys(body).length) return c.json({ error: "Credential preparation accepts an empty object only" }, 400);
    const provider = c.get("managedProbeKekProvider");
    if (!provider || !repo.managedProbeRegistrationForEnrollment || !repo.managedProbeEnrollmentCredentialVersion) {
      return c.json({ error: "Managed probe credential provisioning is unavailable" }, 503);
    }
    try {
      if (!(await repo.managedProbeRegistrationForEnrollment(region))) return c.json({ error: "Not found" }, 404);
      let credential = await repo.managedProbeEnrollmentCredentialVersion(region);
      if (!credential) {
        const result = await generateAndPrepareManagedProbeCredential(repo, region, operatorId, provider);
        if (result !== "prepared") return c.json({ error: "Managed probe credential could not be prepared" }, 409);
        credential = await repo.managedProbeEnrollmentCredentialVersion(region);
      }
      if (!credential) return c.json({ error: "Managed probe credential is unavailable" }, 503);
      return c.json({
        region, credentialVersionId: credential.versionId, credentialState: credential.state,
        executionEnabled: false, activationEnabled: false,
      }, credential.state === "prepared" ? 201 : 200);
    } catch {
      return c.json({ error: "Managed probe credential could not be prepared" }, 503);
    }
  })
  .post("/managed-probes/:id/credentials/:versionId/revoke", async (c) => {
    const region = c.req.param("id");
    const versionId = c.req.param("versionId");
    if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    if (!UUID.test(versionId)) return c.json({ error: "Invalid credential version" }, 400);
    const repo = c.get("repo");
    if (!repo.revokeManagedProbeCredential) return c.json({ error: "Managed probe credential revocation is not available on this backend" }, 501);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    if (Object.keys(body).length) return c.json({ error: "Credential revocation accepts an empty object only" }, 400);
    try {
      const outcome = await repo.revokeManagedProbeCredential(region, versionId, operatorId);
      if (outcome === "missing") return c.json({ error: "Not found" }, 404);
      invalidateManagedProbeCache(region);
      const signer = managedProbeGrantSigner(c);
      if (signer && repo.pendingManagedProbeRevocations && repo.ackManagedProbeRevocation) {
        try { await flushPendingManagedProbeRevocations({ repo, region, ...signer }); } catch { /* outbox retains pending delivery */ }
      }
      return c.json({ region, credentialVersionId: versionId, credentialState: "revoked", executionEnabled: false, activationEnabled: false });
    } catch {
      return c.json({ error: "Managed probe credential revocation could not be recorded" }, 503);
    }
  })
  .post("/managed-probes/:id/credentials/:versionId/activate", async (c) => {
    const region = c.req.param("id");
    const versionId = c.req.param("versionId");
    if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    if (!UUID.test(versionId)) return c.json({ error: "Invalid credential version" }, 400);
    const repo = c.get("repo");
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    const unknownKeys = Object.keys(body).filter((key) => key !== "overlapMs" && key !== "expiresAt");
    if (unknownKeys.length) return c.json({ error: "Unsupported activation parameter" }, 400);

    let overlapMs = 0;
    if (body.overlapMs !== undefined) {
      if (typeof body.overlapMs !== "number" || !Number.isSafeInteger(body.overlapMs) ||
          body.overlapMs < 0 || body.overlapMs > MAX_MANAGED_PROBE_OVERLAP_MS) {
        return c.json({ error: "overlapMs must be an integer between 0 and 900000" }, 400);
      }
      overlapMs = body.overlapMs;
    }
    let expiresAt: Date | undefined;
    if (body.expiresAt !== undefined) {
      if (typeof body.expiresAt !== "string" || !body.expiresAt.trim()) return c.json({ error: "expiresAt must be an ISO timestamp" }, 400);
      const ms = Date.parse(body.expiresAt);
      if (!Number.isFinite(ms) || ms <= Date.now()) return c.json({ error: "expiresAt must be a future timestamp" }, 400);
      expiresAt = new Date(ms);
    }

    const provider = c.get("managedProbeKekProvider");
    const signer = managedProbeGrantSigner(c);
    if (c.env.MANAGED_PROBE_ACTIVATION_ENABLED !== "true" || !provider || !signer ||
        !repo.managedProbeRegistrationForEnrollment || !repo.managedProbeCredentialState ||
        !repo.verifiedManagedProbeCredentialEnvelope || !repo.activateManagedProbeCredential) {
      return c.json({ error: "Managed probe credential activation is unavailable" }, 503);
    }

    try {
      const configured = parseProbeRegions(c.env.PROBE_REGIONS).regions;
      const registration = await repo.managedProbeRegistrationForEnrollment(region);
      if (!registration) return c.json({ error: "Not found" }, 404);
      if (configured.some((entry) => entry.id === region || entry.url === registration.endpointUrl)) {
        return c.json({ error: "Managed probe conflicts with deployment configuration" }, 409);
      }
      const result = await deliverManagedProbeActivation({
        repo, region, versionId, operatorId, ...signer, kekProvider: provider, overlapMs, expiresAt,
      });
      if (result.outcome === "invalid_overlap" || result.outcome === "invalid_expiry") {
        return c.json({ error: "Invalid activation parameters" }, 400);
      }
      if (result.outcome === "unavailable") {
        return c.json({ error: "Managed probe credential is not ready for activation" }, 409);
      }
      if (result.outcome === "retryable") {
        return c.json({
          region, credentialVersionId: versionId, activationState: "retryable",
          executionEnabled: false, activationEnabled: false,
        }, 202);
      }
      invalidateManagedProbeCache(region);
      return c.json({
        region,
        credentialVersionId: versionId,
        credentialState: "active",
        previousVersionId: result.outcome === "activated" ? result.previousVersionId : null,
        previousState: result.outcome === "activated" ? result.previousState : null,
        executionEnabled: true,
        activationEnabled: true,
      });
    } catch {
      return c.json({ error: "Managed probe credential activation failed" }, 503);
    }
  })
  .post("/managed-probes/:id/revocations/sync", async (c) => {
    const region = c.req.param("id");
    if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    if (Object.keys(body).length) return c.json({ error: "Revocation sync accepts an empty object only" }, 400);
    const signer = managedProbeGrantSigner(c);
    if (!signer || !repo.pendingManagedProbeRevocations || !repo.ackManagedProbeRevocation) {
      return c.json({ error: "Managed probe revocation sync is unavailable" }, 503);
    }
    try {
      const events = await repo.managedProbeRegistrationEvents?.(region, 1);
      if (events && !events.length) return c.json({ error: "Not found" }, 404);
      const summary = await flushPendingManagedProbeRevocations({ repo, region, ...signer });
      return c.json({ region, synced: summary.synced, remaining: summary.remaining });
    } catch {
      return c.json({ error: "Managed probe revocation sync failed" }, 503);
    }
  })
  .post("/managed-probes/:id/enroll", async (c) => {
    const region = c.req.param("id");
    if (!region || !REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    if (Object.keys(body).length) return c.json({ error: "Enrollment accepts an empty object only" }, 400);
    const provider = c.get("managedProbeKekProvider");
    const signer = managedProbeGrantSigner(c);
    if (!provider || !signer || !repo.managedProbeEnrollmentCredentialVersion ||
        !repo.managedProbeRegistrationForEnrollment) {
      return c.json({ error: "Managed probe enrollment is unavailable" }, 503);
    }
    try {
      const configured = parseProbeRegions(c.env.PROBE_REGIONS).regions;
      const registration = await repo.managedProbeRegistrationForEnrollment(region);
      if (!registration) return c.json({ error: "Not found" }, 404);
      if (configured.some((entry) => entry.id === region || entry.url === registration.endpointUrl)) {
        return c.json({ error: "Managed probe conflicts with deployment configuration" }, 409);
      }
      const credential = await repo.managedProbeEnrollmentCredentialVersion(region);
      if (!credential) return c.json({ error: "Prepare a managed credential before enrollment" }, 409);
      if (credential.state === "verified") {
        return c.json({
          region, credentialVersionId: credential.versionId, enrollmentState: "proof_verified",
          executionEnabled: false, activationEnabled: false,
        });
      }
      const outcome = await deliverManagedProbeEnrollment({
        repo, region, versionId: credential.versionId, operatorId, ...signer, kekProvider: provider,
      });
      return c.json({
        region, credentialVersionId: credential.versionId, enrollmentState: outcome,
        executionEnabled: false, activationEnabled: false,
      }, outcome === "proof_verified" ? 200 : 202);
    } catch {
      return c.json({ error: "Managed probe enrollment could not be confirmed" }, 503);
    }
  })
  .post("/managed-probes/:id/suspend", (c) => changeManagedProbeRegistrationState(c, "suspended"))
  .post("/managed-probes/:id/restore", (c) => changeManagedProbeRegistrationState(c, "registered"))
  .post("/managed-probes/:id/revoke", (c) => changeManagedProbeRegistrationState(c, "revoked"))
  .get("/managed-probes/:id/audit", async (c) => {
    const region = c.req.param("id");
    if (!REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    if (!repo.managedProbeRegistrationEvents) return c.json({ error: "Managed probe audit is not available on this backend" }, 501);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "limit must be between 1 and 100" }, 400);
    try {
      const events = await repo.managedProbeRegistrationEvents(region, limit);
      if (!events.length) return c.json({ error: "Not found" }, 404);
      return c.json({ region, events: events.map((event) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() })) });
    } catch {
      return c.json({ error: "Managed probe audit could not be loaded" }, 503);
    }
  })
  .get("/managed-probes/:id/credential-audit", async (c) => {
    const region = c.req.param("id");
    if (!REGION_ID.test(region) || region === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    if (!repo.managedProbeCredentialEvents || !repo.managedProbeEnrollmentGrantEvents) {
      return c.json({ error: "Managed probe credential audit is not available on this backend" }, 501);
    }
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "limit must be between 1 and 100" }, 400);
    try {
      const [credentials, enrollment] = await Promise.all([
        repo.managedProbeCredentialEvents(region, limit),
        repo.managedProbeEnrollmentGrantEvents(region, limit),
      ]);
      const events = [
        ...credentials.map((event) => ({
          id: `credential-${event.id}`, versionId: event.versionId, action: `credential.${event.action}`,
          actorId: event.operatorId, createdAt: event.createdAt,
        })),
        ...enrollment.map((event) => ({
          id: `enrollment-${event.id}`, versionId: event.versionId, action: `enrollment.${event.action}`,
          actorId: event.actorId, createdAt: event.createdAt,
        })),
      ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
        .slice(0, limit)
        .map((event) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() }));
      return c.json({ region, events });
    } catch {
      return c.json({ error: "Managed probe credential audit could not be loaded" }, 503);
    }
  })
  // Probe regions: the configured ones (PROBE_REGIONS) and any with stored state that is no longer configured.
  .get("/probes", async (c) => {
    const repo = c.get("repo");
    if (!repo.probeRegionStates) return c.json({ error: "Probe region state is not available on this backend" }, 501);
    const [states, counts, allRegions] = await Promise.all([
      repo.probeRegionStates(),
      repo.monitorsPerRegion?.() ?? Promise.resolve({} as Record<string, number>),
      allAvailableRegions(repo),
    ]);
    const byId = new Map(states.map((st) => [st.region, st] as const));
    const configured = allRegions.filter((r) => r.id !== AUTO);
    const stale = states.filter((st) => !configured.some((r) => r.id === st.region)).map((st) => st.region);
    const nowMs = Date.now();
    return c.json({
      auto: { monitors: counts[AUTO] ?? 0 },
      regions: [
        ...configured.map((r) => ({
          ...probeRegionView(r.id, r.name, byId.get(r.id), counts[r.id] ?? 0),
          credentialMode: r.managed ? ("managed" as const) : probeCredentialMode(r.id),
          ...(r.managed ? {
            managedCredentialExpiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
            expiringWithin14Days: Boolean(r.expiresAt && new Date(r.expiresAt).getTime() - nowMs <= 14 * 86_400_000),
          } : {}),
        })),
        ...stale.map((id) => ({ ...probeRegionView(id, null, byId.get(id), counts[id] ?? 0), credentialMode: "unconfigured" as const })),
      ],
    });
  })
  .post("/probes/:id/deactivate", (c) => changeProbeEnabled(c, false))
  .post("/probes/:id/activate", (c) => changeProbeEnabled(c, true))
  // Validate an already configured endpoint's reported region and proof of its existing signing credential.
  .post("/probes/:id/validate", async (c) => {
    const id = c.req.param("id");
    if (!REGION_ID.test(id) || id === AUTO || !isRegionConfigured(id)) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    if (!repo.recordProbeRegionValidation) return c.json({ error: "Probe validation audit is not available on this backend" }, 501);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    if (Object.keys(body).length) return c.json({ error: "Validation accepts an empty object only" }, 400);
    const result = await validateProbeRegion(id, c.env.BETTER_AUTH_SECRET);
    try {
      await repo.recordProbeRegionValidation(id, result.status, operatorId, result.configurationFingerprint);
    } catch {
      // Do not report a validation outcome as complete if its operator audit could not be persisted.
      return c.json({ error: "Probe validation result could not be recorded" }, 503);
    }
    if (result.status === "identity_mismatch") {
      return c.json({ id, validated: false, code: "probe_identity_mismatch", error: "Probe reports a different region identity" }, 409);
    }
    if (result.status === "credential_mismatch") {
      return c.json({ id, validated: false, code: "probe_credential_mismatch", error: "Probe did not prove the configured signing credential" }, 409);
    }
    if (result.status === "unavailable") {
      return c.json({ id, validated: false, code: "probe_validation_unavailable", error: "Probe identity could not be validated" }, 502);
    }
    return c.json({ id, validated: true, identity: "reported_match", credentialProof: "matched", sourceAttestation: false, capabilities: result.capabilities });
  })
  // An MFA-verified platform operator can inspect an append-only history of drain / undrain actions.
  // Customer roles and API keys are rejected by the requireOperator gate above.
  .get("/probes/:id/audit", async (c) => {
    const id = c.req.param("id");
    if (!REGION_ID.test(id) || id === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    if (!repo.probeRegionDrainEvents || !repo.probeRegionValidationEvents || !repo.probeRegionLifecycleEvents) return c.json({ error: "Probe region audit is not available on this backend" }, 501);
    const limit = Number(c.req.query("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: "limit must be between 1 and 100" }, 400);
    const [events, validationEvents, lifecycleEvents] = await Promise.all([
      repo.probeRegionDrainEvents(id, limit), repo.probeRegionValidationEvents(id, limit), repo.probeRegionLifecycleEvents(id, limit),
    ]);
    return c.json({
      region: id,
      events: events.map((event) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() })),
      validationEvents: validationEvents.map((event) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() })),
      lifecycleEvents: lifecycleEvents.map((event) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() })),
    });
  })
  // A drained region is not asked by the scheduler (within DRAIN_TTL_MS on every server); monitors that list it
  // confirm from their other regions or this location. Only a configured region can be drained; any can be undrained.
  .post("/probes/:id/drain", async (c) => {
    const id = c.req.param("id");
    const repo = c.get("repo");
    if (!id || !REGION_ID.test(id) || id === AUTO || !(await isRegionAvailable(id, repo))) return c.json({ error: "Not found" }, 404);
    if (!repo.setProbeRegionDrain) return c.json({ error: "Probe region state is not available on this backend" }, 501);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    // a malformed or non-object body is refused, never read as "no note"
    const body = await strictJsonObjectBody(c.req.raw, 2048);
    const note = body.note === undefined || body.note === null ? null : body.note;
    if (note !== null && (typeof note !== "string" || note.length > PROBE_DRAIN_NOTE_MAX)) return c.json({ error: `note must be text of at most ${PROBE_DRAIN_NOTE_MAX} characters` }, 400);
    await repo.setProbeRegionDrain(id, { drained: true, by: operatorId, note: note?.trim() || null });
    resetProbeRegionCache();
    logProbeAction(operatorId, "drain", id);
    return c.json({ id, drained: true });
  })
  .post("/probes/:id/undrain", async (c) => {
    const id = c.req.param("id");
    if (!REGION_ID.test(id) || id === AUTO) return c.json({ error: "Not found" }, 404);
    const repo = c.get("repo");
    if (!repo.setProbeRegionDrain) return c.json({ error: "Probe region state is not available on this backend" }, 501);
    const operatorId = c.get("operatorId")!;
    if (!(await allow(repo, `operator:write:${operatorId}`, 30, 600))) return c.json({ error: "Too many requests, try again later" }, 429);
    // undrain takes no fields, but a malformed or oversized body is still refused rather than ignored
    await strictJsonObjectBody(c.req.raw, 2048);
    await repo.setProbeRegionDrain(id, { drained: false, by: operatorId, note: null });
    resetProbeRegionCache();
    logProbeAction(operatorId, "undrain", id);
    return c.json({ id, drained: false });
  });
