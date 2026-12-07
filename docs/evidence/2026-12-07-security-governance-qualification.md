# Security, vulnerability, and governance qualification — 2026-12-07

**Baseline evaluated:** `origin/main@dd22806da62409151d499278c15b0d9fe482ddc9` (following `PR #248`, `PR #249` [`main@1b8eec165c3f715fd45ee37ec07ddd2053e1952c`], `PR #238` [`main@2352f0d3209501cd1de52aba9295cb26eb76b31f`], and `PR #250` [`23/23` exact-head CI, merged as `dd22806da62409151d499278c15b0d9fe482ddc9`]).

> [!IMPORTANT]
> Integrated CI, dependency audits, container hardening checks, and zero open GitHub alert counts are point-in-time engineering verification records only. They do **not** constitute third-party security clearance, penetration testing, legal/privacy sign-off, or release approval. **Community stays `HOLD`; Montral Cloud stays `NO-GO`; Montral BYOC stays `NO-GO`.**

---

## 1. Exact-main workflow qualification (`main@1b8eec1` and `main@2352f0d`)

`scripts/verify-main-workflows.py` returned **`PASS: 12 exact-main push workflows successful`** for both `1b8eec165c3f715fd45ee37ec07ddd2053e1952c` and `2352f0d3209501cd1de52aba9295cb26eb76b31f`. Exact run IDs are recorded in [RELEASE-GATES.md](../RELEASE-GATES.md).

## 2. GitHub security scanning & repository governance snapshot (read-only)

Read-only GitHub REST API checks against `TheHalfMoon/Montral` on `2026-12-07`:

| Control / Endpoint | Observed State | Notes |
|---|---|---|
| CodeQL code scanning open alerts (`code-scanning/alerts?state=open`) | `0` open | `Montral CodeQL code scanning` workflow green on `main@1b8eec1` & `main@2352f0d` |
| Dependabot open alerts (`dependabot/alerts?state=open`) | `0` open | Vulnerability alerts active |
| Secret-scanning open alerts (`secret-scanning/alerts?state=open`) | `0` open | Secret scanning and push protection enabled |
| `security_and_analysis.dependabot_security_updates` | `enabled` | Automated security updates active |
| `security_and_analysis.secret_scanning` | `enabled` | Standard provider patterns enabled |
| `security_and_analysis.secret_scanning_push_protection` | `enabled` | Push protection enabled |
| `security_and_analysis.secret_scanning_non_provider_patterns` | `disabled` | Owner setting left unchanged |
| `security_and_analysis.secret_scanning_validity_checks` | `disabled` | Owner setting left unchanged |
| Repository rulesets (`repos/TheHalfMoon/Montral/rulesets`) | `0` rulesets (`[]`) | Owner governance gap (see below) |
| Classic branch protection (`branches/main/protection`) | `HTTP 404 (Branch not protected)` | Owner governance gap (see below) |

**Governance finding (preserved without unilateral modification):** No repository rulesets or classic branch protection rules are currently enforced on `main` via GitHub API. No repository settings were modified during this audit; repository owners must configure and enforce required `main` branch protections (signed commits / PR reviews / required status checks) before any public release or production launch.

## 3. Dependency, Go, container, and runtime security checks

- **Workspace dependencies (`D:\Montral-wt-phase4-security`)**:
  - `pnpm audit --prod`: `No known vulnerabilities found` (exit `0`).
  - `pnpm audit`: `No known vulnerabilities found` (exit `0`).
- **Terraform provider (`terraform-provider-montral`, Go `1.27.4`)**:
  - `go vet ./...`: exit `0`.
  - `go test ./...`: `PASS` (`internal/client`, `internal/provider`).
  - Hosted CI `Go dependency vulnerability audit` (`govulncheck`) & `Container image vulnerability audit` (`trivy`): executed on Linux GitHub Actions runners (`main@2352f0d` push workflows & Phase 3 PR checks green). Local `trivy`/`govulncheck`/`ocr` CLIs are absent on this Windows workstation and were not emulated locally.
- **Container & Compose hardening audit**:
  - `Dockerfile` and `apps/probe/Dockerfile` pin `node:22.23.4-alpine`, run `apk upgrade --no-cache`, strip `npm`/`corepack`/`yarn`, and run under non-root `USER node`.
  - `docker-compose.byoc.yml` and `apps/probe/docker-compose.yml` enforce `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, and loopback binding.
- **Security unit, guard & PostgreSQL 17.7 suites (`montral_test_phase4`, `vitest --maxWorkers=1`)**:
  - `15 passed (15)` test files, `200 passed (200)` tests across:
    - `src/auth-suspension-race.e2e.test.ts` (API-key & auth concurrency races under workspace suspension)
    - `src/guards/{browser-runtime,byoc-overlay,edition-boundary,env-docs,migration-order,migrations,operational-log-privacy}.test.ts`
    - `src/montral-hooks.test.ts` & `src/montral-hooks.e2e.test.ts` (webhook SSRF, replay, and suspension protection)
    - `src/netguard.test.ts`, `src/netguard-pin.test.ts`, `src/pinnedfetch.test.ts` (SSRF, DNS pinning, IP/host policies, TLS response capping)
    - `src/sso-oidc.test.ts` & `src/sso.e2e.test.ts` (SSO callback revision fencing, revocation races, replica policy propagation)
- **Secret scanning & source integrity**:
  - `node scripts/verify-secret-scanner.mjs`: `SECRET_SCAN_COUNTS matches=22 reviewed_fixtures=22 unexpected=0 stale=0` (`PASS`).
  - `node scripts/verify-secret-history.mjs`: `HISTORY_SECRET_SCAN_COUNTS commits_after_baseline=344 new_matches=1 reviewed_fixtures=1 unexpected=0 stale=0` (`PASS`).
  - `python scripts/verify_sources.py`: `MONTRAL_SOURCE_ONLY_PASS` (`PASS`).

## 4. Historical secret-pattern disposition & open release issues

- **Issue [#169](https://github.com/TheHalfMoon/Montral/issues/169) (stays OPEN)**: The 65 pre-baseline historical Gitleaks matches across six archived commits and ten files — including the archived vendor example `laravel-echo-server.json.example` (`clients[0].key`) proven byte-for-byte identical to upstream Webhook.site commit `96b7b4275b4481eedd8a3f052aa44642eb3b4ae2` — have **not** had operational deployment provenance or external credential rotation independently established by the credential owner/provider. Per project rules: no historical secret was printed, extracted, tested, or falsely claimed rotated, and `#169` remains open.
- **Open issues [#168](https://github.com/TheHalfMoon/Montral/issues/168) (physical Safari/VoiceOver QA) & [#158](https://github.com/TheHalfMoon/Montral/issues/158) (hosted-plan claims and legal/privacy pages)** remain open and tracked.

## 5. Independent release posture

- **Montral Community:** `HOLD` — pending completion of remaining product/release verification and resolution of `#169` / `#168`.
- **Montral Cloud:** `NO-GO` — pending real billing/email/APNs external dependencies, legal/privacy pages (`#158`), external pentest, production infra, and owner governance (`main` rulesets/protection + `#169`).
- **Montral BYOC:** `NO-GO` — pending final BYOC overlay qualification, customer DR rehearsal, and security/governance closure.
