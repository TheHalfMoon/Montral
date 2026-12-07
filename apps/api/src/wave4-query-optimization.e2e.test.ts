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
  BETTER_AUTH_SECRET: "wave4-e2e-test-auth-val",
  BETTER_AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ALLOW_PRIVATE_TARGETS: "true",
  TRUST_PROXY: "true",
};

describe.skipIf(!url)("Wave 4: LATERAL sparkline and indexed statusBoard latency queries", () => {
  it("preserves oldest-first 30-sample sparkline ordering and accurate public statusBoard buckets", async () => {
    const db = openDatabase(url!, { max: 2 });
    await migrateMontralSchema(db, montralEdition);
    const app = createApp(openDatabase, { edition: montralEdition });
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });

    const call = async (cookie: string, method: string, path: string, body?: unknown, ip = "198.51.100.247") => {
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
        body: parsed,
        cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
      };
    };

    try {
      const su = await call("", "POST", "/auth/sign-up/email", {
        email: `w4-${crypto.randomUUID()}@example.com`,
        name: "Wave 4 User",
        password: "correct horse battery",
      });
      expect(su.status).toBe(200);
      const cookie = su.cookie;

      const m1 = (await call(cookie, "POST", "/monitors", { name: "Alpha API", type: "http", target: "https://example.com/a" })).body;
      const m2 = (await call(cookie, "POST", "/monitors", { name: "Beta Empty", type: "http", target: "https://example.com/b" })).body;

      // Insert 45 sequential checks for m1 with distinct checked_at and deterministic latency = i * 10
      await db.query(
        `INSERT INTO check_result (monitor_id, region, ok, status_code, latency_ms, checked_at)
         SELECT $1::uuid, 'auto', true, 200, gs * 10, NOW() - ((46 - gs) * INTERVAL '1 minute')
         FROM generate_series(1, 45) AS gs`,
        [m1.id],
      );
      await db.query(
        `INSERT INTO check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
         VALUES ($1::uuid, date_trunc('hour', NOW()), 45, 45, 10350, 45)`,
        [m1.id],
      );

      // Verify GET /api/monitors returns newest 30 samples (160..450) in oldest-first chronological order
      const listRes = await call(cookie, "GET", "/monitors");
      expect(listRes.status).toBe(200);
      const byId = new Map<string, any>(listRes.body.map((x: any) => [x.id, x]));
      const expectedSpark = Array.from({ length: 30 }, (_, idx) => (16 + idx) * 10);
      expect(byId.get(m1.id).spark).toEqual(expectedSpark);
      expect(byId.get(m2.id).spark).toEqual([]);

      // Verify statusBoard component grouping + LATERAL latency with showLatency true/false
      const slug = `w4-${crypto.randomUUID().slice(0, 8)}`;
      const sp = (await call(cookie, "POST", "/status-pages", {
        slug,
        title: "Wave 4 Board",
        showLatency: true,
        monitorIds: [m1.id, m2.id],
      })).body;

      const pub1 = await app.fetch(new Request(`${origin}/api/public/status/${slug}`), env as never);
      expect(pub1.status).toBe(200);
      const b1 = (await pub1.json()) as any;
      expect(b1.components).toHaveLength(2);
      expect(b1.components[0].uptime90d).toBe(100);
      expect(b1.components[0].latencyMs).toBe(230); // avg of 10..450
      expect(b1.components[0].latencyP95Ms).toBeGreaterThanOrEqual(420);
      expect(b1.components[1].latencyMs).toBeNull();
      expect(b1.components[1].days).toEqual([]);

      await call(cookie, "PATCH", `/status-pages/${sp.id}`, { showLatency: false });
      const pub2 = await app.fetch(new Request(`${origin}/api/public/status/${slug}`), env as never);
      expect(pub2.status).toBe(200);
      const b2 = (await pub2.json()) as any;
      expect(b2.components[0].latencyMs).toBeUndefined();
      expect(b2.components[0].latencyP95Ms).toBeUndefined();
    } finally {
      configureNetGuard({});
      await db.close(3);
    }
  });
});
