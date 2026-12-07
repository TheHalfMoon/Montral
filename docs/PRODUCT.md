# Montral Product Specification

**Repository baseline:** `TheHalfMoon/Montral` at `main@0cc80fac82a4ddf8d390483c4d03a38d3a117ab0` (MIT License)
**Companion documents:** [Competitive EGM Technical Audit (2026-12-07)](evidence/2026-12-07-egm-competitive-audit.md), [Gap Matrix](GAP-MATRIX.md), [Release Gates](RELEASE-GATES.md), [Task Ledger](TASK-LEDGER.md), [Architecture](ARCHITECTURE.md), [Release-Readiness Report](FINAL-REPORT.md).

---

## 1. Mission & Product Editions

Montral is an independent, self-hostable and multi-tenant infrastructure monitoring, uptime monitoring, incident management, status page, webhook inspection, and reliability platform maintained under The Halfmoon Company (`MIT` license).

| Edition | Primary Audience | Runtime & Infrastructure Model | Release Posture (`0cc80fa`) |
|---|---|---|---|
| **Montral Community** | Individual developers & self-hosting teams | Docker Compose or native Node 24 + PostgreSQL 17/18 + optional isolated Chromium `browser-runner`; zero mandatory paid APIs or cloud dependencies; unmetered | **HOLD** — CI qualified (`12/12` push), pending v0.1.0 distribution bundle, `#169`, `#168`, branch rulesets, external assessment, and `GREEN LIGHT MONTRAL` |
| **Montral Cloud** | Teams & SaaS customers | Multi-tenant SaaS slice with operator MFA console (`/app/operator`), workspace suspension, catalog-driven metering (`credits`, `emails`, `webhookEvents`, `browserSeconds`), sandbox billing, and managed edge probes | **NO-GO** — engineering slices qualified in CI/sandbox; missing live merchant/email/APNs, deployed probe fleet, `#158` legal approval, external pentest, support org, and `GREEN LIGHT MONTRAL` |
| **Enterprise BYOC** | Security-sensitive organizations | Reference `docker-compose.byoc.yml` `--internal` no-egress deployment against customer-owned PostgreSQL; operator plane pinned empty (`MONTRAL_OPERATOR_USER_IDS=""`) | **NO-GO** — reference overlay qualified in CI; pending customer contract/DPA (`#158`), third-party pentest, commercial support org, and `GREEN LIGHT MONTRAL` |

---

## 2. Core System Architecture

| Layer | Technology & Paths at `0cc80fa` |
|---|---|
| **Backend API & Scheduler** | Node 24 + Hono + TypeScript (`apps/api/src/`) |
| **Web UI & Public Status Pages** | Astro 5 + React + TypeScript (`apps/web/src/`) |
| **Database & Schema** | PostgreSQL 17 / 18 via Drizzle ORM, `72` SQL migrations (`0000`–`0071` in `packages/db-pg/`), shared repository interface (`packages/repo/`) |
| **Isolated Browser Runner** | Dedicated hardened Chromium microservice (`browser-runner` in `Dockerfile` / `docker-compose.browser.yml`), zero DB credentials, signed check protocol |
| **Managed & Edge Probes** | `apps/probe/` (Node runtime + SQLite `schema_version = 2` encrypted local credential store + signed protocol v2 + outbox revocation sync) |
| **Automation Interfaces** | REST API (`apps/api/src/routes/`), Model Context Protocol (`POST /api/mcp`, discovery `/.well-known/mcp.json`, OAuth 2.1 + PKCE in `apps/api/src/mcp.ts` + `packages/mcp-rest/`), and Terraform provider (`terraform-provider-montral/`, Go 1.27) |

---

## 3. Implemented Product Scope vs. Engineering Roadmap (`0cc80fa`)

### 3.1 Monitoring & Synthetic Checks
- **Implemented (`0cc80fa`):**
  - **12 monitor types (`monitorType` enum):** `http`, `tcp`, `dns` (DoH: `A|AAAA|CNAME|MX|TXT|NS`), `certificate` (TLS expiry warn days, Node runtime), `ping` (ICMP, Node runtime), `heartbeat` (`/api/heartbeat/:token`, configurable `graceSec`), `websocket`, `domain` (RDAP/IANA expiry), `postgres`, `mysql`, `redis`, and `browser` (declarative multi-step Playwright journeys + isolated page scripts).
  - **Assertions & failure policy:** HTTP status (`expectedStatus`), `expectedLocation` for 3xx redirects (`follow: false`), body `keyword` (`contains|absent`), single `jsonPath` assertion (`equals|contains|exists`, 1 MB body cap), per-check `timeoutMs`, degraded latency threshold (`slowThresholdMs` + `slowAlertAfter` minor incidents), multi-tick `failureThreshold` / `recoveryThreshold`, recurring `maintenance_window`, single-parent `dependsOnMonitorId` suppression (depth <= 10), and regional quorum voting (`minRegionsFailing`, multi-region for `http|tcp|websocket`).
  - **History:** 24h `p95` latency (`monitorDetail`), 24h/7d/90d availability rollups (`check_result`, `check_rollup`, `monitor_observation`), `GET /api/monitors/:id/time-coverage`.
- **Planned / Remaining Gaps (`0cc80fa` -> `v0.1.0+`):**
  - `p50` & `p99` percentiles alongside `p95`.
  - SLA/SLO targets, error-budget tracking, burn-rate indicators, and CSV/JSON SLO compliance export.
  - HTTP phase breakdown (`dnsMs`, `connectMs`, `tlsMs`, `ttfbMs`), response-header assertions, and configurable `maxRedirects`.
  - Public status-page `showLatency` rendering (`statusBoard()` + `status/[slug].astro` fix).
  - Native PostgreSQL time-series partitioning analysis / query tuning.

### 3.2 Incident Management & On-Call
- **Implemented (`0cc80fa`):**
  - Automatic outage (`major`) & slow latency (`minor`) creation with unique partial index deduplication (`incident_open_auto_idx`), `REOPEN_WINDOW_MS` reopen protection, manual incidents, acknowledgement (`POST /api/incidents/:id/ack`), human resolution (`outageHandledByPerson`), and public/internal `incident_update` timelines.
  - Published markdown `postmortem` + `rootCause` (`PATCH /api/incidents/:id`), two-tier escalation policies (project defaults + reusable monitor-level `escalation_policy` with step repeats), layered timezone-aware on-call rotations + overrides + iCal feeds (`/api/public/oncall/:file`), flapping suppression (`FLAP_WINDOW_MS`), and recovery fanout.

### 3.3 Status Pages
- **Implemented (`0cc80fa`):**
  - Multi-visibility pages (`public`, `members`, `password` with PBKDF2-SHA256 + revocable share links), TXT-verified custom domains with periodic takeover protection, component groups (`status_page_component.group_name`), 90-bucket historical uptime charts, maintenance notices + pre-reminders, double opt-in email subscribers with RFC 8058 one-click unsubscribe, RSS 2.0 (`/rss.xml`), `/maintenance.ics`, `/llms.txt`, SVG badges, Shadow DOM `embed.js`, WCAG 2.1 AA responsive UI (`en` and `zh-Hans`), and strict `no-store` vs `max-age=30` caching.
- **Planned / Remaining Gaps (`0cc80fa` -> `v0.1.0+`):**
  - RFC 4287 Atom feed (`/atom.xml`) and live component latency display when `showLatency` is enabled.

### 3.4 Alerting, Webhooks & Outbound Delivery
- **Implemented (`0cc80fa`):**
  - **14 notification channels:** `email`, `slack`, `telegram`, `webhook`, `pagerduty`, `lark`, `push` (APNs HTTP/2), `discord`, `teams`, `ntfy`, `googlechat`, `mattermost`, `gotify`, `pushover`.
  - Idempotent `dedupe_key` queuing (`alert_delivery`), transactional PostgreSQL workspace suspension fencing (`FOR UPDATE`/`FOR KEY SHARE` + atomic credit refund), redacted error logging (`safeDeliveryReason`), channel/replay rate limiting, and inbound Webhook Inboxes (`montral_hook_inbox`, custom responses, manual SSRF-guarded replay).
- **Planned / Remaining Gaps (`0cc80fa` -> `v0.1.0+`):**
  - Standard Webhooks HMAC-SHA256 signing & zero-downtime dual-secret overlap rotation (`POST /api/channels/:id/rotate-secret`) for generic outbound `webhook` channels, plus inbound inbox token rotation (`POST /api/hooks/inboxes/:id/rotate-token`).
  - Exponential backoff with jitter, dead-letter queue transition (`dead_lettered_at`), and manual outbound delivery replay (`POST /api/alert-log/:id/replay`).

### 3.5 Platform Administration, Governance & Supply Chain
- **Implemented (`0cc80fa`):**
  - Better Auth (email/password, GitHub OAuth, TOTP 2FA with lockout), workspace + instance OIDC SSO + domain verification + SCIM 2.0 `/Users`, project-scoped API keys, append-only `audit_event` (formula-safe CSV/JSONL export), MFA-gated `/app/operator` console, managed probe enrollment/activation/revocation v2, and configurable `checkRetentionDays` & `alertLogRetentionDays` (`1–365`).
- **Planned / Remaining Gaps (`0cc80fa` -> `v0.1.0+`):**
  - Machine-readable OpenAPI 3.1 spec (`GET /api/openapi.json`), workspace data export (`GET /api/workspace/export`), configurable `incidentRetentionDays` (`#158` technical privacy controls).
  - Automated license denylist gate (`verify-licenses.mjs`), `THIRD-PARTY-NOTICES.md`, CycloneDX SBOM, SHA-256 release manifests, and clean-install Community `v0.1.0` qualification.
