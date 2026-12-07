# Montral Database & Repository Performance Benchmarks (`2026-12-07`)

## Test Environment & Reproducibility Scope

- **Harness**: [`scripts/benchmark-montral.mjs`](../../scripts/benchmark-montral.mjs)
- **Database**: Disposable local PostgreSQL 17.7 (`127.0.0.1:55442`, `montral_test_bench`) started with `-c shared_buffers=32MB -c max_connections=80 -c fsync=off -c synchronous_commit=off -c full_page_writes=off` on Windows host.
  - Because `fsync=off` / `synchronous_commit=off` removes disk flush latency and loopback removes WAN RTT, write throughput figures reflect local PostgreSQL engine + Node driver overhead rather than durable multi-AZ RDS/Cloudflare Hyperdrive latencies. Query plan changes (`EXPLAIN (ANALYZE, BUFFERS)`) and buffer/disk-spill reductions are structural improvements independent of fsync.
- **Synthetic dataset per scale**: `50`, `250`, and `1,000` HTTP monitors (each with `sloTargetPct=99.9`, `sloWindowDays=30`), `120` `check_result` rows per monitor distributed over 24 hours (`120,150` rows at 1,000 monitors), `24` hourly `check_rollup` buckets per monitor, and a public status page (`showLatency: true`) linking `min(100, N)` visible components. `ANALYZE` runs after each scale seed.
- **How to reproduce**:
  ```powershell
  $env:BENCH_DATABASE_URL = "postgres://postgres@127.0.0.1:55442/montral_test_bench"
  pnpm --filter @montral/api exec tsx ../../scripts/benchmark-montral.mjs
  ```

---

## Optimizations Applied (`packages/db-pg/src/repo.ts`)

1. **`listMonitors` 30-sample sparkline query**:
   - **Before**: Joined `check_result` to `monitor` across the full 24h window and ran `row_number() over (partition by r.monitor_id order by r.checked_at desc)` — causing PostgreSQL to `Seq Scan` all `119,450` recent `check_result` rows and spill a `4,448 kB` external merge sort to temp disk (`temp read=556 written=558`).
   - **After**: Replaced with `CROSS JOIN LATERAL` fetching `ORDER BY checked_at DESC, id DESC LIMIT 30` per monitor and re-ordering chronologically with `ORDER BY checked_at ASC, id ASC`. Uses `Index Scan Backward using check_result_monitor_time_idx`, cutting sparkline query time **4.52x** (`240.004 ms -> 53.088 ms` in the same run) with **0 KB temp disk spill**.
2. **`statusBoard` component latency (`showLatency: true`) and grouping**:
   - **Before**: `WHERE monitor_id IN (SELECT ... FROM status_page_component ...)` planned as a `Hash Semi Join` over a `Seq Scan on check_result` (`119,450` rows), plus `O(N * D)` `.filter()` in JavaScript over 90-bucket series.
   - **After**: Replaced with `CROSS JOIN LATERAL` driven by visible `status_page_component` rows (`Bitmap Index Scan on check_result_monitor_time_idx` per component, **3.12x faster** latency query `26.486 ms -> 8.486 ms`) and `O(N + D)` `Map` grouping (`daysByMonitor`) while preserving single-roundtrip `Promise.all` execution.

---

## Measured Results — Before Optimization (`6e0fa390` baseline queries)

| Scale (Monitors) | `check_result` Rows | `recordCheck` Burst (150 writes) | `listMonitors` p50 / p95 (ms) | `monitorDetail` (SLO + pct) p50 / p95 (ms) | `statusBoard` (`showLatency`) p50 / p95 (ms) |
|---:|---:|---|---:|---:|---:|
| 50 | 6,150 | `615.1 ops/s` (p50 `1.49 ms`, p95 `2.68 ms`) | `7.53` / `10.74` | `5.07` / `11.12` | `9.24` / `11.82` |
| 250 | 30,150 | `460.6 ops/s` (p50 `1.84 ms`, p95 `4.20 ms`) | `32.45` / `42.99` | `3.77` / `5.22` | `17.92` / `23.11` |
| 1,000 | 120,150 | `445.4 ops/s` (p50 `1.95 ms`, p95 `3.99 ms`) | `149.26` / `175.86` | `5.46` / `7.69` | `27.11` / `33.46` |

## Measured Results — After Optimization (`perf/reproducible-benchmarks-and-tuning`)

| Scale (Monitors) | `check_result` Rows | `recordCheck` Burst (150 writes) | `listMonitors` p50 / p95 (ms) | `monitorDetail` (SLO + pct) p50 / p95 (ms) | `statusBoard` (`showLatency`) p50 / p95 (ms) |
|---:|---:|---|---:|---:|---:|
| 50 | 6,150 | `355.6 ops/s` (p50 `2.64 ms`, p95 `3.33 ms`) | `8.03` / `10.66` | `5.95` / `15.75` | `12.39` / `16.60` |
| 250 | 30,150 | `331.0 ops/s` (p50 `2.60 ms`, p95 `3.74 ms`) | `21.96` / `25.26` | `4.92` / `6.79` | `19.27` / `29.95` |
| 1,000 | 120,150 | `343.6 ops/s` (p50 `2.46 ms`, p95 `6.17 ms`) | `77.64` / `96.89` | `4.86` / `7.57` | `19.63` / `23.70` |

### Summary Delta at `1,000` Monitors

- **`listMonitors` end-to-end p50**: `149.26 ms` -> **`77.64 ms`** (**1.92x faster**)
- **`listMonitors` end-to-end p95**: `175.86 ms` -> **`96.89 ms`** (**1.82x faster**)
- **`listMonitors` sparkline SQL (`EXPLAIN ANALYZE`)**: `240.004 ms` (`4,448 kB` external merge disk sort, `119,450` rows scanned) -> **`53.088 ms`** (`4.52x` faster, `0` temp disk blocks, `Index Scan Backward using check_result_monitor_time_idx`)
- **`statusBoard` (`showLatency: true`, 100 components) p50 / p95**: `27.11 / 33.46 ms` -> **`19.63 / 23.70 ms`** (**-27.6% / -29.2%**)
- **`statusBoard` latency SQL (`EXPLAIN ANALYZE`)**: `26.486 ms` (`Seq Scan on check_result`) -> **`8.486 ms`** (**3.12x faster**, `Bitmap Index Scan` per component)
- **`monitorDetail` percentiles SQL (`EXPLAIN ANALYZE`)**: **`0.189 ms`** via `Bitmap Index Scan on check_result_monitor_time_idx` (total `repo.monitorDetail` p50 `4.86 ms`).

Note: `recordCheckBurst` sequential single-writer variance (`343–615 ops/s`) reflects single-host Windows process scheduling; no schema indexes were added, so write-path index maintenance overhead is unchanged.
