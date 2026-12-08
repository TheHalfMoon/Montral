# Montral Capability Matrix, Open Issues & Roadmap (`v0.1.0` -> Full Completion)

**Baseline verified at:** `main@1eb55138ceb1a3b0d4ecc009169159387a538c10` + **Wave 10** (gRPC health checks, multi-assertion engine with ReDoS guard, multi-step `http_chain` transactions, encrypted `probe_credential` OAuth2 + mTLS store, transitive DAG `monitor_dependency` suppression, `DNS_RESOLVER_URL` BYOC DoH resolver, dual-window SLO burn-rate alerting & forecasting).
This matrix classifies actual implemented runtime code and test coverage rather than UI labels alone.

---

## 1. Edition Release Governance

| Edition | Status | Evidence & Remaining Gates |
|---|---|---|
| **Montral Community** | **HOLD** | Self-hosted Node + PostgreSQL 17/18 end-to-end journey, SBOM (`637` components), license audit (`437` npm / `54` Go), SHA-256 checksums, Docker Compose, backup/restore qualified locally (`docs/evidence/2026-12-07-v010-qualification-journey.md`). Awaiting explicit owner `GREEN LIGHT MONTRAL` and disposition of open issues `#169`, `#168`, `#158`. |
| **Montral Cloud** | **NO-GO** | Sandbox metering (`apps/api/src/montral-metering.ts`) and test-mode billing (`apps/api/src/montral-billing.ts`, 13/13 tests PASS) exist; live payment billing (`MONTRAL_BILLING_MODE !== "test"`), production multi-region ingress, legal terms approval (`#158`), and independent third-party penetration testing remain incomplete. |
| **Enterprise BYOC** | **NO-GO** | Isolated Docker no-egress BYOC profile (`docker-compose.byoc.yml`, `scripts/qualify-byoc.sh`) and OIDC/SCIM 2.0 exist; Kubernetes Helm/Kustomize manifests, `*_FILE` secret injection, expanded RBAC (`viewer`/`responder`), Prometheus `/metrics`, encrypted backup tooling, legal/DPA sign-off (`#158`), and third-party security review remain incomplete. |

---

## 2. Outstanding GitHub Issues Disposition (`#169`, `#168`, `#158`)

All three issues remain **OPEN** because each carries genuine non-local external, hardware, or legal verification requirements:

1. **Issue `#169` — Security Visibility, Dependencies & Historical Gitleaks Matches**
   - **Actionable engineering resolved in-repo:** Pinned offline Gitleaks working-tree + post-baseline full-history gate (`scripts/verify-secret-scanner.mjs`, `scripts/verify-secret-history.mjs`), fail-closed production dependency advisory gate (`scripts/verify-dependency-advisories.mjs` — `0` advisories on lockfile), `esbuild` transitive pin, CodeQL remediation triage (`#183`: 11 fixed, 14 source-validated false positives dismissed), and CycloneDX 1.5 SBOM + notices.
   - **Genuine external/owner blocker keeping `#169` OPEN:** `65` historical pre-baseline Gitleaks pattern matches (including an archived `laravel-echo-server.json.example` sample) require repository owner/provider confirmation of non-use or credential rotation; GitHub `main` branch protection / rulesets (`rulesets=0` / `HTTP 404`) and non-provider secret scanning remain owner-configured repository settings; independent third-party penetration testing is still required before production release.
2. **Issue `#168` — Physical Apple Hardware Native Safari Qualification**
   - **Actionable engineering resolved in-repo:** Cross-browser Chromium/WebKit/Firefox Playwright CI (`Montral cross-browser and accessibility`), 16-state desktop/mobile headless Edge review (`docs/evidence/2026-12-07-ui-ux-browser-review.md`), and automated native WebDriver runner (`scripts/qualify-native-safari-landing.py`).
   - **Genuine hardware/host blocker keeping `#168` OPEN:** Physical Apple Mac/iOS hardware is not attached in this Windows workstation environment, and on the remote Mac host Safari's `Develop -> Allow Remote Automation` is an owner-controlled manual toggle that cannot be enabled programmatically. VoiceOver and physical iOS Safari verification also remain physical-hardware tasks.
3. **Issue `#158` — Pre-Launch Hosted Claims, Legal Terms, Privacy & DPA**
   - **Actionable engineering resolved in-repo:** EN/ZH/JA/ES landing CTAs redirected to Community self-host docs, unapproved `/terms` and `/privacy` marked nonoperative with `noindex,nofollow`, placeholder mailboxes removed, engineering data-processing inventory written (`docs/legal/DATA-PROCESSING-INVENTORY.md`), bounded resolved-incident retention (`0074_incident_retention_setting.sql`), and scrubbed workspace export (`GET /api/workspace/export`) implemented.
   - **Genuine external/legal blocker keeping `#158` OPEN:** Published hosted Terms of Service, Privacy Policy, Data Processing Addendum (DPA), legal counsel review, real operator entity/contact identity, and explicit owner `GREEN LIGHT MONTRAL` cannot be substituted by source edits.

---

## 3. Managed Probe & Credential Architecture Status (Post-Wave 8)

| Requirement | Status | Implementation Evidence |
|---|---|---|
| Credential preparation, enrollment & rotation (`<=15m` overlap) | **COMPLETE** | `apps/api/src/managed-probe-credential-prepare.ts`, `managed-probe-enrollment-delivery.ts`, `managed-probe-lifecycle-delivery.ts`, `packages/db-pg/drizzle/0071_managed_probe_credential_lifecycle.sql` |
| Revocation (single version & region decommission) | **COMPLETE** | `apps/api/src/operator.ts` (`POST /managed-probes/:id/.../revoke`), `packages/db-pg/src/repo.ts`, `apps/probe/src/managed-enrollment-receiver.ts`, `apps/probe/src/managed-credential-store.ts` |
| Remote revocation propagation | **COMPLETE** (Node API + HTTPS managed probe; push + outbox retry) | Durable PG outbox `managed_probe_revocation_outbox`, immediate push on revoke, 5m `runMontralMaintenance` retry in `apps/api/src/server.ts`, `apps/probe/src/server.ts` `/revoke` listener via `apps/probe/src/managed-env.ts` |
| Probe-side cache invalidation & API cache eviction | **COMPLETE** | Probe reads SQLite `BEGIN IMMEDIATE` per check with `.fill(0)` zeroing (`managed-credential-store.ts`); API `managedEnvelopeCache` uses singleflight coalescing and evicts immediately on HTTP `401`/`403` (`apps/api/src/probes.ts`) and on activate/revoke/expiry sweep |
| Runtime credential integration | **COMPLETE** | `allAvailableRegions()` and `isRegionAvailable()` unify env `PROBE_REGIONS` and active managed probes (`GET /api/regions`, `POST/PATCH /api/monitors`, `POST /api/monitors/:id/check`, `GET /api/operator/probes`); `apps/probe/src/server.ts` loads `PROBE_MANAGED_STORE_PATH` + TLS + Ed25519 keys via `loadManagedProbeServerConfig` |
| Encrypted credential storage | **COMPLETE** (Managed probes, browser secrets, SSO secrets) / **PARTIAL** (`monitor.headers`/`request_body` & `alert_channel.config` masked on read, plaintext in PG) | Managed probe envelopes use AES-256-GCM + structured AAD + Linux `0700`/`0600` KEK files + KEK rewrap CLI (`scripts/rewrap-probe-credentials.mjs`, migration `0075_managed_probe_kek_rewrap.sql`) |
| Credential expiry & sweeping | **COMPLETE** (optional `expiresAt`) | Enforced on PG reads (`repo.ts`), API dispatch (`probes.ts`), probe SQLite (`managed-credential-store.ts`), 5m background PG sweeper (`expireManagedProbeCredentials` in `server.ts`), 5m SQLite `pruneExpiredCredentials` in `apps/probe/src/server.ts`, and 14-day warning metadata in `GET /api/operator/probes` |
| Audit history | **COMPLETE** | Append-only DB triggers on `managed_probe_registration_event`, `managed_probe_credential_event` (`prepare|verify|activate|retire|revoke|revoke_ack|expire|rewrap`), `managed_probe_enrollment_grant_event`; unified in `GET /api/operator/audit` |
| Tenant isolation | **COMPLETE** (platform-global only) | Gated strictly behind `requireOperator` (session + 2FA <=12h + `MONTRAL_OPERATOR_USER_IDS`, rejects API keys & OAuth tokens); tenant BYOC private outbound-polling agents planned separately |
| Fail-closed behavior | **COMPLETE** | Refuses start/execution/decryption on missing TLS, non-Linux `0700`/`0600` files, expired/revoked state, DB unavailability, or suspended workspace |

---

## 4. Product Feature Matrix (Monitoring, Incidents, Status Pages, Scale, Security)

### Monitoring Engine
| Capability | Status | Planned Wave / Notes |
|---|---|---|
| HTTP / HTTPS (methods, body, headers, redirect, phase timings) | **COMPLETE** | `apps/api/src/checker.ts`, `http-request.ts`, `pinnedfetch.ts` |
| TCP / PostgreSQL / MySQL / Redis / WebSocket | **COMPLETE** | `apps/api/src/checker.ts`, `apps/api/src/websocket.ts` |
| TLS certificate expiry & chain check (Node) | **COMPLETE** | `apps/api/src/certificate.ts` (Node only; unsupported on Workers) |
| Domain RDAP expiry (with IANA cache) | **COMPLETE** | `apps/api/src/domain-expiry.ts` |
| DNS records (A/AAAA/CNAME/MX/TXT/NS) | **COMPLETE** | Configurable `DNS_RESOLVER_URL` & `DNS_ALLOW_PRIVATE_RESOLVER` with SSRF guard (`apps/api/src/dns.ts`, `netguard.ts`) |
| ICMP ping (Node) | **COMPLETE** | `apps/api/src/ping.ts` (Node only; pre-validated IP literal, no shell) |
| Heartbeat monitoring | **COMPLETE** | Interval + `graceSec` (`app.ts` `/api/heartbeat/:token`) |
| Browser synthetic journeys | **COMPLETE** (Node opt-in) | Isolated Playwright container (`browser-runner.ts`, `browser-steps.ts`) |
| Multi-assertion HTTP engine | **COMPLETE** | `assertions[]` across `status`/`header`/`body`/`json`/`latency`, strict numeric & ReDoS-guarded `regex` (`apps/api/src/json-assertion.ts`, `apps/probe/src/handler.ts`) |
| Multi-step API / HTTP chained transactions | **COMPLETE** | Declarative 1–5 step `http_chain` with `{{var}}` JSON/header extraction, CRLF guard, per-step SSRF check (`apps/api/src/http-chain.ts`) |
| gRPC health check (`grpc.health.v1.Health/Check`) | **COMPLETE** (Node) | `node:http2` over SSRF-pinned `dialEach` sockets with TLS/mTLS & protobuf frame validation (`apps/api/src/grpc.ts`) |
| OAuth2 `client_credentials` & mTLS client certs | **COMPLETE** | Encrypted `probe_credential` AES-256-GCM + AAD vault, `validateMtlsBundle`, singleflight OAuth2 cache, redirect stripping (`apps/api/src/probe-credentials.ts`, `routes/probe-credentials.ts`, `pinnedfetch.ts`) |
| Dependency-aware parent/child suppression | **COMPLETE** | Cycle-safe multi-parent `monitor_dependency` DAG (`any|all`) under `pg_advisory_xact_lock`, transitive memoized evaluator & `lateOpen` (`repo.ts`, `scheduler.ts`) |
| Multi-region quorum, confirmation & flap muting | **COMPLETE** | `apps/api/src/probes.ts`, `scheduler.ts` |
| Latency percentiles (`p50`/`p95`/`p99`) | **COMPLETE** | Exact SQL percentiles (`repo.ts`) backed by `check_result_monitor_time_idx` (`4.24 ms` p50 `monitorDetail` at 10k monitors, `docs/evidence/2026-12-08-wave9-scale-benchmarks.md`) |
| SLO target, error budget & multi-window burn-rate alerts | **COMPLETE** | `check_rollup_5m`-weighted `computeSloReport`, dual-window active `slo_burn_fast` (`1h+5m >=14.4x`) & `slo_burn_slow` (`6h+30m >=6x`) incidents, hysteresis & exhaustion forecast (`repo.ts`, `scheduler.ts`) |

### Incident Management, Status Pages, Scale, Security & Deployment
| Capability | Status | Planned Wave / Notes |
|---|---|---|
| Auto-incident dedupe, ack, timelines, on-call rotations & escalation policies | **COMPLETE** | `scheduler.ts`, `oncall-engine.ts`, `alerts.ts`, `repo.ts` (`INC-N`, `.ics` feeds, Standard Webhooks HMAC) |
| Multi-tier severities, assignee transfer, alert grouping & templated postmortems | **PARTIAL / PLANNED_WAVE_11** | Currently binary `minor`/`major` (`minor` overloaded for latency); **Wave 11** decouples `incident_kind`, unlocks `PATCH /api/incidents/:id`, adds project storm correlation, deterministic postmortem drafts & action items, and signed one-click Ack links |
| Public/private/password status pages, custom TXT domains, RSS/Atom & subscribers | **COMPLETE** | `routes/status.ts`, `custom-domain.ts`, headless Edge desktop+mobile verified (`2026-12-07-ui-ux-browser-review.md`) |
| PostgreSQL 10k-monitor scale (5m rollups, CTE write consolidation, keyset pagination, bounded `ctid` purge, worker split) | **COMPLETE** | Verified in `docs/evidence/2026-12-08-wave9-scale-benchmarks.md`: `11.57 ms` p50 paginated `GET /api/monitors?limit=50` at 10k monitors (`240,150` check rows), `5.81 ms` p50 batched `beginRuns(25)`, `543.41 ms` bounded `purgeExpired()`, `MONTRAL_ROLE=all|api|worker`, `CHECK_QUEUE_*` |
| SSRF (`netguard.ts`, `pinnedfetch.ts`, IPv4/IPv6/redirect pinning), TOTP 2FA, session revocation, audit CSV/JSONL export | **COMPLETE** | Verified by `wave5-security-negative.e2e.test.ts` (note: non-third-party pentest) |
| Enterprise RBAC (`viewer`/`responder`/project-member), `*_FILE` secrets, K8s Helm/Kustomize, Prometheus `/metrics`, encrypted backups | **PLANNED_WAVE_12** | Zero paid dependencies; validated in CI with Helm/kubeconform & encrypted `pg_dump` restore drills |
| Cloud payment-suspension recovery, quota warning notifications, workspace offboarding lifecycle | **PLANNED_WAVE_12** | Keeps sandbox/test billing boundary explicit until `#158`, merchant credentials, and owner `GREEN LIGHT MONTRAL` |
