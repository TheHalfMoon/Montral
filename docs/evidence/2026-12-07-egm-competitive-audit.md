# Google EGM Competitive & Architectural Comparison (`main@0cc80fa`)

**Date:** 2026-12-07
**Reviewed baseline:** `TheHalfMoon/Montral` at exact commit `0cc80fac82a4ddf8d390483c4d03a38d3a117ab0` (`MIT` license, `1,129` tracked files, `72` PostgreSQL migrations)
**Method:** Direct codebase inspection at `0cc80fa` paired with Google EGM architectural & license compatibility evaluation against primary-source monitoring, observability, incident-response, status-page, and webhook platforms.

---

## 1. Donor Source Provenance & Architectural Baseline

At `0cc80fa`, Montral maintains a unified application source tree under `apps/`, `packages/`, `scripts/`, and `terraform-provider-montral/` with zero duplicate `vendor/` archives (enforced in CI by `scripts/verify_sources.py` and `scripts/verify-active-branding.sh`; `docs/SOURCES.md`).

- **Single runtime & zero external service bloat:** Community requires only **Node 24 + PostgreSQL 17/18** (+ optional isolated Chromium `browser-runner` container and optional SQLite-backed edge `apps/probe`). No Kafka, Redis/Valkey, ClickHouse, or Tinybird runtime is required.
- **License boundary:** Core repository is **MIT** (`LICENSE`); bundled web font assets under `apps/web/public/fonts/` preserve `OFL-1.1` (`OFL-*.txt`). Any new library or reused pattern **must** preserve MIT / Apache-2.0 / BSD compatibility and **must not** introduce copyleft (`GPL`/`AGPL`/`LGPL`) or source-available (`SSPL`/`TSL`/`BUSL`/custom) runtime dependencies.

---

## 2. Technical Comparison Against Leading Open-Source Platforms

| Platform | License | Core Stack | Where It Technically Beats Montral (`0cc80fa`) | Reusable Design vs. Architectural Anti-Pattern |
|---|---|---|---|---|
| **OpenStatus** (`openstatusHQ/openstatus`) | **AGPL-3.0** | Next.js + Hono + Go probes + Turso (libSQL)/Drizzle + Tinybird | **p50/p95/p99 latency percentiles**, status-page **Atom feeds** + webhook subscribers, **self-service workspace export/deletion**. | **No code copy** (`AGPL-3.0`); avoid adding Tinybird/ClickHouse to Community core — compute percentiles cleanly in PostgreSQL. |
| **Uptime Kuma** (`louislam/uptime-kuma`) | **MIT** | Node.js + SQLite (v2 adds MariaDB) | Native Prometheus `/metrics`, broad channel breadth, parent/group alert suppression. | **Avoid server SQLite** (`SQLITE_BUSY` & unbounded heartbeat file bloat). Keep PostgreSQL 17/18 for server state; retain SQLite strictly on offline edge probes (`apps/probe`). |
| **Gatus** (`TwiN/gatus`) | **Apache-2.0** | Go binary + YAML | Multi-clause condition expressions, response-time/cert thresholds, Prometheus `/metrics`. | Reference header/redirect/latency UX patterns cleanly in native TS/Drizzle; Go binary is outside Node runtime. |
| **Checkmate** (`bluewave-labs/Checkmate`) | **AGPL-3.0** | Node + MongoDB + Go host agent | Host agent OS metrics (`CPU/RAM/disk/Docker`). | **No code copy** (`AGPL-3.0`) and no MongoDB/host-agent sprawl in v0.1.0 synthetic/incident scope. |
| **OneUptime** (`OneUptime/oneuptime`) | **Apache-2.0** core + proprietary `ee/` | Microservices + PG + ClickHouse + Valkey | Native OTLP ingestion and full-stack telemetry correlation. | **Avoid microservices/multi-DB bloat** that inflates minimal self-hosting requirements above 8–16 GB RAM. |
| **Cachet** (`cachethq/cachet`) | **BSD-3-Clause** (v2.x) / Custom (`v3.x`) | PHP (Laravel) | Hierarchical component groups, per-component subscribers. | Avoid `v3.x` non-OSI custom license; component groups already map cleanly in Montral's Drizzle schema (`group_name`). |
| **Statping-ng** (`statping-ng/statping-ng`) | **GPL-3.0** | Go binary | Lightweight `/metrics` and status summary UX. | **Strict no-copy** (`GPL-3.0` contamination risk). |
| **Upptime** (`upptime/upptime`) | **MIT** (code) / **ODbL** (data) | GitHub Actions + Git DB | Zero-server static badge simplicity. | Git commit storage does not scale to 60s synthetic checks; Montral's PostgreSQL + SVG badge/embed model avoids this trap. |
| **Prometheus Blackbox Exporter** | **Apache-2.0** | Go | **HTTP phase timing breakdown** (`dns`, `connect`, `tls`, `processing`, `transfer`) & explicit **redirect validation**. | Implement native Node 24 phase timing hooks directly inside Montral's SSRF-guarded `netguard` probe flow. |
| **Healthchecks** (`healthchecks/healthchecks`) | **BSD-3-Clause** | Python / Django + PG/SQLite | Cron schedule semantics (`Period` vs `Grace Time`), failure payload context. | Maps cleanly onto Montral's `heartbeat` + `graceSec` schema without Python/Django runtime overhead. |
| **Alertmanager** & **Grafana SLO** | **Apache-2.0** (Alertmanager) / **AGPL-3.0** (Grafana) | Go / Mimir / Loki | Multi-window **SLO burn-rate math**, alert **inhibition** (`dependsOnMonitorId`), **deduplication**, **silences** (`maintenance_window`). | Keep inhibition/burn-rate math natively inside PostgreSQL/Node rather than adding external Alertmanager/Mimir daemons (and zero AGPL copy from Grafana). |
| **Svix / Standard Webhooks** & **Hookdeck** | **MIT** (`standardwebhooks`) / **Apache-2.0** (`outpost`) | Rust+PG+Redis / Go+queues | **Standard Webhooks HMAC signing** (`webhook-id`, `webhook-timestamp`, `webhook-signature`), **dual-secret overlap rotation**, **dead-letter queue + redrive**. | **Adopt protocol natively** in Montral's PostgreSQL transactional `alert_delivery` outbox (~50 LOC Node `crypto`); do not embed Rust/Redis or Go/MQ daemons. |

---

## 3. Verified Code-Level Capability & Gap Audit (`0cc80fa`)

Cross-checked directly against `apps/api/src/`, `apps/web/src/`, `packages/db-pg/src/`, `packages/repo/src/`, `apps/probe/src/`, `scripts/`, and `.github/workflows/`:

1. **Latency Percentiles & SLO Reporting (`PARTIAL` -> `MISSING`):**
   - `packages/db-pg/src/repo.ts` (`monitorDetail`) computes **only `p95`** over 24h; `p50` and `p99` are missing.
   - `packages/repo/src/index.ts` and `apps/api/src/mcp.ts` (`get_monitor_time_coverage`, backed by `packages/db-pg/src/coverage.ts`) explicitly note coverage is *"not exact outage duration or an SLA"*. Zero SLO targets, error-budget tracking, burn rates, or SLA export endpoints exist.
2. **Public Status-Page Latency Display (`BUG` / `PARTIAL`):**
   - `status_page.show_latency` exists in `domain-schema.ts`, API routes, and `StatusPages.tsx` preview, **but** `repo.statusBoard()` does not query/return component latency and `apps/web/src/pages/status/[slug].astro` does not render latency publicly.
3. **HTTP Phase Timings, Header Assertions & Redirect Limits (`PARTIAL`):**
   - `checker.ts` / `http-request.ts` records aggregate `latencyMs` only (missing `dnsMs`, `connectMs`, `tlsMs`, `ttfbMs`), lacks response-header assertions (`expectedHeaderName` / `expectedHeaderValue`) beyond `Location` for 3xx, and `apps/api/src/netguard.ts` hardcodes `MAX_REDIRECTS = 5` instead of monitor-level `maxRedirects`.
4. **Outbound Alert Webhook Security & Reliability (`PARTIAL` -> `MISSING`):**
   - Outbound generic `webhook` channels send unsigned POSTs with no HMAC secret or dual-secret rotation (`POST /api/channels/:id/rotate-secret` missing), no inbound inbox token rotation (`POST /api/hooks/inboxes/:id/rotate-token` missing), fixed `60s`/`300s` retries instead of exponential backoff with jitter, and **no dead-letter tracking or manual outbound replay** (`POST /api/alert-log/:id/replay` missing).
5. **Status Page Atom Feed (`PARTIAL`):**
   - Supports RSS 2.0 (`/rss.xml`), ICS, JSON, SVG, and `llms.txt`; **RFC 4287 `/atom.xml` is missing**.
6. **API Docs, `#158` Privacy Controls & Supply-Chain Artifacts (`PARTIAL` -> `MISSING`):**
   - `GET /api/openapi.json` (OpenAPI 3.1) is missing (`apps/web/src/pages/docs/api.astro` is hand-authored).
   - `GET /api/me/export` covers user/session/org membership only; **no full workspace data export** (`GET /api/workspace/export`) and **no configurable `incidentRetentionDays`** exist for `#158` technical data governance.
   - `THIRD-PARTY-NOTICES.md`, automated license-denylist verification (`verify-licenses.mjs`), CycloneDX SBOM generation, SHA-256 release manifests, and an isolated clean-install Community `v0.1.0` journey test are missing.

---

## 4. Source-Reuse & Action Plan (Waves 0–7)

| Wave | Scope | License / Implementation Strategy |
|---|---|---|
| **Wave 0** | `docs/PRODUCT.md`, EGM competitive audit (`2026-12-07-egm-competitive-audit.md`), `GAP-MATRIX.md` sync | Documentation grounded in `0cc80fa` |
| **Wave 1 (`0072`)** | `p50/p95/p99` SQL percentiles, SLA/SLO error-budget engine + CSV/JSON export, HTTP phase timings (`dns/connect/tls/ttfb`), response header & `maxRedirects` assertions, public `showLatency` fix | Native PostgreSQL 17/18 + Node 24 (`netguard`-compatible, zero new runtime deps) |
| **Wave 2 (`0073`)** | Standard Webhooks HMAC signing + dual-secret overlap rotation, inbound inbox token rotation, exponential backoff + DLQ + manual outbound replay, RFC 4287 `/atom.xml` feed | Native Node `crypto` + Drizzle/PG transactional outbox (MIT-compatible Standard Webhooks headers) |
| **Wave 3 (`0074`)** | OpenAPI 3.1 (`GET /api/openapi.json`), `GET /api/workspace/export`, configurable `incidentRetentionDays` pruning, `#169` forensics, `#168` Safari `--dry-run` test kit, `#158` `PRIVACY-CONTROLS.md`, minimal `main` GitHub Ruleset proposal | Native Hono/Drizzle/Astro + Python stdlib `unittest` (keeps `#169`/`#168`/`#158` open; no repo setting changes) |
| **Wave 4** | Local reproducible benchmark suite (`scripts/benchmark-montral.mjs`) + `EXPLAIN ANALYZE` bottleneck optimization | Native Node 24 + PostgreSQL 17.7 |
| **Wave 5** | Comprehensive application-level negative security test expansion & assessment report | PG 17.7 + Vitest + Gitleaks + `pnpm audit` + Alibaba `ocr` |
| **Wave 6** | Real live browser UX inspection (desktop/mobile, light/dark) & targeted polish | Real Chromium session + `@axe-core/playwright` + Vitest |
| **Wave 7** | `verify-licenses.mjs`, `THIRD-PARTY-NOTICES.md`, CycloneDX SBOM, SHA-256 manifests, `SELF-HOST-INSTALL.md` + `examples/`, isolated v0.1.0 install->fail->alert->status->restart->restore drill, Cloud/BYOC checks, final `RELEASE-GATES.md`/`FINAL-REPORT.md`/`TASK-LEDGER.md` | Pure Node/Python stdlib build scripts (zero copyleft dependencies, Community `HOLD` / Cloud `NO-GO` / BYOC `NO-GO` until owner authorization) |
