import { describe, expect, it, vi } from "vitest";
import { makeOperatorApi, operatorActionConfirmed, OperatorRequestError } from "./operator-api";

describe("operator console request isolation", () => {
  it("uses only the browser session, disables browser caching and safely encodes search text", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ workspaces: [], next: null }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await api.listWorkspaces("name+email@test.example", "opaque==");
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.startsWith("/api/operator/workspaces?")).toBe(true);
    expect(new URL(url, "https://local.test").searchParams.get("q")).toBe("name+email@test.example");
    expect(new URL(url, "https://local.test").searchParams.get("cursor")).toBe("opaque==");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    expect(JSON.stringify(init)).not.toMatch(/authorization|x-api-key|localStorage|sessionStorage/i);
  });

  it("sends an explicit JSON suspension reason and never returns the private denial body", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ error: "private-operator-reason" }), { status: 403 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.suspend("a/b", "operator", "synthetic note")).rejects.toEqual(new OperatorRequestError(403));
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/operator/workspaces/a%2Fb/suspend");
    expect(JSON.parse(init.body as string)).toEqual({ reason: "operator", note: "synthetic note" });
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.cache).toBe("no-store");
  });

  it("reads only the safe workspace suspension history using a session and encoded ID", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ workspaceId: "a/b", events: [] }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.suspensionHistory("a/b")).resolves.toEqual({ workspaceId: "a/b", events: [] });
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/operator/workspaces/a%2Fb/suspension-history?limit=20");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    expect(JSON.stringify(init)).not.toMatch(/authorization|x-api-key|localStorage|sessionStorage/i);
  });

  it("reads a probe audit without caching or unsafe URL interpolation", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ region: "east/west", events: [] }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.probeAudit("east/west")).resolves.toEqual({ region: "east/west", events: [] });
    const [path, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/operator/probes/east%2Fwest/audit?limit=50");
    expect(init).toMatchObject({ credentials: "include", cache: "no-store", method: "GET", referrerPolicy: "no-referrer" });
  });

  it("manages only non-secret probe registration metadata through session-only calls", async () => {
    const request = vi.fn(async (path: string | URL | Request, init?: RequestInit) => {
      const url = String(path);
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      return new Response(JSON.stringify(url.endsWith("/credential-audit?limit=50")
        ? { region: "north/west", events: [] }
        : url.endsWith("/audit?limit=50")
        ? { region: "north/west", events: [] }
        : url.endsWith("/managed-probes") && init?.method === "POST"
          ? { registration: { region: body.region, executionEnabled: false } }
          : { registrations: [], nextCursor: null }), { status: 200 });
    });
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.managedProbes(25, "cursor +/=")).resolves.toEqual({ registrations: [], nextCursor: null });
    await expect(api.registerManagedProbe({ region: "north-west", displayName: "North", endpointUrl: "https://probe.example/api/probe/north-west" }))
      .resolves.toMatchObject({ registration: { region: "north-west", executionEnabled: false } });
    await api.transitionManagedProbe("north/west", "suspend");
    await expect(api.managedProbeAudit("north/west")).resolves.toEqual({ region: "north/west", events: [] });
    await expect(api.managedProbeCredentialAudit("north/west")).resolves.toEqual({ region: "north/west", events: [] });
    const calls = request.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(new URL(calls[0]![0], "https://local.test").searchParams.get("after")).toBe("cursor +/=");
    expect(calls[1]![0]).toBe("/api/operator/managed-probes");
    expect(JSON.parse(calls[1]![1].body as string)).toEqual({ region: "north-west", displayName: "North", endpointUrl: "https://probe.example/api/probe/north-west" });
    expect(calls[2]![0]).toBe("/api/operator/managed-probes/north%2Fwest/suspend");
    expect(calls[3]![0]).toBe("/api/operator/managed-probes/north%2Fwest/audit?limit=50");
    expect(calls[4]![0]).toBe("/api/operator/managed-probes/north%2Fwest/credential-audit?limit=50");
    expect(calls.every(([, init]) => init.credentials === "include" && init.cache === "no-store" && init.redirect === "error" && init.referrerPolicy === "no-referrer")).toBe(true);
    expect(JSON.stringify(calls.map(([, init]) => init))).not.toMatch(/authorization|x-api-key|localStorage|sessionStorage/i);
  });

  it("prepares and enrolls a managed probe with empty bodies and returns only non-secret lifecycle metadata", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const request = vi.fn(async (path: string | URL | Request) => {
      const url = String(path);
      return new Response(JSON.stringify(url.endsWith("/credentials")
        ? { region: "north-west", credentialVersionId: versionFixture, credentialState: "prepared", executionEnabled: false, activationEnabled: false }
        : url.endsWith("/revoke")
          ? { region: "north-west", credentialVersionId: versionFixture, credentialState: "revoked", executionEnabled: false, activationEnabled: false }
          : { region: "north-west", credentialVersionId: versionFixture, enrollmentState: "proof_verified", executionEnabled: false, activationEnabled: false }), { status: 200 });
    });
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.prepareManagedProbeCredential("north-west")).resolves.toMatchObject({
      credentialVersionId: versionFixture, credentialState: "prepared", executionEnabled: false, activationEnabled: false,
    });
    await expect(api.enrollManagedProbe("north-west")).resolves.toMatchObject({
      credentialVersionId: versionFixture, enrollmentState: "proof_verified", executionEnabled: false, activationEnabled: false,
    });
    await expect(api.revokeManagedProbeCredential("north-west", versionFixture)).resolves.toMatchObject({
      credentialVersionId: versionFixture, credentialState: "revoked", executionEnabled: false, activationEnabled: false,
    });
    const calls = request.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      "/api/operator/managed-probes/north-west/credentials", "/api/operator/managed-probes/north-west/enroll",
      `/api/operator/managed-probes/north-west/credentials/${versionFixture}/revoke`,
    ]);
    expect(calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([{}, {}, {}]);
    expect(calls.every(([, init]) => init.credentials === "include" && init.cache === "no-store" && init.redirect === "error" && init.referrerPolicy === "no-referrer")).toBe(true);
    expect(JSON.stringify(calls.map(([, init]) => init))).not.toMatch(/enrollmentToken|ciphertext|privateKey|apiKey/i);
  });

  it("rejects mismatched or unsafe managed credential response metadata", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const request = vi.fn(async (path: string | URL | Request) => new Response(JSON.stringify(String(path).endsWith("/credentials")
      ? { region: "other-region", credentialVersionId: versionFixture, credentialState: "prepared", executionEnabled: false, activationEnabled: false, extraPrivateField: "must-not-reach-ui" }
      : { region: "north-west", credentialVersionId: versionFixture, enrollmentState: "proof_verified", executionEnabled: false, activationEnabled: true }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.prepareManagedProbeCredential("north-west")).rejects.toThrow("Managed probe response is invalid");
    await expect(api.enrollManagedProbe("north-west")).rejects.toThrow("Managed probe response is invalid");
  });

  it("rejects malformed versions, unsupported lifecycle states, and enabled monitoring flags", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const credential = { region: "north-west", credentialVersionId: versionFixture, credentialState: "prepared", executionEnabled: false, activationEnabled: false };
    const enrollment = { region: "north-west", credentialVersionId: versionFixture, enrollmentState: "proof_verified", executionEnabled: false, activationEnabled: false };
    const invalidResponses = [
      { operation: "credentials", response: { ...credential, credentialVersionId: "not-a-uuid" } },
      { operation: "credentials", response: { ...credential, credentialState: "active" } },
      { operation: "credentials", response: { ...credential, executionEnabled: true } },
      { operation: "enroll", response: { ...enrollment, enrollmentState: "active" } },
      { operation: "enroll", response: { ...enrollment, executionEnabled: true } },
    ] as const;

    for (const invalid of invalidResponses) {
      const request = vi.fn(async () => new Response(JSON.stringify(invalid.response), { status: 200 }));
      const api = makeOperatorApi(request as typeof fetch);
      const result = invalid.operation === "credentials"
        ? api.prepareManagedProbeCredential("north-west")
        : api.enrollManagedProbe("north-west");
      await expect(result).rejects.toThrow("Managed probe response is invalid");
    }
  });

  it("rejects revocation responses for a different version or an enabled credential", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const request = vi.fn(async () => new Response(JSON.stringify({
      region: "north-west", credentialVersionId: "123e4567-e89b-42d3-a456-426614174001", credentialState: "revoked",
      executionEnabled: false, activationEnabled: true,
    }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.revokeManagedProbeCredential("north-west", versionFixture)).rejects.toThrow("Managed probe response is invalid");
  });

  it("reads the unified operator audit through the session only, safely encoding target and cursor", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ events: [], next: null }), { status: 200 }));
    const api = makeOperatorApi(request as typeof fetch);
    await expect(api.platformAudit("north/east + %", "probe", "opaque==")).resolves.toEqual({ events: [], next: null });
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.startsWith("/api/operator/audit?")).toBe(true);
    const params = new URL(url, "https://local.test").searchParams;
    expect(params.get("q")).toBe("north/east + %");
    expect(params.get("source")).toBe("probe");
    expect(params.get("limit")).toBe("25");
    expect(params.get("cursor")).toBe("opaque==");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    expect(JSON.stringify(init)).not.toMatch(/authorization|x-api-key|localStorage|sessionStorage/i);
  });

  it("does not allow writes until the exact resource identifier is typed", () => {
    expect(operatorActionConfirmed("acme", "acme", "", 500)).toBe(true);
    expect(operatorActionConfirmed("acme", "Acme", "", 500)).toBe(false);
    expect(operatorActionConfirmed("acme", "acme ", "", 500)).toBe(false);
    expect(operatorActionConfirmed("acme", "acme", "x".repeat(501), 500)).toBe(false);
    expect(operatorActionConfirmed("", "", "", 500)).toBe(false);
  });

  it("activates a verified credential and syncs pending revocations with strict non-secret response validation", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const priorFixture = "123e4567-e89b-42d3-a456-426614174001";
    const responses = [
      new Response(JSON.stringify({
        region: "north-west", credentialVersionId: versionFixture, activationState: "retryable",
        executionEnabled: false, activationEnabled: false,
      }), { status: 202 }),
      new Response(JSON.stringify({
        region: "north-west", credentialVersionId: versionFixture, credentialState: "active",
        previousVersionId: priorFixture, previousState: "retiring", executionEnabled: true, activationEnabled: true,
      }), { status: 200 }),
      new Response(JSON.stringify({ region: "north-west", synced: 1, remaining: 0 }), { status: 200 }),
    ];
    let idx = 0;
    const request = vi.fn(async () => responses[idx++]!);
    const api = makeOperatorApi(request as typeof fetch);

    await expect(api.activateManagedProbeCredential("north-west", versionFixture, { overlapMs: 120_000 })).resolves.toMatchObject({
      activationState: "retryable", executionEnabled: false, activationEnabled: false,
    });
    await expect(api.activateManagedProbeCredential("north-west", versionFixture, {
      overlapMs: 120_000, expiresAt: "2027-01-01T00:00:00Z",
    })).resolves.toMatchObject({
      credentialState: "active", previousVersionId: priorFixture, previousState: "retiring", executionEnabled: true, activationEnabled: true,
    });
    await expect(api.syncManagedProbeRevocations("north-west")).resolves.toEqual({
      region: "north-west", synced: 1, remaining: 0,
    });

    const calls = request.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      `/api/operator/managed-probes/north-west/credentials/${versionFixture}/activate`,
      `/api/operator/managed-probes/north-west/credentials/${versionFixture}/activate`,
      "/api/operator/managed-probes/north-west/revocations/sync",
    ]);
    expect(JSON.parse(calls[1]![1].body as string)).toEqual({ overlapMs: 120_000, expiresAt: "2027-01-01T00:00:00Z" });
    expect(JSON.parse(calls[2]![1].body as string)).toEqual({});
  });

  it("rejects malformed or extra-key activation and revocation sync payloads", async () => {
    const versionFixture = "123e4567-e89b-42d3-a456-426614174000";
    const badPayloads = [
      { op: "act", body: { region: "other", credentialVersionId: versionFixture, activationState: "retryable", executionEnabled: false, activationEnabled: false } },
      { op: "act", body: { region: "north-west", credentialVersionId: versionFixture, credentialState: "active", previousVersionId: null, previousState: null, executionEnabled: true, activationEnabled: false } },
      { op: "act", body: { region: "north-west", credentialVersionId: versionFixture, credentialState: "active", previousVersionId: null, previousState: null, executionEnabled: true, activationEnabled: true, extra: "leak" } },
      { op: "sync", body: { region: "north-west", synced: -1, remaining: 0 } },
      { op: "sync", body: { region: "north-west", synced: 0, remaining: 0, extra: true } },
    ] as const;

    for (const bad of badPayloads) {
      const request = vi.fn(async () => new Response(JSON.stringify(bad.body), { status: 200 }));
      const api = makeOperatorApi(request as typeof fetch);
      await expect(
        bad.op === "act"
          ? api.activateManagedProbeCredential("north-west", versionFixture)
          : api.syncManagedProbeRevocations("north-west"),
      ).rejects.toThrow("Managed probe response is invalid");
    }
  });
});
