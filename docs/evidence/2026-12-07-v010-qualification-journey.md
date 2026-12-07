# Wave 7 — Montral `v0.1.0` Release Readiness & Packaging Qualification (2026-12-07)

## 1. End-to-End Local Community Journey (`scripts/qualify-v010-journey.mjs`)

Executed against the built `@montral/web` (`DEPLOY_TARGET=node`) + `@montral/api` (`build:node`) Node server bundle on disposable local PostgreSQL 17.7 (`127.0.0.1:55442`) with a local HTTP health probe target, local loopback SMTP sink, and local loopback Standard Webhooks HTTP receiver (zero external network calls; both temporary databases `montral_test_v010_*` and `montral_test_v010_restore_*` dropped automatically on exit):

- **Machine-readable API & account bootstrap**: `GET /api/openapi.json` returned HTTP `200` (OpenAPI `3.1`); email signup completed (`TRUST_PROXY=true` with `TEST-NET-2` client IP isolation).
- **Channels & Monitor + SLO**: Configured email destination channel and HMAC-signed webhook channel (`whsec_*`); created HTTP monitor (`failureThreshold: 1`, `recoveryThreshold: 1`, `sloTargetPct: 99.9`, `sloWindowDays: 30`) and public status page (`showLatency: true`).
- **Outage detection, auto-incident & dual-channel alerts**: Transitioned monitor `healthy (HTTP 200) -> down (HTTP 500)`, automatically opened an incident (`status: "investigating"`, `auto: true`), delivered alerts to the loopback SMTP sink (`smtpDelivered: 2`), and delivered Standard Webhooks payload (`webhooksDelivered: 1`, `webhooksHmacVerified: 1` with verified `webhook-id`, `webhook-timestamp`, and `v1,<base64>` HMAC signature).
- **Status feeds**: Verified HTTP `200` on `/api/public/status/:slug` (`showLatency: true`, numeric `latencyMs`), `/api/public/status/:slug/rss.xml` (`<rss`), and `/api/public/status/:slug/atom.xml` (`<feed>`).
- **Restart & backup/restore persistence**: Stopped server, dumped primary DB with `pg_dump -Fc`, restored into clean secondary DB with `pg_restore --no-owner`, restarted Montral pointed at the restored DB, and verified persisted `down` monitor state, `investigating` auto-incident, and public status page payload (`V010_JOURNEY_PASS`).

## 2. Licensing, Advisories, SBOM & Checksums

- **`node scripts/verify-licenses.mjs`**: Audited `437` unique installed npm packages and `54` Go modules in `terraform-provider-montral/go.mod`; exited `0` (`LICENSE_VERIFICATION_PASS`). Bundled `sharp` optional platform prebuilds (`@img/sharp-*`) carry documented `Apache-2.0 AND LGPL-3.0-or-later` / `LGPL-3.0-or-later` notices.
- **`node scripts/generate-third-party-notices.mjs`**: Generated deterministic `THIRD-PARTY-NOTICES.md` (`583` locked npm entries, `54` Go modules).
- **`node scripts/generate-sbom.mjs`**: Generated deterministic CycloneDX 1.5 JSON SBOM at `docs/releases/v0.1.0-sbom.cdx.json` (`637` library components).
- **`node scripts/verify-dependency-advisories.mjs`**: `DEPENDENCY_AUDIT_COUNTS info=0 low=0 moderate=0 high=0 critical=0` (`DEPENDENCY_AUDIT_GATE_PASS`).
- **`node scripts/generate-release-checksums.mjs --check`**: Verified SHA-256 digests across `10` release files in `docs/releases/v0.1.0-SHA256SUMS.txt` (`CHECKSUMS_VERIFIED_PASS`).

## 3. Cloud Sandbox & Self-Host Reference Artifacts

- **`pnpm --filter @montral/api test "src/montral-billing.test.ts"`**: `1` test file passed, `13/13` billing sandbox unit tests passed.
- **Self-host reference templates**: Added `examples/docker-compose.minimal.yml` (pinned PostgreSQL 18.7 Alpine with `PGDATA=/var/lib/postgresql/18/docker`), secret-free `examples/.env.example`, `examples/Caddyfile.example`, `docs/SELF-HOST-INSTALL.md`, and `docs/releases/v0.1.0-RELEASE-NOTES.md`.

## 4. Edition Governance & Pre-Publication Status

- **Montral Community**: **HOLD** (awaiting owner `GREEN LIGHT MONTRAL` and resolution of open issues `#169`, `#168`, `#158`).
- **Montral Cloud**: **NO-GO** (pending live payment/email/APNs provider credentials, production multi-region deployment, legal sign-off under `#158`, and third-party penetration testing).
- **Enterprise BYOC**: **NO-GO** (pending customer deployment legal/DPA review under `#158`, external penetration testing, and owner authorization).
- Repository governance gap (`main` GitHub branch protection / rulesets unconfigured, `rulesets=0` / `HTTP 404`) remains documented for repository owner action; no repository ruleset or issue state (`#169`, `#168`, `#158`) was modified.
