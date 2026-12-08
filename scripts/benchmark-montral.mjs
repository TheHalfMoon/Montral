#!/usr/bin/env node
/**
 * Reproducible Montral database & repository benchmark harness against local disposable PostgreSQL.
 *
 * Usage:
 *   BENCH_DATABASE_URL=postgres://postgres@127.0.0.1:55442/montral_test_bench \
 *     pnpm --filter @montral/api exec tsx ../../scripts/benchmark-montral.mjs
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { openDatabase } from "../packages/db-pg/src/index";
import { migrateMontralSchema } from "../apps/api/src/schema-migrate";
import { montralEdition } from "../apps/api/src/montral-edition";

const connection = process.env.BENCH_DATABASE_URL || process.env.TEST_DATABASE_URL;
if (!connection) {
  throw new Error("Set BENCH_DATABASE_URL (or TEST_DATABASE_URL) to a disposable local PostgreSQL database");
}
const dbUrl = new URL(connection);
if (
  !["127.0.0.1", "localhost"].includes(dbUrl.hostname) ||
  !/^\/montral_(test|bench)[a-zA-Z0-9_]*$/.test(dbUrl.pathname) ||
  dbUrl.search !== ""
) {
  throw new Error("Benchmark harness refuses non-local or non-disposable databases (use montral_test_* or montral_bench*)");
}

const SCALES = (process.env.BENCH_SCALES || "50,250,1000")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0);
const CHECKS_PER_MONITOR = Number(process.env.BENCH_CHECKS_PER_MONITOR || 120);
const ROLLUP_HOURS_PER_MONITOR = 24;

function stats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    n: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    avgMs: Number(avg.toFixed(2)),
    p50Ms: Number(pick(50).toFixed(2)),
    p95Ms: Number(pick(95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function timeIterations(fn, warmup = 3, runs = 12) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  let lastResult;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    lastResult = await fn();
    times.push(performance.now() - t0);
  }
  return { ...stats(times), lastResult };
}

async function seedScale(db, targetCount, state) {
  const toAdd = targetCount - state.monitorIds.length;
  if (toAdd <= 0) return;

  const newMonitorIds = [];
  for (let i = 0; i < toAdd; i++) {
    const id = randomUUID();
    newMonitorIds.push(id);
    state.monitorIds.push(id);
  }

  // Batch insert monitors
  const BATCH = 200;
  for (let off = 0; off < newMonitorIds.length; off += BATCH) {
    const slice = newMonitorIds.slice(off, off + BATCH);
    const valuesSql = slice
      .map((id, idx) => {
        const seq = state.monitorIds.length - newMonitorIds.length + off + idx + 1;
        return `('${id}', '${state.orgId}', '${state.projectId}', 'Bench Monitor ${String(seq).padStart(4, "0")}', 'http', 'https://bench.example.invalid/${seq}', 'up', 99.9, 30)`;
      })
      .join(",\n");
    await db.query(
      `INSERT INTO monitor (id, organization_id, project_id, name, type, target, status, slo_target_pct, slo_window_days) VALUES ${valuesSql}`,
    );
  }

  // Seed historical check_result rows (120 per monitor across last 24h) and 24 check_rollup hourly buckets using generate_series
  const monitorArrayLiteral = `{${newMonitorIds.join(",")}}`;
  await db.query(
    `INSERT INTO check_result (monitor_id, region, ok, status_code, latency_ms, dns_ms, connect_ms, tls_ms, ttfb_ms, checked_at)
     SELECT m_id, 'auto', (gs % 50 <> 0), 200, 40 + ((gs * 7) % 180), 4, 9, 14, 28,
            NOW() - ((gs * 12) * INTERVAL '1 minute')
     FROM unnest($1::uuid[]) AS m_id
     CROSS JOIN generate_series(1, $2::int) AS gs`,
    [monitorArrayLiteral, CHECKS_PER_MONITOR],
  );

  await db.query(
    `INSERT INTO check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
     SELECT m_id, date_trunc('hour', NOW()) - (hr * INTERVAL '1 hour'), 60, 59, 4500, 60
     FROM unnest($1::uuid[]) AS m_id
     CROSS JOIN generate_series(0, $2::int) AS hr
     ON CONFLICT (monitor_id, bucket) DO NOTHING`,
    [monitorArrayLiteral, ROLLUP_HOURS_PER_MONITOR - 1],
  );

  // Add status page components up to min(100, targetCount)
  const targetCompCount = Math.min(100, state.monitorIds.length);
  for (let i = state.statusCompCount; i < targetCompCount; i++) {
    await db.query(
      `INSERT INTO status_page_component (status_page_id, monitor_id, position, visible) VALUES ($1::uuid, $2::uuid, $3::int, true)`,
      [state.statusPageId, state.monitorIds[i], i],
    );
  }
  state.statusCompCount = targetCompCount;

  await db.query(`ANALYZE monitor;`);
  await db.query(`ANALYZE check_result;`);
  await db.query(`ANALYZE check_rollup;`);
  await db.query(`ANALYZE status_page_component;`);
}

async function run() {
  const db = openDatabase(connection, { max: 8 });
  const results = [];
  const explains = {};
  try {
    await migrateMontralSchema(db, montralEdition);

    const userId = randomUUID();
    const orgId = randomUUID();
    await db.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, 'Bench User', $2, true, NOW(), NOW())`,
      [userId, `bench-${userId.slice(0, 8)}@example.invalid`],
    );
    await db.query(
      `INSERT INTO organization (id, name, slug, created_at) VALUES ($1, 'Bench Org', $2, NOW())`,
      [orgId, `bench-${orgId.slice(0, 8)}`],
    );
    await db.query(
      `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', NOW())`,
      [randomUUID(), orgId, userId],
    );
    const projectId = await db.repo.ensureDefaultProject(orgId);
    const statusPageId = randomUUID();
    const slug = `bench-${statusPageId.slice(0, 8)}`;
    await db.query(
      `INSERT INTO status_page (id, organization_id, project_id, slug, title, show_latency, visibility) VALUES ($1::uuid, $2, $3::uuid, $4, 'Bench Status', true, 'public')`,
      [statusPageId, orgId, projectId, slug],
    );
    const page = await db.repo.statusPageBySlug(slug);
    if (!page) throw new Error("Failed to seed benchmark status page");

    const state = { orgId, projectId, statusPageId, monitorIds: [], statusCompCount: 0 };
    let extraStats = {};

    for (const scale of SCALES) {
      await seedScale(db, scale, state);

      // 0. Batched beginRuns (25 monitors; reset lease state outside timer window)
      const batchSlice = state.monitorIds.slice(0, Math.min(25, state.monitorIds.length));
      const batchLiteral = `{${batchSlice.join(",")}}`;
      const beginTimes = [];
      let lastWonCount = 0;
      for (let i = 0; i < 12; i++) {
        await db.query(
          `UPDATE monitor SET last_run_generation = 0, run_generation = 1, checked_through_generation = 0, checked_started_at = NULL, run_started_at = NULL, run_started_through_generation = 0 WHERE id = ANY($1::uuid[])`,
          [batchLiteral],
        );
        const now = new Date();
        const t0 = performance.now();
        const won = await db.repo.beginRuns(batchSlice.map((id) => ({ id, token: now, generation: 1 })));
        const elapsed = performance.now() - t0;
        lastWonCount = won.length;
        if (i >= 2) beginTimes.push(elapsed);
      }
      const beginBatchRes = { ...stats(beginTimes), wonCount: lastWonCount };

      // 1. Burst recordCheck write throughput (150 sequential check+rollup writes across monitors)
      const writeCount = 150;
      const writeLatencies = [];
      const burstT0 = performance.now();
      for (let i = 0; i < writeCount; i++) {
        const t0 = performance.now();
        await db.repo.recordCheck({
          monitorId: state.monitorIds[i % state.monitorIds.length],
          region: "auto",
          ok: true,
          statusCode: 200,
          latencyMs: 55 + (i % 40),
          dnsMs: 3,
          connectMs: 8,
          tlsMs: 12,
          ttfbMs: 30,
          error: null,
        });
        writeLatencies.push(performance.now() - t0);
      }
      const burstTotalMs = performance.now() - burstT0;

      // 2. listMonitors(orgId, projectId) — legacy flat array & opt-in paginated (with/without spark)
      const listRes = await timeIterations(() => db.repo.listMonitors(orgId, projectId), 2, 10);
      const listPageSparkRes = await timeIterations(
        () => db.repo.listMonitorsPage(orgId, projectId, { limit: 50, includeSpark: true }),
        2,
        12,
      );
      const listPageNoSparkRes = await timeIterations(
        () => db.repo.listMonitorsPage(orgId, projectId, { limit: 50, includeSpark: false }),
        2,
        12,
      );

      // 3. monitorDetail(monitorId)
      const detailRes = await timeIterations(() => db.repo.monitorDetail(state.monitorIds[0]), 3, 15);

      // 4. statusBoard(page) with showLatency: true
      const boardRes = await timeIterations(() => db.repo.statusBoard(page), 2, 12);

      results.push({
        monitors: scale,
        checkRows: scale * CHECKS_PER_MONITOR + writeCount,
        statusComponents: state.statusCompCount,
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        beginRunsBatch25: beginBatchRes,
        recordCheckBurst: {
          writes: writeCount,
          totalMs: Number(burstTotalMs.toFixed(2)),
          opsPerSec: Number(((writeCount / burstTotalMs) * 1000).toFixed(1)),
          ...stats(writeLatencies),
        },
        listMonitors: {
          returnedRows: listRes.lastResult.length,
          sparkSampleCount: listRes.lastResult[0]?.spark?.length ?? 0,
          ...(({ lastResult: _lr, ...s }) => s)(listRes),
        },
        listMonitorsPage50WithSpark: {
          returnedRows: listPageSparkRes.lastResult.items.length,
          total: listPageSparkRes.lastResult.total,
          ...(({ lastResult: _lr, ...s }) => s)(listPageSparkRes),
        },
        listMonitorsPage50NoSpark: {
          returnedRows: listPageNoSparkRes.lastResult.items.length,
          total: listPageNoSparkRes.lastResult.total,
          ...(({ lastResult: _lr, ...s }) => s)(listPageNoSparkRes),
        },
        monitorDetail: (({ lastResult: _lr, ...s }) => s)(detailRes),
        statusBoard: {
          components: boardRes.lastResult.components.length,
          ...(({ lastResult: _lr, ...s }) => s)(boardRes),
        },
      });

      if (scale === SCALES[SCALES.length - 1]) {
        const dayIso = new Date(Date.now() - 864e5).toISOString();
        const planRows = async (sqlText, params) =>
          (await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sqlText}`, params))
            .map((r) => r["QUERY PLAN"])
            .join("\n");

        explains.listMonitorsSparklineRowNum = await planRows(
          `select monitor_id, json_agg(latency_ms order by rn desc) as spark from (
             select r.monitor_id, r.latency_ms, row_number() over (partition by r.monitor_id order by r.checked_at desc) rn
             from check_result r join monitor m on m.id = r.monitor_id
             where m.organization_id = $1 and m.project_id = $2::uuid and r.checked_at >= $3::timestamptz
           ) x where rn <= 30 group by monitor_id`,
          [orgId, projectId, dayIso],
        );
        explains.listMonitorsSparklineLateral = await planRows(
          `select m.id as monitor_id, s.spark
           from monitor m
           cross join lateral (
             select json_agg(r.latency_ms order by r.checked_at asc, r.id asc) as spark
             from (
               select id, checked_at, latency_ms from check_result
               where monitor_id = m.id and checked_at >= $3::timestamptz
               order by checked_at desc, id desc limit 30
             ) r
           ) s
           where m.organization_id = $1 and m.project_id = $2::uuid and s.spark is not null`,
          [orgId, projectId, dayIso],
        );
        explains.monitorDetailPercentiles = await planRows(
          `select
             round((percentile_cont(0.5) within group (order by latency_ms))::numeric)::int as p50,
             round((percentile_cont(0.95) within group (order by latency_ms))::numeric)::int as p95,
             round((percentile_cont(0.99) within group (order by latency_ms))::numeric)::int as p99
           from check_result where monitor_id = $1::uuid and checked_at >= $2::timestamptz and latency_ms is not null`,
          [state.monitorIds[0], dayIso],
        );
        explains.statusBoardLatency = await planRows(
          `select spc.monitor_id, agg.avg_ms, agg.p95_ms
           from status_page_component spc
           cross join lateral (
             select
               round(avg(cr.latency_ms))::int as avg_ms,
               round((percentile_cont(0.95) within group (order by cr.latency_ms))::numeric)::int as p95_ms
             from check_result cr
             where cr.monitor_id = spc.monitor_id
               and cr.checked_at >= $2::timestamptz
               and cr.latency_ms is not null
           ) agg
           where spc.status_page_id = $1::uuid and spc.visible = true`,
          [statusPageId, dayIso],
        );

        // 5. Bounded purgeExpired benchmark on 5,000 expired check_result + 5,000 expired check_rollup_5m rows + relation sizes
        const expiredTargetIds = `{${state.monitorIds.slice(0, 100).join(",")}}`;
        await db.query(
          `INSERT INTO check_result (monitor_id, region, ok, status_code, latency_ms, checked_at)
           SELECT m_id, 'auto', true, 200, 42, NOW() - INTERVAL '45 days' - (gs * INTERVAL '1 second')
           FROM unnest($1::uuid[]) AS m_id CROSS JOIN generate_series(1, 50) AS gs`,
          [expiredTargetIds],
        );
        await db.query(
          `INSERT INTO check_rollup_5m (monitor_id, bucket, total, ok, latency_sum, latency_n)
           SELECT m_id, date_trunc('hour', NOW()) - INTERVAL '10 days' - (gs * INTERVAL '5 minutes'), 1, 1, 42, 1
           FROM unnest($1::uuid[]) AS m_id CROSS JOIN generate_series(1, 50) AS gs
           ON CONFLICT (monitor_id, bucket) DO NOTHING`,
          [expiredTargetIds],
        );
        const purgeT0 = performance.now();
        await db.repo.purgeExpired();
        const purgeMs = Number((performance.now() - purgeT0).toFixed(2));
        const sizeRows = await db.query(`
          SELECT relname AS table_name,
                 pg_total_relation_size(c.oid)::bigint AS total_bytes,
                 pg_size_pretty(pg_total_relation_size(c.oid)) AS total_pretty
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND relname IN ('monitor', 'monitor_observation', 'check_result', 'check_rollup_5m', 'check_rollup', 'incident', 'alert_delivery')
          ORDER BY pg_total_relation_size(c.oid) DESC`);
        extraStats = {
          purgeExpiredMs: purgeMs,
          tableSizes: sizeRows,
          rssMbAtEnd: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        };
      }
    }

    const payload = { generatedAt: new Date().toISOString(), scales: results, ...extraStats, explains };
    if (process.env.BENCH_JSON_OUT) {
      writeFileSync(process.env.BENCH_JSON_OUT, JSON.stringify(payload, null, 2));
    }
    console.log("BENCH_RESULT_JSON=" + JSON.stringify({ generatedAt: payload.generatedAt, scales: payload.scales, ...extraStats }));
    for (const [k, v] of Object.entries(explains)) {
      console.log(`\n--- EXPLAIN ${k} ---\n${v}`);
    }
  } finally {
    await db.close(3);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
