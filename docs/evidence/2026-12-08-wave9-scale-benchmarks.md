# Wave 9 Scale & PostgreSQL Benchmarks (2026-12-08)

Verified locally on PostgreSQL **17.7** (`initdb` + `pg_ctl` disposable instance with default `fsync=on` and `synchronous_commit=on`) using [`scripts/benchmark-montral.mjs`](../../scripts/benchmark-montral.mjs) at `BENCH_SCALES=100,1000,10000` and `BENCH_CHECKS_PER_MONITOR=24`.

## 1. What Changed in Wave 9

- **Schema & Indexes (`0076_scale_indexes_and_rollups.sql`)**:
  - Added `check_rollup_5m` (5-minute resolution rollups for short-window SLO burn-rate calculations and 7-day retention).
  - Added partial index `monitor_due_active_idx` (`next_check_at WHERE paused = false`), functional keyset index `monitor_org_proj_lower_name_idx` (`organization_id, project_id, lower(name), id`), `check_rollup_bucket_idx`, `incident_resolved_at_idx`, `alert_delivery_created_at_idx`, `rate_limit_window_start_idx`, and BRIN time-series indexes (`check_result_checked_at_brin`, `monitor_observation_observed_at_brin`).
- **Write Consolidation (`packages/db-pg/src/repo.ts`, `packages/db-pg/src/coverage.ts`)**:
  - Collapsed `recordCheck` and `recordRegionResults` raw check inserts plus 1h (`check_rollup`) and 5m (`check_rollup_5m`) upserts into single-statement CTEs.
  - Collapsed `observationClockAndLatest` clock read, tail read, and future-clock repair into one query while preserving `check_result` / `monitor_observation` parity.
  - Collapsed `recordRecoveryProgress` into a single conditional-update/fallback CTE.
  - Batched multi-monitor lease acquisition in `beginRuns` into one `UPDATE ... FROM (VALUES ...)` statement (falling back cleanly for legacy generationless tokens).
  - Rewrote `purgeExpired()` to execute bounded `ctid` `LIMIT 5000` batches guarded by `pg_try_advisory_xact_lock`.
- **Two-Step Keyset Monitor Pagination (`GET /api/monitors` + `listMonitorsPage`)**:
  - Default `GET /api/monitors` preserves the flat `MonitorListItem[]` array.
  - Opt-in query parameters (`limit`, `cursor`, `q`, `status`, `tag`, `includeSpark`) fetch the top `limit + 1` monitor slice using `monitor_org_proj_lower_name_idx` first, then compute 24h rollups and 30-point LATERAL sparklines only for the visible page.
- **Process Role Split (`apps/api/src/runtime-role.ts`, `server.ts`)**:
  - Added `MONTRAL_ROLE=all|api|worker`, `CHECK_QUEUE_CONCURRENCY`, and `CHECK_QUEUE_CAPACITY`.

## 2. Benchmark Results (Durable PG 17.7, `2026-12-08T03:15:58.491Z`)

| Monitors | Check Rows | Batch `beginRuns(25)` p50 / p95 (ms) | `recordCheck` Burst ops/s (p50 / p95 ms) | Unpaginated `listMonitors` p50 / p95 (ms) | Paginated `limit=50` + Spark p50 / p95 (ms) | Paginated `limit=50` No Spark p50 / p95 (ms) | `monitorDetail` p50 / p95 (ms) | `statusBoard(100)` p50 / p95 (ms) | RSS (MB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 2,550 | 6.31 / 7.57 | 303.2 (2.93 / 4.38) | 27.78 / 47.91 | 20.76 / 26.58 | 15.48 / 25.40 | 13.32 / 37.80 | 48.59 / 65.68 | 253 |
| 1,000 | 24,150 | 9.98 / 46.03 | 216.7 (3.25 / 9.74) | 332.09 / 768.81 | 29.56 / 38.12 | 16.14 / 36.06 | 14.98 / 23.30 | 85.55 / 106.56 | 269 |
| 10,000 | 240,150 | 5.81 / 46.08 | 255.9 (3.45 / 7.02) | 2,382.35 / 3,787.68 | **11.57 / 15.87** | **9.18 / 11.65** | 4.24 / 5.75 | 132.18 / 243.62 | 596 |

- **Benchmark finding resolved before PR**: Initial 10k run of `listMonitorsPage` joined `check_rollup` across all 10,000 monitors before sorting and slicing `LIMIT 51` (`p50 = 1,808.95 ms` with spark, `1,817.27 ms` without spark). Refactoring `listMonitorsPage` to select `limit + 1` monitors first via `monitor_org_proj_lower_name_idx` dropped 10k-scale p50 to **11.57 ms** (156x faster) with spark and **9.18 ms** (198x faster) without spark.
- **Bounded purge (`purgeExpiredMs`)**: Deleting 5,000 expired `check_result` rows (>45d) plus 5,000 expired `check_rollup_5m` rows (>10d) completed in **543.41 ms**.
- **Relation Sizes at 10,000 Monitors (`240,150` check rows, end RSS 597 MB)**:
  - `check_result`: `47 MB` (`49,479,680` bytes)
  - `check_rollup`: `31 MB` (`32,530,432` bytes)
  - `monitor`: `6,312 kB` (`6,463,488` bytes)
  - `check_rollup_5m`: `848 kB` (`868,352` bytes)
  - `monitor_observation`: `72 kB`, `alert_delivery`: `72 kB`, `incident`: `56 kB`

## 3. Verification Summary

- `pnpm -r typecheck`: PASS (`7/8` workspace projects, `0` Astro/TypeScript errors).
- `@montral/db-pg`: `11/11` test files, `136/136` tests PASS on PostgreSQL 17.7 (`0000..0076` applied cleanly).
- Targeted `@montral/api`: `7/7` test files, `82/82` tests PASS (`wave9-scale-and-pagination.e2e.test.ts`, `wave4-query-optimization.e2e.test.ts`, `queue-replay.e2e.test.ts`, `scheduler.test.ts`, `guards/migrations.test.ts`, `guards/migration-order.test.ts`, `guards/env-docs.test.ts`).
- `node scripts/gen-migrations.mjs --check`: `embedded migrations are in sync (77)`.
- `python scripts/verify_sources.py`: `MONTRAL_SOURCE_ONLY_PASS`.
- `node scripts/verify-secret-scanner.mjs`: `SECRET_SCAN_GATE_PASS` (`matches=22`, `unexpected=0`, `stale=0`).
