/** Session-only operator API. Never cache operator identities or workspace details. */
export type OperatorWorkspace = {
  id: string; name: string; slug: string; createdAt: string;
  memberCount: number; ownerEmail: string | null; monitorCount: number;
  suspended: boolean; plan: string | null;
};
export type OperatorWorkspaceDetail = OperatorWorkspace & {
  suspension: null | { reason: string; note: string | null; suspendedBy: string | null; suspendedAt: string };
  usage: { credits: unknown; emails: unknown };
};
export type OperatorRegion = {
  id: string; name: string; status: "up" | "unreachable" | "drained" | "deactivated" | "unknown";
  configured: boolean; enabled: boolean; drained: boolean; monitors: number;
  lastAnswerAt: string | null; lastUnreachableAt: string | null;
  lastUnreachableReason: string | null; drainedAt: string | null;
};
export type OperatorSuspensionEvent = {
  id: string; action: "workspace.suspend" | "workspace.unsuspend";
  reason: string | null; createdAt: string;
};
export type OperatorProbeAuditEvent = {
  id: number; region: string; action: "drain" | "undrain";
  operatorId: string; note: string | null; createdAt: string;
};
export type OperatorProbeLifecycleEvent = {
  id: number; region: string; action: "activate" | "deactivate"; operatorId: string; createdAt: string;
};
export type OperatorProbeValidation = {
  id: string; validated: true; identity: "reported_match"; credentialProof: "matched"; sourceAttestation: false; capabilities: string[];
};
export type ManagedProbeRegistration = {
  region: string; displayName: string; endpointUrl: string;
  state: "registered" | "suspended" | "revoked"; createdBy: string; updatedBy: string;
  createdAt: string; updatedAt: string; executionEnabled: false;
};
export type ManagedProbeRegistrationEvent = {
  id: number; region: string; action: "register" | "suspend" | "restore" | "revoke";
  operatorId: string; createdAt: string;
};
export type ManagedProbeCredentialAuditEvent = {
  id: string; versionId: string;
  action:
    | "credential.prepare"
    | "credential.verify"
    | "credential.activate"
    | "credential.retire"
    | "credential.revoke"
    | "credential.revoke_ack"
    | "credential.expire"
    | "enrollment.issue"
    | "enrollment.consume"
    | "enrollment.expire"
    | "enrollment.revoke";
  actorId: string; createdAt: string;
};
export type ManagedProbeCredentialPreparation = {
  region: string; credentialVersionId: string; credentialState: "prepared" | "verified";
  executionEnabled: false; activationEnabled: false;
};
export type ManagedProbeCredentialRevocation = {
  region: string; credentialVersionId: string; credentialState: "revoked";
  executionEnabled: false; activationEnabled: false;
};
export type ManagedProbeEnrollmentResult = {
  region: string; credentialVersionId: string; enrollmentState: "proof_verified" | "retryable";
  executionEnabled: false; activationEnabled: false;
};
export type ManagedProbeCredentialActivation =
  | {
      region: string; credentialVersionId: string; credentialState: "active";
      previousVersionId: string | null; previousState: "retiring" | "revoked" | null;
      executionEnabled: true; activationEnabled: true;
    }
  | {
      region: string; credentialVersionId: string; activationState: "retryable";
      executionEnabled: false; activationEnabled: false;
    };
export type ManagedProbeRevocationSyncResult = {
  region: string; synced: number; remaining: number;
};
export type OperatorPlatformAuditEvent = {
  source: "workspace" | "probe"; id: string;
  action: "workspace.suspend" | "workspace.unsuspend" | "probe.drain" | "probe.undrain"
    | "probe.activate" | "probe.deactivate" | "probe.validation.validated"
    | "probe.validation.identity_mismatch" | "probe.validation.credential_mismatch" | "probe.validation.unavailable";
  target: string; operatorId: string | null; reason: string | null; createdAt: string;
};
export type SuspensionReason = "abuse" | "payment" | "legal" | "operator";

export class OperatorRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 403 ? "Operator access denied" : "Operator request failed");
  }
}

const MANAGE_PROBE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function managedProbeResponse(value: unknown, region: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || (value as Record<string, unknown>).region !== region) {
    throw new Error("Managed probe response is invalid");
  }
  const versionId = (value as Record<string, unknown>).credentialVersionId;
  if (typeof versionId !== "string" || !MANAGE_PROBE_UUID_RE.test(versionId) ||
      (value as Record<string, unknown>).executionEnabled !== false || (value as Record<string, unknown>).activationEnabled !== false) {
    throw new Error("Managed probe response is invalid");
  }
  return value as Record<string, unknown>;
}

function hasExactManagedProbeResponseKeys(value: Record<string, unknown>, stateKey: "credentialState" | "enrollmentState"): boolean {
  return isExactKeys(value, ["region", "credentialVersionId", stateKey, "executionEnabled", "activationEnabled"]);
}

function parseManagedProbeActivation(value: unknown, region: string, versionId: string): ManagedProbeCredentialActivation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Managed probe response is invalid");
  const record = value as Record<string, unknown>;
  if (record.region !== region || record.credentialVersionId !== versionId) throw new Error("Managed probe response is invalid");
  if (isExactKeys(record, ["region", "credentialVersionId", "activationState", "executionEnabled", "activationEnabled"])) {
    if (record.activationState !== "retryable" || record.executionEnabled !== false || record.activationEnabled !== false) {
      throw new Error("Managed probe response is invalid");
    }
    return record as ManagedProbeCredentialActivation;
  }
  if (isExactKeys(record, ["region", "credentialVersionId", "credentialState", "previousVersionId", "previousState", "executionEnabled", "activationEnabled"])) {
    const prevVersionValid = record.previousVersionId === null || (typeof record.previousVersionId === "string" && MANAGE_PROBE_UUID_RE.test(record.previousVersionId));
    const prevStateValid = record.previousState === null || record.previousState === "retiring" || record.previousState === "revoked";
    if (record.credentialState !== "active" || !prevVersionValid || !prevStateValid ||
        record.executionEnabled !== true || record.activationEnabled !== true) {
      throw new Error("Managed probe response is invalid");
    }
    return record as ManagedProbeCredentialActivation;
  }
  throw new Error("Managed probe response is invalid");
}

function parseManagedProbeRevocationSync(value: unknown, region: string): ManagedProbeRevocationSyncResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Managed probe response is invalid");
  const record = value as Record<string, unknown>;
  if (!isExactKeys(record, ["region", "synced", "remaining"]) || record.region !== region ||
      !Number.isSafeInteger(record.synced) || (record.synced as number) < 0 ||
      !Number.isSafeInteger(record.remaining) || (record.remaining as number) < 0) {
    throw new Error("Managed probe response is invalid");
  }
  return record as ManagedProbeRevocationSyncResult;
}

/** No shared app cache, browser cache, bearer token, local storage or raw server error text. */
export function makeOperatorApi(fetcher: typeof fetch = fetch) {
  async function call<T>(path: string, body?: object): Promise<T> {
    const result = await fetcher(`/api/operator${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!result.ok) throw new OperatorRequestError(result.status);
    return result.json() as Promise<T>;
  }
  return {
    listWorkspaces: (q = "", cursor?: string) => {
      const query = new URLSearchParams({ limit: "25" });
      if (q.trim()) query.set("q", q.trim());
      if (cursor) query.set("cursor", cursor);
      return call<{ workspaces: OperatorWorkspace[]; next: string | null }>(`/workspaces?${query}`);
    },
    platformAudit: (q = "", source: "all" | "workspace" | "probe" = "all", cursor?: string) => {
      const params = new URLSearchParams({ source, limit: "25" });
      if (q.trim()) params.set("q", q.trim());
      if (cursor) params.set("cursor", cursor);
      return call<{ events: OperatorPlatformAuditEvent[]; next: string | null }>(`/audit?${params}`);
    },
    workspace: (id: string) => call<OperatorWorkspaceDetail>(`/workspaces/${encodeURIComponent(id)}`),
    suspensionHistory: (id: string) => call<{ workspaceId: string; events: OperatorSuspensionEvent[] }>(`/workspaces/${encodeURIComponent(id)}/suspension-history?limit=20`),
    suspend: (id: string, reason: SuspensionReason, note: string) =>
      call<{ id: string; suspended: true }>(`/workspaces/${encodeURIComponent(id)}/suspend`, { reason, note }),
    unsuspend: (id: string) => call<{ id: string; suspended: false }>(`/workspaces/${encodeURIComponent(id)}/unsuspend`, {}),
    probes: () => call<{ auto: { monitors: number }; regions: OperatorRegion[] }>("/probes"),
    managedProbes: (limit = 50, after?: string) => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (after) query.set("after", after);
      return call<{ registrations: ManagedProbeRegistration[]; nextCursor: string | null }>(`/managed-probes?${query}`);
    },
    registerManagedProbe: (input: { region: string; displayName: string; endpointUrl: string }) =>
      call<{ registration: ManagedProbeRegistration }>("/managed-probes", input),
    transitionManagedProbe: (id: string, action: "suspend" | "restore" | "revoke") =>
      call<{ registration: ManagedProbeRegistration }>(`/managed-probes/${encodeURIComponent(id)}/${action}`, {}),
    prepareManagedProbeCredential: async (id: string): Promise<ManagedProbeCredentialPreparation> => {
      const result = managedProbeResponse(await call<unknown>(`/managed-probes/${encodeURIComponent(id)}/credentials`, {}), id);
      if (!hasExactManagedProbeResponseKeys(result, "credentialState") ||
          (result.credentialState !== "prepared" && result.credentialState !== "verified")) throw new Error("Managed probe response is invalid");
      return result as ManagedProbeCredentialPreparation;
    },
    revokeManagedProbeCredential: async (id: string, versionId: string): Promise<ManagedProbeCredentialRevocation> => {
      const result = managedProbeResponse(await call<unknown>(`/managed-probes/${encodeURIComponent(id)}/credentials/${encodeURIComponent(versionId)}/revoke`, {}), id);
      if (!hasExactManagedProbeResponseKeys(result, "credentialState") || result.credentialVersionId !== versionId || result.credentialState !== "revoked") {
        throw new Error("Managed probe response is invalid");
      }
      return result as ManagedProbeCredentialRevocation;
    },
    enrollManagedProbe: async (id: string): Promise<ManagedProbeEnrollmentResult> => {
      const result = managedProbeResponse(await call<unknown>(`/managed-probes/${encodeURIComponent(id)}/enroll`, {}), id);
      if (!hasExactManagedProbeResponseKeys(result, "enrollmentState") ||
          (result.enrollmentState !== "proof_verified" && result.enrollmentState !== "retryable")) throw new Error("Managed probe response is invalid");
      return result as ManagedProbeEnrollmentResult;
    },
    activateManagedProbeCredential: async (
      id: string,
      versionId: string,
      input?: { overlapMs?: number; expiresAt?: string },
    ): Promise<ManagedProbeCredentialActivation> => {
      const body: Record<string, unknown> = {};
      if (input?.overlapMs !== undefined) body.overlapMs = input.overlapMs;
      if (input?.expiresAt) body.expiresAt = input.expiresAt;
      const result = await call<unknown>(`/managed-probes/${encodeURIComponent(id)}/credentials/${encodeURIComponent(versionId)}/activate`, body);
      return parseManagedProbeActivation(result, id, versionId);
    },
    syncManagedProbeRevocations: async (id: string): Promise<ManagedProbeRevocationSyncResult> => {
      const result = await call<unknown>(`/managed-probes/${encodeURIComponent(id)}/revocations/sync`, {});
      return parseManagedProbeRevocationSync(result, id);
    },
    managedProbeAudit: (id: string) => call<{ region: string; events: ManagedProbeRegistrationEvent[] }>(`/managed-probes/${encodeURIComponent(id)}/audit?limit=50`),
    managedProbeCredentialAudit: (id: string) => call<{ region: string; events: ManagedProbeCredentialAuditEvent[] }>(`/managed-probes/${encodeURIComponent(id)}/credential-audit?limit=50`),
    probeAudit: (id: string) => call<{ region: string; events: OperatorProbeAuditEvent[]; lifecycleEvents: OperatorProbeLifecycleEvent[] }>(`/probes/${encodeURIComponent(id)}/audit?limit=50`),
    validateProbe: (id: string) => call<OperatorProbeValidation>(`/probes/${encodeURIComponent(id)}/validate`, {}),
    drain: (id: string, note: string) => call<{ id: string; drained: true }>(`/probes/${encodeURIComponent(id)}/drain`, { note }),
    undrain: (id: string) => call<{ id: string; drained: false }>(`/probes/${encodeURIComponent(id)}/undrain`, {}),
    deactivate: (id: string) => call<{ id: string; enabled: false; changed: boolean }>(`/probes/${encodeURIComponent(id)}/deactivate`, {}),
    activate: (id: string) => call<{ id: string; enabled: true; changed: boolean }>(`/probes/${encodeURIComponent(id)}/activate`, {}),
  };
}

export const operatorApi = makeOperatorApi();

/** Explicit, case-sensitive confirmation prevents accidental writes to a similarly named resource. */
export function operatorActionConfirmed(expected: string, typed: string, note: string, maxNote: number): boolean {
  return expected.length > 0 && typed === expected && note.length <= maxNote;
}
