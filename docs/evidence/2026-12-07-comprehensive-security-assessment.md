# Montral Comprehensive Security Assessment (`2026-12-07`)

**Status**: Technical security verification completed across Wave 0–5 controls on PostgreSQL 17.7, Node, and Go toolchains. Release decisions remain **Montral Community: HOLD**, **Montral Cloud: NO-GO**, **Enterprise BYOC: NO-GO** pending independent qualification gates and owner approval. Open issues `#169`, `#168`, and `#158` remain **OPEN**.

---

## 1. Negative Security Test Matrix (`apps/api/src/wave5-security-negative.e2e.test.ts`)

| Control Domain | Verified Negative Cases (`ALLOW_PRIVATE_TARGETS`, RBAC, Crypto, Tenant Isolation) | Outcome |
|---|---|---|
| **SSRF & Egress Guarding** (`netguard.ts`) | With `ALLOW_PRIVATE_TARGETS=false`: `POST /api/monitors` and `POST /api/channels` (webhook URL) refuse `127.0.0.1`, `169.254.169.254`, `10.0.0.5`, `192.168.1.10`, `[::1]`, `2130706433` (decimal loopback), `localhost`, and `metadata.google.internal` with HTTP `400`; direct `guardAddresses` & `guardedFetch(..., { publicOnly: true })` throw `BlockedTarget`. | **PASS** |
| **CSRF & Session Origin Fencing** (`middleware.ts`) | Cookie-authenticated `POST /api/monitors` with `Origin: https://attacker.invalid`, `PATCH /api/settings` with `Origin: null`, and `POST /api/monitors` with `Sec-Fetch-Site: cross-site` all return HTTP `403`. | **PASS** |
| **CSV Formula Injection Neutralization** (`audit.ts`, `monitors.ts`, `audit.ts` routes) | Monitor name `=cmd|'/C calc'!A0` in `GET /api/monitors/:id/slo?format=csv` is prefixed (`'=cmd|`); formula-named API key `@SUM(A1:A2)` in `GET /api/audit-events/export?format=csv` is prefixed (`'@SUM(A1:A2)`). | **PASS** |
| **Multi-Tenant Isolation** | Cross-tenant Org B requests against Org A monitor (`GET`/`PATCH`/`DELETE`), incident (`GET`), channel (`rotate-secret`/`DELETE`), status page (`GET`), and `GET /api/workspace/export` with spoofed `x-organization-id` fail closed (`404` or isolated Org B response; Org A monitor & channel remain untouched). | **PASS** |
| **Standard Webhooks HMAC Tampering & Replay Window** (`alerts.ts`) | `signStandardWebhook` verification rejects modified payloads, expired timestamps (`>300s`), and mismatched `whsec_...` keys. | **PASS** |

Additional security & regression suites verified on local PostgreSQL 17.7 (`127.0.0.1:55442`):
- `src/wave5-security-negative.e2e.test.ts`, `src/web-security-headers.test.ts`, `src/audit.test.ts`: **3 passed (3) files, 38 passed (38) tests**.
- `src/audit.e2e.test.ts` (`13` tests) and `src/auth-suspension-race.e2e.test.ts` (including PostgreSQL `FOR UPDATE` workspace suspension concurrency barriers): **PASS**.

---

## 2. Dependency, Static, Secret & Go Provider Audits

| Check | Command | Verified Output |
|---|---|---|
| **Production JS Advisories Policy** | `node --test scripts/verify-dependency-advisories.test.mjs && node scripts/verify-dependency-advisories.mjs` | `14/14` harness tests pass; `DEPENDENCY_AUDIT_COUNTS info=0 low=0 moderate=0 high=0 critical=0`; `DEPENDENCY_AUDIT_GATE_PASS` |
| **pnpm Production Audit** | `pnpm audit --prod --audit-level=moderate` | `No known vulnerabilities found` (exit `0`) |
| **Terraform Provider Go Vet & Unit Tests** | `go vet ./... && go test ./...` in `terraform-provider-montral/` | Exit `0`; `internal/client` (`7.072s`), `internal/provider` (`4.388s`) |
| **Gitleaks Working Tree Scan** | `node scripts/verify-secret-scanner.mjs` | `SECRET_SCAN_COUNTS matches=22 reviewed_fixtures=22 unexpected=0 stale=0` |
| **Gitleaks Commit History Scan** | `node scripts/verify-secret-history.mjs` (on Wave 5 commit) | `HISTORY_SECRET_SCAN_COUNTS commits_after_baseline=362 new_matches=1 reviewed_fixtures=1 unexpected=0 stale=0` |
| **Source Ownership Check** | `python scripts/verify_sources.py` | `MONTRAL_SOURCE_ONLY_PASS` |
| **Workspace Typecheck & Tests** | `pnpm -r typecheck`, `@montral/web`, `@montral/probe` | `7/7` typecheck pass (`astro check` 187 files 0 errors); Web `45/45` (`268 passed \| 3 skipped`); Probe `4 passed \| 2 Linux skipped` |

---

## 3. Known Open Items & Honest Residual Risks

1. **Issue `#169` (Historical pre-`dc02d027` repo history)** — Remains **OPEN** for owner disposition (see [`2026-12-07-issue-169-laravel-echo-forensics.md`](./2026-12-07-issue-169-laravel-echo-forensics.md)).
2. **Issue `#168` (Native macOS Safari rendering)** — Remains **OPEN**; cross-platform harness dry-run passes (`4/4`), while physical macOS Safari WebDriver qualification remains platform-gated.
3. **Issue `#158` (`Prelaunch gate: correct hosted-plan claims and placeholder legal/privacy pages`)** — Remains **OPEN** pending legal/privacy review and hosted copy approval.
4. **GitHub `main` Branch Protection Ruleset** — Remains unconfigured (`rulesets=0`); declarative template checked in at [`docs/governance/main-branch-ruleset.json`](../governance/main-branch-ruleset.json) and [`docs/REPOSITORY-GOVERNANCE.md`](../REPOSITORY-GOVERNANCE.md) for owner application.
5. **Windows Host Scope**: Linux-only probe tests (`2` test files in `@montral/probe`) and full Docker/Failover/BYOC/Playwright CI suites execute on GitHub Actions PR & `main` runners rather than locally on Windows.
