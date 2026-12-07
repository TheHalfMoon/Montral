# Webhook replay suspension fence

**Status:** rebased onto `main` after PR #246 (`869f12f`) with local Windows PostgreSQL 17.7 (`Node v24.22.1`) qualification complete; independent review and hosted exact-head CI pending. This is a focused correctness result, not a security clearance or release approval.

## Finding

The authenticated `POST /inboxes/:id/events/:sid/replay` route performed middleware authorization, read the stored event, and incremented the durable UTC-month replay-attempt counter before sending an outbound request. Suspension could commit during body parsing, event lookup, or counter persistence, after middleware had allowed the request.

## Change

Replay target resolution and address validation happen before the database fence. Immediately before dispatch, the route opens a PostgreSQL transaction, acquires `FOR KEY SHARE` on the workspace row, and checks `workspace_suspension` in a subsequent statement. The operator suspend path takes `FOR UPDATE` on that same row, so either a suspension that commits first is observed and replay is refused, or replay obtains the shared lock first and suspension waits until the outbound request receives response headers or the existing 10-second timeout fires.

The lock is not held while reading the remote response body. Once an outbound request has started, Montral cannot cancel or determine whether the remote service processed it. Failures before `startReplay` (including DNS preparation and authorization/database errors) return a fixed 503 stating no outbound request started; blocked destinations remain 400; failures after dispatch invocation retain the conservative ambiguous 502/504 response.

The existing counter records an admitted replay attempt even if suspension wins before outbound dispatch. It remains an operational attempt count, is not billable usage, and is not refunded. This avoids implying that the external request was accepted or delivered.

## Verification

- Disposable PostgreSQL 18 production-path E2E: `apps/api/src/montral-hooks.e2e.test.ts`, 11/11 passed. The new cases cover suspension committed before the locked recheck, and a local sink proving that a competing `FOR UPDATE` suspension waits until dispatch starts.
- Webhook unit tests: `apps/api/src/montral-hooks.test.ts`, 34/34 passed.
- `pnpm --filter @montral/api typecheck`: passed.
- `git diff --check`: passed.
- Local runtime on the initial PG 18 run was Node 24.19.0, below the repository's declared Node 24.22.1 minimum. Frozen dependencies installed from the lockfile.
- Rebased Windows PostgreSQL 17.7 (`Node v24.22.1`) local qualification after PR #246 (`869f12f`):
  - `pnpm -r typecheck`: `7/8` workspace projects, `0` errors.
  - `@montral/db-pg`: `11/11` files, `135/135` passed.
  - Targeted `@montral/api` (`montral_test_pr247`, `TEST_DATABASE_URL` set): `5/5` files (`montral-hooks.test.ts`, `montral-hooks.e2e.test.ts`, `montral-hook-replay-usage.e2e.test.ts`, `operator.e2e.test.ts`, `guards/operational-log-privacy.test.ts`), `53/53` passed, `0` skipped.
  - Static and secret guards: `gen-migrations.mjs --check` (`71`), `verify-secret-scanner.mjs` (`21/21/0/0` with `GITLEAKS_BIN`), `verify_sources.py` (`PASS`), `git diff --check` (`0`).
- Hosted exact-head checks and independent review on the rebased head are required before merge.

## Remaining work

The independent row 60 audit also found a possible API-key create/update suspension race at the Better Auth hook-to-adapter boundary. No persistence-level fence or regression test has been qualified for it; it remains open. Other workspace mutation families require separate review. Community release remains HOLD; Cloud and BYOC remain NO-GO.
