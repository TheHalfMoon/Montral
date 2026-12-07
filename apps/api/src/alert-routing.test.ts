import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyQueueInsertError } from "@montral/db-pg";
import { tagQueueOutcome } from "@montral/repo";
import { dispatchAlert, retryDeliveries, sendReminders } from "./alerts";
import { unmetered, type Entitlements } from "./entitlements";
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("./pinnedfetch", () => ({ pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
const at = new Date("2026-10-28T00:00:00Z");
async function run(policy?: Entitlements["allowAlertChannel"], kind: "incident.opened" | "incident.resolved" | "incident.reminder" | "incident.escalated" = "incident.opened", noRows = false, ageSec = 60) {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(at.getTime() + ageSec * 1000));
  const queued: any[] = [], logged: any[] = [], finished: any[] = [];
  const channels = ["one", "two", "off"].map((id) => ({ id, organizationId: "org", projectId: "project", type: "webhook", name: id, enabled: id !== "off", config: { url: `https://hooks.example/${id}` } }));
  const incident = { id: "incident", organizationId: "org", title: "Down", resolvedAt: null };
  const monitor = { id: "monitor", projectId: "project", name: "API", target: "https://example.com" };
  const repo = {
    listProjects: async () => [], channelsToAlert: async () => channels,
    logDeliveries: async (rows: any[]) => { logged.push(...rows); },
    queueDeliveries: async (rows: any[]) => { queued.push(...rows); return noRows ? [] : rows.map((r) => ({ ...r, id: r.channelId })); },
    claimDelivery: async (id: string) => ({ id, kind, attempts: 0, createdAt: at }), subscribersFor: async () => [],
    finishDelivery: async (id: string, result: any) => { finished.push({ id, ...result }); },
    claimRetries: async () => finished.filter((r) => r.status === "failed").map((r) => ({
      delivery: { ...r, organizationId: "org", kind, attempts: 1, createdAt: at },
      incident, monitor, channel: channels.find((c) => c.id === r.id),
    })),
  } as never;
  const fetch = vi.fn().mockImplementation(async () => new Response("{}")); vi.stubGlobal("fetch", fetch);
  await dispatchAlert(repo, "org", { kind, incident, monitor }, [], { ...unmetered, allowAlertChannel: policy });
  return { repo, queued, logged, finished, fetch };
}
describe("alert routing policy", () => {
  it.each(["incident.opened", "incident.resolved", "incident.reminder", "incident.escalated"] as const)("selects eligible recipients for %s and records exclusions", async (kind) => {
    const policy = vi.fn(async (_org: string, input: { channelId: string }) => input.channelId === "two");
    const result = await run(policy, kind);
    expect(result.queued.every((r) => r.error === "alert routing policy unavailable")).toBe(true);
    expect(result.finished.filter((r) => r.status === "sent").map((r) => r.id)).toEqual(["two"]);
    expect(policy).toHaveBeenCalledWith("org", { projectId: "project", monitorId: "monitor", incidentId: "incident", kind, at, channelId: "one" });
    expect(result.finished).toContainEqual(expect.objectContaining({ id: "one", status: "skipped", message: "skipped: not selected by alert routing policy" }));
    expect(result.logged).toContainEqual(expect.objectContaining({ channelId: "off", statusMessage: "skipped: channel disabled" }));
    expect(policy).toHaveBeenCalledTimes(2);
  });
  it("keeps default routing without a policy", async () => {
    expect((await run()).finished.filter((r) => r.status === "sent").map((r) => r.id)).toEqual(["one", "two"]);
  });
  it.each([{ allowed: false }, "true", 1, null, undefined])("rejects non-boolean policy approval %j", async (value) => {
    const result = await run(async () => value as never);
    expect(result.fetch).not.toHaveBeenCalled();
    expect(result.finished.every((r) => r.status === "skipped")).toBe(true);
  });
  it("retains unavailable decisions for retry, without leaking errors or sending before authorization", async () => {
    const result = await run(async () => { throw new Error("secret token"); });
    expect(result.fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(result.finished)).not.toContain("secret token");
    expect(result.finished).toContainEqual(expect.objectContaining({ status: "failed", error: "alert routing policy unavailable", retryInSec: 120, keepAttempts: true }));
    const policy = vi.fn(async (_org: string, input: { channelId: string }) => input.channelId === "two");
    await retryDeliveries(result.repo, 10, { ...unmetered, allowAlertChannel: policy });
    expect(result.fetch).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith("org", expect.objectContaining({ at, channelId: "two" }));
    expect(result.finished).toContainEqual(expect.objectContaining({ id: "one", status: "skipped" }));
    expect(result.finished).toContainEqual(expect.objectContaining({ id: "two", status: "sent" }));
  });
  it("keeps pending decisions closed when the policy is removed", async () => {
    const result = await run(async () => { throw new Error("unavailable"); });
    await retryDeliveries(result.repo);
    expect(result.fetch).not.toHaveBeenCalled();
    expect(result.finished.slice(-2).every((r) => r.status === "failed")).toBe(true);
  });
  it("logs a generic routing failure without copying provider policy secrets", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await run(async () => { throw new Error("secret token"); });
    expect(log).toHaveBeenCalledWith("alert routing policy failed");
    expect(JSON.stringify([log.mock.calls, result.finished])).not.toContain("secret token");
  });
  it("does not spend the attempt budget while the policy is down, and gives up after the window", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const waiting = await run(async () => { throw new Error("down"); });
    expect(waiting.finished.every((r) => r.status === "failed" && r.keepAttempts === true && r.retryInSec === 120)).toBe(true);
    const old = await run(async () => { throw new Error("down"); }, "incident.opened", false, 7 * 3600);
    expect(old.finished.every((r) => r.status === "failed" && r.retryInSec === null && !r.keepAttempts && /gave up after 6 hours/.test(r.message))).toBe(true);
  });
  it.each(["throw", "deny", "allow"] as const)("does not direct-send or fabricate audit outcomes when queue persistence is ambiguous (policy: %s)", async (mode) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const policy = vi.fn(async () => {
      if (mode === "throw") throw new Error("policy down");
      return mode === "allow";
    });
    const result = await run(policy, "incident.opened", true);
    expect(result.fetch).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(result.logged.filter((r) => r.channelId !== "off")).toEqual([]);
    expect(result.logged.filter((r) => r.channelId === "off")).toHaveLength(1);
    expect(log).toHaveBeenCalledWith("alert delivery queue result could not be confirmed; delivery may still occur");
  });

  it.each(["throw", "deny", "allow"] as const)("does not direct-send or invent outcomes when queue insertion is definitely rejected (policy: %s)", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at.getTime() + 60_000));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const logged: any[] = [];
    const policy = vi.fn(async () => {
      if (mode === "throw") throw new Error("policy down");
      return mode === "allow";
    });
    const sub = { email: "sub@example.test", slug: "s", title: "Status", token: "tok", locale: "en", hideBranding: false };
    const repo = {
      listProjects: async () => [],
      channelsToAlert: async () => [{ id: "one", organizationId: "org", projectId: "project", type: "webhook", name: "one", enabled: true, config: { url: "https://hooks.example/one" } }],
      logDeliveries: async (rows: any[]) => { logged.push(...rows); },
      queueDeliveries: async () => tagQueueOutcome([], { status: "rejected", reason: "constraint_or_invalid" }),
      claimDelivery: async () => null,
      subscribersFor: async () => [sub],
      finishDelivery: async () => {},
    } as never;
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await dispatchAlert(repo, "org", { kind: "incident.opened", incident: { id: "incident", title: "Down" }, monitor: { id: "monitor", projectId: "project", name: "API", target: "https://example.com" } }, [], { ...unmetered, allowAlertChannel: policy });
    expect(fetch).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("alert delivery queue insertion rejected; alert was not queued");
    expect(logged.some((r) => r.channelId === "one")).toBe(false);
    expect(logged).toContainEqual(expect.objectContaining({ channelName: "Status page subscribers", status: "failed" }));
  });

  it("recovers committed-but-unacknowledged rows without duplicating already-sent deliveries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at.getTime() + 60_000));
    const finished: any[] = [];
    const claimed: string[] = [];
    const policy = vi.fn(async () => true);
    const repo = {
      listProjects: async () => [],
      channelsToAlert: async () => [
        { id: "pending-ch", organizationId: "org", projectId: "project", type: "webhook", name: "p", enabled: true, config: { url: "https://hooks.example/p" } },
        { id: "sent-ch", organizationId: "org", projectId: "project", type: "webhook", name: "s", enabled: true, config: { url: "https://hooks.example/s" } },
      ],
      logDeliveries: async () => {},
      queueDeliveries: async (rows: any[]) => {
        const out = [
          { ...rows[0], id: "d-pending", status: "pending", createdAt: at },
          { ...rows[1], id: "d-sent", status: "sent", createdAt: at },
        ];
        return tagQueueOutcome(out, { status: "acknowledged", rows: out });
      },
      claimDelivery: async (id: string) => { claimed.push(id); return { id, kind: "incident.opened", attempts: 0, createdAt: at }; },
      subscribersFor: async () => [],
      finishDelivery: async (id: string, r: any) => { finished.push({ id, ...r }); },
    } as never;
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await dispatchAlert(repo, "org", { kind: "incident.opened", incident: { id: "incident", title: "Down", alertUpdateId: "upd-1" }, monitor: { id: "monitor", projectId: "project", name: "API", target: "https://example.com" } }, [], { ...unmetered, allowAlertChannel: policy });
    expect(claimed).toEqual(["d-pending"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith("org", expect.objectContaining({ channelId: "pending-ch", at }));
    expect(finished).toEqual([{ id: "d-pending", status: "sent", error: null, message: null }]);
  });

  it("classifies PostgreSQL constraint/datatype errors as rejected and transient/connection errors as ambiguous", () => {
    expect(classifyQueueInsertError({ code: "23503" })).toBe("rejected");
    expect(classifyQueueInsertError({ cause: { code: "22P02" } })).toBe("rejected");
    expect(classifyQueueInsertError({ cause: { code: "42P01" } })).toBe("rejected");
    expect(classifyQueueInsertError({ code: "08006" })).toBe("ambiguous");
    expect(classifyQueueInsertError({ cause: { code: "57P01" } })).toBe("ambiguous");
    expect(classifyQueueInsertError(new Error("ECONNRESET"))).toBe("ambiguous");
  });

  it("does not inline-retry a provider call whose response failed after claim", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const finished: any[] = [];
    const fetch = vi.fn().mockRejectedValue(new Error("network timeout"));
    vi.stubGlobal("fetch", fetch);
    const repo = {
      listProjects: async () => [],
      channelsToAlert: async () => [{ id: "one", organizationId: "org", projectId: "project", type: "webhook", name: "one", enabled: true, config: { url: "https://hooks.example/one" } }],
      logDeliveries: async () => {},
      queueDeliveries: async (rows: any[]) => rows.map((r) => ({ ...r, id: "d-timeout", status: "pending", createdAt: at })),
      claimDelivery: async (id: string) => ({ id, kind: "incident.opened", attempts: 0, createdAt: at }),
      subscribersFor: async () => [],
      finishDelivery: async (id: string, r: any) => { finished.push({ id, ...r }); },
    } as never;
    await dispatchAlert(repo, "org", { kind: "incident.opened", incident: { id: "incident", title: "Down" }, monitor: { id: "monitor", projectId: "project", name: "API", target: "https://example.com" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ id: "d-timeout", status: "failed" });
    expect(finished[0].retryInSec).toBeGreaterThanOrEqual(51);
    expect(finished[0].retryInSec).toBeLessThanOrEqual(69);
  });
  it("applies the policy to repeat alerts", async () => {
    const channel = { id: "push1", organizationId: "org", projectId: "project", type: "webhook", name: "push", enabled: true, config: { url: "https://hooks.example/p" } };
    const incident = { id: "incident", organizationId: "org", title: "Down", resolvedAt: null };
    const monitor = { id: "monitor", projectId: "project", name: "API", target: "https://example.com" };
    const queued: any[] = [], finished: any[] = [];
    const repo = {
      listProjects: async () => [], underMaintenance: async () => false,
      claimReminders: async () => [{ incident, monitor, project: { reminderEmail: false }, number: 1 }],
      channelsToAlert: async () => [{ ...channel, type: "push" }], logDeliveries: async () => {},
      queueDeliveries: async (rows: any[]) => { queued.push(...rows); return rows.map((r) => ({ ...r, id: "d1" })); },
      claimDelivery: async (id: string) => ({ id, kind: "incident.reminder", attempts: 0, createdAt: at }),
      finishDelivery: async (id: string, r: any) => { finished.push({ id, ...r }); }, subscribersFor: async () => [],
    } as never;
    const policy = vi.fn(async () => false);
    expect(await sendReminders(repo, { ...unmetered, allowAlertChannel: policy })).toBe(1);
    expect(policy).toHaveBeenCalledWith("org", expect.objectContaining({ kind: "incident.reminder", channelId: "push1" }));
    expect(queued[0].error).toBe("alert routing policy unavailable");
    expect(finished).toContainEqual(expect.objectContaining({ status: "skipped", message: "skipped: not selected by alert routing policy" }));
  });
});
