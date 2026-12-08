import { WorkspaceSuspendedError } from "@montral/repo";
import { Hono } from "hono";
import { z } from "zod";
import { audit, auditChanges } from "../audit";
import { zValidator } from "../bounded-validator";
import type { AppEnv } from "../env";
import { isManager, requireManager, uuidParams } from "../middleware";
import { isWorkers, targetProblem } from "../netguard";
import {
  MAX_CA_PEM_BYTES,
  MAX_CERT_PEM_BYTES,
  MAX_KEY_PEM_BYTES,
  clearOAuth2TokenCache,
  decryptProbeCredentialSecret,
  encryptProbeCredentialSecret,
  validateMtlsBundle,
  type MtlsClientCertSecret,
  type OAuth2ClientCredentialSecret,
} from "../probe-credentials";
import { MASK } from "../secrets";
import { runUnsuspendedTransaction, suspendedResponse } from "../suspension";

const oauthCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.literal("oauth2_client_credentials"),
  projectId: z.string().uuid().nullable().optional(),
  tokenUrl: z.string().trim().url().max(2048),
  clientId: z.string().trim().min(1).max(255),
  clientSecret: z.string().min(1).max(4096),
  scope: z.string().trim().max(500).nullable().optional(),
  audience: z.string().trim().max(500).nullable().optional(),
  tokenAuth: z.enum(["basic", "post"]).default("basic"),
});

const mtlsCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.literal("mtls_client_cert"),
  projectId: z.string().uuid().nullable().optional(),
  clientCertPem: z.string().min(1).max(MAX_CERT_PEM_BYTES),
  clientKeyPem: z.string().min(1).max(MAX_KEY_PEM_BYTES),
  caCertPem: z.string().max(MAX_CA_PEM_BYTES).nullable().optional(),
});

const createSchema = z.discriminatedUnion("kind", [oauthCreateSchema, mtlsCreateSchema]);

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  tokenUrl: z.string().trim().url().max(2048).optional(),
  clientId: z.string().trim().min(1).max(255).optional(),
  clientSecret: z.string().min(1).max(4096).optional(),
  scope: z.string().trim().max(500).nullable().optional(),
  audience: z.string().trim().max(500).nullable().optional(),
  tokenAuth: z.enum(["basic", "post"]).optional(),
  clientCertPem: z.string().min(1).max(MAX_CERT_PEM_BYTES).optional(),
  clientKeyPem: z.string().min(1).max(MAX_KEY_PEM_BYTES).optional(),
  caCertPem: z.string().max(MAX_CA_PEM_BYTES).nullable().optional(),
});

function presentCredential(c: { kind: string; configPublic: Record<string, unknown>; [k: string]: unknown }) {
  if (c.kind === "oauth2_client_credentials") {
    return { ...c, configPublic: { ...c.configPublic, clientSecret: MASK } };
  }
  return {
    ...c,
    configPublic: {
      ...c.configPublic,
      clientCertPem: MASK,
      clientKeyPem: MASK,
      ...(c.configPublic.hasCa ? { caCertPem: MASK } : {}),
    },
  };
}

export const probeCredentials = new Hono<AppEnv>()
  .get("/", async (c) => {
    const repo = c.get("repo");
    if (!repo.listProbeCredentials) return c.json([]);
    const list = await repo.listProbeCredentials(c.get("orgId"), c.get("allProjects") ? c.get("projectScope") : [c.get("projectId")]);
    const manager = await isManager(c);
    return c.json(list.map((row) => (manager ? presentCredential(row as unknown as { kind: string; configPublic: Record<string, unknown> }) : presentCredential({ ...row, configPublic: row.kind === "mtls_client_cert" ? { certSubject: row.configPublic.certSubject ?? null, certExpiresAt: row.configPublic.certExpiresAt ?? null, hasCa: !!row.configPublic.hasCa } : { tokenUrl: row.configPublic.tokenUrl, tokenAuth: row.configPublic.tokenAuth } }))));
  })
  .post("/", requireManager, zValidator("json", createSchema), async (c) => {
    const repo = c.get("repo");
    if (!repo.createProbeCredential) return c.json({ error: "Probe credentials require PostgreSQL storage" }, 501);
    const v = c.req.valid("json");
    if (v.projectId) {
      const proj = await repo.listProjects(c.get("orgId"), c.get("projectScope"));
      if (!proj.some((p) => p.id === v.projectId)) return c.json({ error: "Project not found in workspace" }, 404);
    }
    const projectScope = c.get("projectScope");
    const targetProjectId = v.projectId !== undefined ? v.projectId : (c.get("allProjects") && !projectScope ? null : c.get("projectId"));
    if (projectScope && targetProjectId === null) {
      return c.json({ error: "Scoped credentials cannot create workspace-wide probe credentials", code: "project_scope_required" }, 403);
    }
    const id = crypto.randomUUID();
    const secretVersion = 1;
    let configPublic: Record<string, unknown>;
    let secretPayload: OAuth2ClientCredentialSecret | MtlsClientCertSecret;
    if (v.kind === "oauth2_client_credentials") {
      if (!/^https?:\/\//i.test(v.tokenUrl)) return c.json({ error: "tokenUrl must use http:// or https://" }, 400);
      const tokenProblem = await targetProblem("http", v.tokenUrl);
      if (tokenProblem) return c.json({ error: `tokenUrl: ${tokenProblem}`, code: "target_not_allowed" }, 400);
      configPublic = {
        tokenUrl: v.tokenUrl,
        clientId: v.clientId,
        scope: v.scope ?? null,
        audience: v.audience ?? null,
        tokenAuth: v.tokenAuth,
      };
      secretPayload = { clientSecret: v.clientSecret };
    } else {
      if (isWorkers()) return c.json({ error: "mTLS client certificates require the Node runtime" }, 400);
      try {
        configPublic = validateMtlsBundle(v.clientCertPem, v.clientKeyPem, v.caCertPem ?? null);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
      secretPayload = {
        clientCertPem: v.clientCertPem,
        clientKeyPem: v.clientKeyPem,
        caCertPem: v.caCertPem ?? null,
      };
    }
    const secretEnc = await encryptProbeCredentialSecret(
      c.env.BETTER_AUTH_SECRET,
      c.get("orgId"),
      id,
      v.kind,
      secretVersion,
      secretPayload,
    );
    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) =>
      tx.repo.createProbeCredential!({
        id,
        organizationId: c.get("orgId"),
        projectId: targetProjectId,
        name: v.name,
        kind: v.kind,
        configPublic,
        secretEnc,
        secretVersion,
        createdBy: c.get("userId"),
      }),
    );
    if (!txRes.ok) return txRes.response;
    await audit(c, "probe_credential.created", { type: "probe_credential", id, projectId: txRes.value.projectId }, auditChanges({ kind: v.kind }));
    return c.json(presentCredential(txRes.value as unknown as { kind: string; configPublic: Record<string, unknown> }), 201);
  })
  .patch("/:id", requireManager, uuidParams, zValidator("json", patchSchema), async (c) => {
    const repo = c.get("repo");
    if (!repo.getProbeCredential || !repo.updateProbeCredential) return c.json({ error: "Probe credentials require PostgreSQL storage" }, 501);
    const current = await repo.getProbeCredential(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!current) return c.json({ error: "Not found" }, 404);
    if (c.get("projectScope") && current.projectId === null) {
      return c.json({ error: "Scoped tokens cannot modify workspace-wide probe credentials", code: "project_scope_required" }, 403);
    }
    const v = c.req.valid("json");
    if (Object.keys(v).length === 0) return c.json({ error: "No changes" }, 400);

    const existingSecret = await decryptProbeCredentialSecret(c.env.BETTER_AUTH_SECRET, current);
    if (!existingSecret) return c.json({ error: "Stored probe credential could not be decrypted" }, 500);

    let nextConfig = { ...current.configPublic };
    let nextSecretPayload = existingSecret;
    let secretChanged = false;

    if (current.kind === "oauth2_client_credentials") {
      if (v.tokenUrl !== undefined) {
        if (!/^https?:\/\//i.test(v.tokenUrl)) return c.json({ error: "tokenUrl must use http:// or https://" }, 400);
        const tokenProblem = await targetProblem("http", v.tokenUrl);
        if (tokenProblem) return c.json({ error: `tokenUrl: ${tokenProblem}`, code: "target_not_allowed" }, 400);
        nextConfig.tokenUrl = v.tokenUrl;
      }
      if (v.clientId !== undefined) nextConfig.clientId = v.clientId;
      if (v.scope !== undefined) nextConfig.scope = v.scope;
      if (v.audience !== undefined) nextConfig.audience = v.audience;
      if (v.tokenAuth !== undefined) nextConfig.tokenAuth = v.tokenAuth;
      if (v.clientSecret !== undefined && v.clientSecret !== MASK) {
        nextSecretPayload = { clientSecret: v.clientSecret };
        secretChanged = true;
      }
    } else {
      if (isWorkers()) return c.json({ error: "mTLS client certificates require the Node runtime" }, 400);
      const curMtls = existingSecret as MtlsClientCertSecret;
      const certPem = v.clientCertPem !== undefined && v.clientCertPem !== MASK ? v.clientCertPem : curMtls.clientCertPem;
      const keyPem = v.clientKeyPem !== undefined && v.clientKeyPem !== MASK ? v.clientKeyPem : curMtls.clientKeyPem;
      const caPem = v.caCertPem === null ? null : v.caCertPem !== undefined && v.caCertPem !== MASK ? v.caCertPem : (curMtls.caCertPem ?? null);
      if (certPem !== curMtls.clientCertPem || keyPem !== curMtls.clientKeyPem || caPem !== (curMtls.caCertPem ?? null)) {
        try {
          nextConfig = validateMtlsBundle(certPem, keyPem, caPem);
        } catch (err) {
          return c.json({ error: (err as Error).message }, 400);
        }
        nextSecretPayload = { clientCertPem: certPem, clientKeyPem: keyPem, caCertPem: caPem };
        secretChanged = true;
      }
    }

    const nextVersion = current.secretVersion + (secretChanged || JSON.stringify(nextConfig) !== JSON.stringify(current.configPublic) ? 1 : 0);
    const nextEnc = nextVersion !== current.secretVersion
      ? await encryptProbeCredentialSecret(c.env.BETTER_AUTH_SECRET, current.organizationId, current.id, current.kind, nextVersion, nextSecretPayload)
      : current.secretEnc;

    const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) =>
      tx.repo.updateProbeCredential!(c.get("orgId"), current.id, c.get("projectScope"), {
        ...(v.name !== undefined ? { name: v.name } : {}),
        configPublic: nextConfig,
        secretEnc: nextEnc,
        secretVersion: nextVersion,
      }),
    );
    if (!txRes.ok) return txRes.response;
    if (!txRes.value) return c.json({ error: "Not found" }, 404);
    clearOAuth2TokenCache(current.id);
    await audit(c, "probe_credential.updated", { type: "probe_credential", id: current.id, projectId: txRes.value.projectId }, auditChanges({ secretVersion: nextVersion }));
    return c.json(presentCredential(txRes.value as unknown as { kind: string; configPublic: Record<string, unknown> }));
  })
  .delete("/:id", requireManager, uuidParams, async (c) => {
    const repo = c.get("repo");
    if (!repo.deleteProbeCredential) return c.json({ error: "Probe credentials require PostgreSQL storage" }, 501);
    const id = c.req.param("id");
    if (repo.getProbeCredential && c.get("projectScope")) {
      const current = await repo.getProbeCredential(c.get("orgId"), id, c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (current.projectId === null) {
        return c.json({ error: "Scoped tokens cannot delete workspace-wide probe credentials", code: "project_scope_required" }, 403);
      }
    }
    try {
      const txRes = await runUnsuspendedTransaction(c, c.get("orgId"), (tx) =>
        tx.repo.deleteProbeCredential!(c.get("orgId"), id, c.get("projectScope")),
      );
      if (!txRes.ok) return txRes.response;
      if (txRes.value.inUse) {
        return c.json({ error: "This credential is attached to one or more monitors", code: "credential_in_use" }, 409);
      }
      if (!txRes.value.deleted) return c.json({ error: "Not found" }, 404);
      clearOAuth2TokenCache(id);
      await audit(c, "probe_credential.deleted", { type: "probe_credential", id, projectId: null }, { fields: [] });
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof WorkspaceSuspendedError) return suspendedResponse(c);
      throw e;
    }
  });
