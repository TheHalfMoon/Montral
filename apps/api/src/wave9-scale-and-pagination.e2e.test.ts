import { openDatabase } from "@montral/db-pg";
import { decodeMonitorPageCursor, encodeMonitorPageCursor } from "@montral/repo";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { montralEdition } from "./montral-edition";
import { configureNetGuard } from "./netguard";
import { parseCheckQueueConfig, parseMontralRole } from "./runtime-role";
import { migrateMontralSchema } from "./schema-migrate";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const baseEnv = {
  DATABASE_URL: url,
  BETTER_AUTH_SECRET: "wave9-e2e-test-auth-val-not-for-prod",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

describe("Wave 9: runtime role, queue config & monitor pagination cursor", () => {
  it("parses MONTRAL_ROLE and rejects invalid values", () => {
    expect(parseMontralRole(undefined)).toBe("all");
    expect(parseMontralRole("")).toBe("all");
    expect(parseMontralRole("api")).toBe("api");
    expect(parseMontralRole(" WORKER ")).toBe("worker");
    expect(() => parseMontralRole("scheduler")).toThrow(/MONTRAL_ROLE/);
  });

  it("parses bounded CHECK_QUEUE_* settings and enforces upper/lower invariants", () => {
    expect(parseCheckQueueConfig({})).toEqual({ concurrency: 4, maxPending: 512 });
    expect(parseCheckQueueConfig({ CHECK_QUEUE_CONCURRENCY: "8", CHECK_QUEUE_CAPACITY: "1024" })).toEqual({
      concurrency: 8,
      maxPending: 1024,
    });
    expect(() => parseCheckQueueConfig({ CHECK_QUEUE_CONCURRENCY: "0" })).toThrow(/CHECK_QUEUE_CONCURRENCY/);
    expect(() => parseCheckQueueConfig({ CHECK_QUEUE_CONCURRENCY: "17" })).toThrow(/CHECK_QUEUE_CONCURRENCY/);
    expect(() => parseCheckQueueConfig({ CHECK_QUEUE_CAPACITY: "32" })).toThrow(/CHECK_QUEUE_CAPACITY/);
    expect(() => parseCheckQueueConfig({ CHECK_QUEUE_CAPACITY: "2049" })).toThrow(/CHECK_QUEUE_CAPACITY/);
    expect(() => parseCheckQueueConfig({ CHECK_QUEUE_CONCURRENCY: "abc" })).toThrow(/CHECK_QUEUE_CONCURRENCY/);
  });

  it("roundtrips monitor pagination cursors and rejects tampered payloads", () => {
    const id = randomUUID();
    const encoded = encodeMonitorPageCursor("api-gateway", id);
    expect(decodeMonitorPageCursor(encoded)).toEqual({ nameLower: "api-gateway", id });
    expect(decodeMonitorPageCursor("not-valid-base64!!!")).toBeNull();
    expect(decodeMonitorPageCursor(Buffer.from(JSON.stringify({ n: "x", i: "not-uuid" })).toString("base64url"))).toBeNull();
    expect(decodeMonitorPageCursor(Buffer.from(JSON.stringify(["bad\u0000name", id])).toString("base64url"))).toBeNull();
  });
});

describe.skipIf(!url)("Wave 9: PG write consolidation, opt-in pagination & bounded purge", () => {
  it("supports legacy flat GET /monitors, opt-in keyset pagination, batched beginRuns, CTE rollups & bounded purge", async () => {
    const db = openDatabase(url!, { max: 4 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const call = async (cookie: string, method: string, path: string, body?: unknown, ip = "198.51.100.252") => {
      const r = await app.fetch(
        new Request(`${origin}/api${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            origin,
            "x-forwarded-for": ip,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        baseEnv as never,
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
        body: parsed,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };

    try {
      const su = await call("", "POST", "/auth/sign-up/email", {
        email: `w9-${randomUUID()}@example.com`,
        name: "Wave 9 User",
        password: "correct horse battery",
      });
      expect(su.status).toBe(200);
      const cookie = su.cookie;

      // Create 5 monitors with mixed case and tags to exercise cursor sorting & filtering
      const specs = [
        { name: "alpha API", target: "https://example.com/1", tags: ["core", "edge"] },
        { name: "Beta Worker", target: "https://example.com/2", tags: ["core"] },
        { name: "charlie DB", target: "https://example.com/3", tags: ["data"] },
        { name: "Delta CDN", target: "https://example.com/4", tags: ["edge"] },
        { name: "echo Webhook", target: "https://example.com/5", tags: ["async"] },
      ];
      const created: any[] = [];
      for (const spec of specs) {
        const res = await call(cookie, "POST", "/monitors", {
          name: spec.name,
          type: "http",
          target: spec.target,
          tags: spec.tags,
        });
        expect(res.status).toBe(201);
        created.push(res.body);
      }

      // 1. Default GET /api/monitors preserves flat array compatibility
      const flatRes = await call(cookie, "GET", "/monitors");
      expect(flatRes.status).toBe(200);
      expect(Array.isArray(flatRes.body)).toBe(true);
      expect(flatRes.body).toHaveLength(5);

      // 2. Seed checks via single-CTE recordCheck + recordObservation and verify check_rollup + check_rollup_5m + observation parity
      await db.repo.recordCheck({
        monitorId: created[0].id,
        region: "auto",
        ok: true,
        statusCode: 200,
        latencyMs: 80,
        dnsMs: 4,
        connectMs: 8,
        tlsMs: 12,
        ttfbMs: 40,
        error: null,
      });
      expect(await db.repo.recordObservation(created[0], { ok: true, latencyMs: 80 })).toBe(true);

      const rollup1h = await db.query<{ total: number; ok: number }>(
        `SELECT total::int, ok::int FROM check_rollup WHERE monitor_id = $1::uuid`,
        [created[0].id],
      );
      const rollup5m = await db.query<{ total: number; ok: number }>(
        `SELECT total::int, ok::int FROM check_rollup_5m WHERE monitor_id = $1::uuid`,
        [created[0].id],
      );
      const obsCount = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM monitor_observation WHERE monitor_id = $1::uuid`,
        [created[0].id],
      );
      expect(rollup1h[0]).toEqual({ total: 1, ok: 1 });
      expect(rollup5m[0]).toEqual({ total: 1, ok: 1 });
      expect(obsCount[0]?.n).toBe(1);

      // 3. Multi-region recordRegionResults increments both 1h and 5m rollup totals by 1 (not N regions)
      await db.repo.recordRegionResults(
        created[1].id,
        [
          { region: "us-east", ok: true, statusCode: 200, latencyMs: 50, dnsMs: 2, connectMs: 5, tlsMs: 8, ttfbMs: 20, error: null },
          { region: "eu-central", ok: true, statusCode: 200, latencyMs: 90, dnsMs: 3, connectMs: 7, tlsMs: 10, ttfbMs: 30, error: null },
        ],
        { ok: true, latencyMs: 70 },
      );
      const reg1h = await db.query<{ total: number; ok: number; latency_sum: number }>(
        `SELECT total::int, ok::int, latency_sum::int FROM check_rollup WHERE monitor_id = $1::uuid`,
        [created[1].id],
      );
      const reg5m = await db.query<{ total: number; ok: number; latency_sum: number }>(
        `SELECT total::int, ok::int, latency_sum::int FROM check_rollup_5m WHERE monitor_id = $1::uuid`,
        [created[1].id],
      );
      expect(reg1h[0]).toEqual({ total: 1, ok: 1, latency_sum: 70 });
      expect(reg5m[0]).toEqual({ total: 1, ok: 1, latency_sum: 70 });

      // 4. Opt-in paginated GET /api/monitors?limit=2 keyset walk (case-insensitive name order, no drops/dups)
      const collected: any[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 5; guard++) {
        const qs = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2";
        const pg = await call(cookie, "GET", `/monitors${qs}`);
        expect(pg.status).toBe(200);
        expect(pg.body.total).toBe(5);
        collected.push(...pg.body.items);
        cursor = pg.body.nextCursor;
        if (!cursor) break;
      }
      expect(cursor).toBeNull();
      expect(collected.map((m) => m.name)).toEqual(["alpha API", "Beta Worker", "charlie DB", "Delta CDN", "echo Webhook"]);
      expect(collected[0].spark).toEqual([80]);

      // includeSpark=false omits sparklines
      const noSpark = await call(cookie, "GET", `/monitors?limit=5&includeSpark=false`);
      expect(noSpark.status).toBe(200);
      expect(noSpark.body.items[0].spark).toEqual([]);

      // Filters q and tag narrow items + total
      const tagRes = await call(cookie, "GET", `/monitors?limit=10&tag=edge`);
      expect(tagRes.status).toBe(200);
      expect(tagRes.body.total).toBe(2);
      expect(tagRes.body.items.map((m: any) => m.name)).toEqual(["alpha API", "Delta CDN"]);

      const qRes = await call(cookie, "GET", `/monitors?limit=10&q=Worker`);
      expect(qRes.status).toBe(200);
      expect(qRes.body.total).toBe(1);
      expect(qRes.body.items[0].name).toBe("Beta Worker");

      // Bad pagination params fail closed with 400
      expect((await call(cookie, "GET", "/monitors?limit=0")).status).toBe(400);
      expect((await call(cookie, "GET", "/monitors?cursor=bad_cursor")).status).toBe(400);
      expect((await call(cookie, "GET", "/monitors?status=bogus")).status).toBe(400);
      expect((await call(cookie, "GET", "/monitors?includeSpark=maybe")).status).toBe(400);
      expect((await call(cookie, "GET", "/monitors?q=test%00")).status).toBe(400);
      expect((await call(cookie, "GET", "/monitors?tag=edge%00")).status).toBe(400);

      // 5. Batched beginRuns (VALUES fast path): claims valid generation, rejects stale generation, and supports legacy fallback
      await db.query(
        `UPDATE monitor SET run_generation = 2, last_run_generation = 0, checked_through_generation = 0, run_started_at = NULL WHERE id = ANY($1::uuid[])`,
        [`{${created[2].id},${created[3].id},${created[4].id}}`],
      );
      const token = new Date();
      const won = await db.repo.beginRuns([
        { id: created[2].id, token, generation: 2 },
        { id: created[3].id, token, generation: 2 },
        { id: created[4].id, token, generation: 99 }, // future/invalid generation not yet dispatched
      ]);
      expect(won.sort()).toEqual([created[2].id, created[3].id].sort());

      // Legacy generationless fallback still claims generation-0 monitor once
      await db.query(`UPDATE monitor SET run_generation = 0, last_run_generation = 0, last_run_token = NULL WHERE id = $1::uuid`, [created[4].id]);
      const legacyWon = await db.repo.beginRuns([{ id: created[4].id, token: new Date(Date.now() + 1000) }]);
      expect(legacyWon).toEqual([created[4].id]);

      // 6. Single-CTE recordRecoveryProgress
      await db.query(`UPDATE monitor SET status = 'down', consecutive_successes = 0, recovery_threshold = 2 WHERE id = $1::uuid`, [created[2].id]);
      const prog1 = await db.repo.recordRecoveryProgress(created[2], true);
      expect(prog1).toEqual({ successes: 1, ready: false });
      const prog2 = await db.repo.recordRecoveryProgress(created[2], true);
      expect(prog2).toEqual({ successes: 2, ready: true });
      const progReset = await db.repo.recordRecoveryProgress(created[2], false);
      expect(progReset).toEqual({ successes: 0, ready: false });

      // 7. Bounded purgeExpired removes check_rollup_5m older than 7 days while keeping current buckets, and concurrent runs don't fail
      await db.query(
        `INSERT INTO check_rollup_5m (monitor_id, bucket, total, ok, latency_sum, latency_n)
         VALUES ($1::uuid, date_trunc('hour', NOW()) - INTERVAL '8 days', 4, 4, 160, 4)
         ON CONFLICT (monitor_id, bucket) DO NOTHING`,
        [created[0].id],
      );
      await Promise.all([db.repo.purgeExpired(), db.repo.purgeExpired()]);
      const oldRemaining = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM check_rollup_5m WHERE monitor_id = $1::uuid AND bucket <= NOW() - INTERVAL '7 days'`,
        [created[0].id],
      );
      const freshRemaining = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM check_rollup_5m WHERE monitor_id = $1::uuid AND bucket > NOW() - INTERVAL '7 days'`,
        [created[0].id],
      );
      expect(oldRemaining[0]?.n).toBe(0);
      expect(freshRemaining[0]?.n).toBe(1);
    } finally {
      await db.close(3);
    }
  });
});
