# Alert queue fallback, durable reconciliation, and workspace suspension

**Status:** rebased onto `main` after PR #247 (`2c3b0aa`) with fresh-DB local qualification complete under Node `v24.22.1` and PostgreSQL `17.7`; independent rebase review and hosted exact-head CI pending. This is a scoped correctness and reliability fix, not security clearance or release approval.

## Finding

1. `Repo.queueDeliveries` converted database insert failures into an empty result, and `fanOut` treated a missing returned row as a reason to call the provider directly. A lost response after PostgreSQL commit could therefore duplicate deliveries and bypass workspace suspension or routing checks.
2. Genuinely uncommitted automatic `incident.opened` / `incident.resolved` queue writes (and pre-send `:subscribers` summaries) also required bounded durable reconciliation without introducing direct-send fallback or fabricated audit rows.

## Change

- Removed the direct-send fallback and fabricated failed/skipped audit fallback when queue persistence is ambiguous (`apps/api/src/alerts.ts`, `packages/db-pg/src/repo.ts`, `packages/repo/src/index.ts`):
  - `queueAlertDeliveries` classifies insert failures via `classifyQueueInsertError` into explicit `QueueDeliveriesOutcome` states (`acknowledged` with `dedupe_key` recovery lookup, `ambiguous`, or `rejected`), preserving `queueDeliveries` `Proxy` compatibility via `tagQueueOutcome`/`getQueueOutcome`.
  - Automatic `openAutoIncident`, `reopenIncident`, `completeRecovery`, and `resolveIncidentWithUpdate` transitions carry durable `alertUpdateId`s so every channel and `:subscribers` summary uses deterministic `dedupe_key` keys (`ON CONFLICT (dedupe_key) DO NOTHING`).
  - `reconcileIncidentAlerts` (run during `scheduler.ts` `housekeeping`) recovers genuinely uncommitted or abandoned-`pending` automatic transitions within the 6-hour `ROUTING_WINDOW_SEC` while preserving original `updateCreatedAt` routing timestamps, excluding superseded/post-transition channels and subscribers, skipping suspended workspaces cleanly, and releasing claimed maintenance reminders / refunding newly checkpointed email quota (`refundEmailQuotaOnce`) if workspace suspension intervenes.
  - `dispatchSubscribers` atomically queues and claims `:subscribers` rows pre-send when durable primitives exist, backs off `subscriber policy unavailable` via `ROUTING_RETRY_SEC`, settles stuck `sending` `:subscribers` rows to terminal `"failed"` in `sweepStuckDeliveries`, and excludes `:subscribers` rows from `claimRetries` / automatic retry requeueing so subscriber batches are never re-mailed automatically.
  - `montral-hook-response.e2e.test.ts` eliminates shared `scrypt`/connection-pool contention timing flake via an explicit slot-acquisition deadline inside `DELAY = 5000`.

## Verification (Node `v24.22.1`, PostgreSQL `17.7` disposable DBs, Windows `--maxWorkers=2`)

- `pnpm -r typecheck` across all 7 workspace projects: **0 errors**.
- `@montral/db-pg migrate` + `vitest run --maxWorkers=2` (`DATABASE_URL` on fresh `montral_test_dbpg_248`): **11/11 files passed, 132/132 tests passed, 0 skipped**.
- `@montral/api` full suite (`TEST_DATABASE_URL` on fresh `montral_test_api_248`, `vitest run --maxWorkers=2 --testTimeout=60000`): **178 passed | 3 skipped (181 files), 1713 passed | 39 skipped (1752 tests), 0 failed** (3 environment-gated files skipped on Windows without Chromium/Linux/hosted bits). Includes expanded real-PostgreSQL tests in `apps/api/src/alert-routing-recovery.test.ts` and `apps/api/src/alert-routing.test.ts`.
- `@montral/mcp-rest test`: **2/2 files passed, 24/24 tests passed**.
- `@montral/probe test`: **4 passed | 2 skipped (6 files), 34 passed | 13 skipped (47 tests)**.
- Static & migration guards (`gen-migrations.mjs --check` 71 in sync, `verify-secret-scanner.test.mjs` + `verify-secret-history.test.mjs` 21/21 passed, `GITLEAKS_BIN` `verify-secret-scanner.mjs` 21/21 reviewed fixtures / 0 unexpected / 0 stale, `verify_sources.py`, `git diff --check`): **all passed**.
- Pre-rebase exact-head (`8263715`) passed macOS ARM64 (`47162688766`) and remaining hosted checks.
- Rebased onto `main` after PR #247 (`2c3b0aa`, Windows PG 17.7, Node `v24.22.1`): `pnpm -r typecheck` (`7/8`, `0` errors), `@montral/db-pg` (`11/11` files, `135/135` passed), targeted `@montral/api` (`9/9` files — `alert-channel-scope`, `alert-routing-recovery`, `alert-routing`, `alerts`, `projects-alerting.e2e`, `scheduler`, `montral-hook-response.e2e`, `operator.e2e`, `guards/operational-log-privacy` — `196/196` passed, `0` skipped on fresh `montral_test_pr248_rebased`), and static/secret guards passed.
- Independent rebase review and hosted multi-platform CI (PostgreSQL 17, PostgreSQL 18, macOS ARM64) on the rebased exact head are required before merge.

## Release decisions

- Community: **HOLD**
- Cloud: **NO-GO**
- BYOC: **NO-GO**
