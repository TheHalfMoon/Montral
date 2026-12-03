# Status-page suspension write fence

Status: PR #246 rebased onto `main` after PR #245 (`4b59a3c`) and updated for review findings; Windows PostgreSQL 17.7 (`Node v24.22.1`) local qualification passed, follow-up independent review and exact-head CI pending. This evidence records local behavior and does not complete TASK-LEDGER row 60.

## Scope

Status-page creation, content updates (with empty `{}` patches rejected `400` before auditing), component replacement, access revocation, share-link creation/revocation, custom-domain set/remove/verification, and manager subscriber removal now serialize with operator suspension through the workspace organization row and return HTTP `403 workspace_suspended` (or `503` if transactional database support is unavailable). The repository checks `workspace_suspension` and re-verifies page existence under `organization FOR UPDATE` so concurrent deletion cannot trigger foreign-key errors. Route handlers map `WorkspaceSuspendedError` directly on the return path (and in explicit transaction helpers) before Hono's global error handler runs.

Domain verification performs DNS proof before opening its persistence transaction. Before changing page state, it discovers the current page and any other page whose verified custom domain would be displaced, locks all affected workspace rows in sorted order, checks suspension only on the caller's workspace, then rechecks the target page row and prior domain owners. Locking displaced owners avoids deadlocks while allowing an active tenant with valid DNS TXT proof to reclaim its domain from a suspended tenant without exposing cross-workspace suspension state. A DNS lookup that started before suspension cannot be recalled; its resulting database writes are fenced.

Public subscriber creation and confirmation also acquire the workspace row lock and check suspension before changing subscriber state. A page suspended after its initial public lookup yields the existing generic success response and sends no confirmation email. Unsubscribe remains available as a privacy action.

System bookkeeping such as share-link `last_used_at`, scheduled custom-domain check timestamps, and clearing a queued domain-notice outbox row is outside this customer/admin content fence. Those writes do not grant access or change page configuration. Their suspension semantics remain part of the wider row 60 audit.

## Local qualification

- Initial PostgreSQL 18 branch qualification (`4f48bc6`): `status-page workspace mutation fence` (`2/2`), `status-password-links.e2e.test.ts` & `status-visibility.e2e.test.ts` (`10/10`), `custom-domain.e2e.test.ts` (`3/3`). First independent read-only review after rebase identified dead Hono middleware error mapping, cross-tenant suspension checks on `/domain/verify`, empty `PATCH {}` auditing, `503` vs `500` missing-transaction status, and post-lock deletion race guards — all fixed and verified in the updated commit below.
- Updated Windows PostgreSQL 17.7 (`Node v24.22.1`) local qualification on fresh databases after review fixes:
  - `pnpm -r typecheck`: `7/8` workspace projects, `0` errors.
  - `@montral/db-pg`: `11/11` files, `135/135` passed (including `3/3` in `status-page workspace mutation fence`, covering `updateStatusPage` and `setPageComponents` racing concurrent page deletion via `pg_stat_activity` lock wait).
  - Targeted `@montral/api` (`montral_test_pr246_v2`, `TEST_DATABASE_URL` set): `13/13` files, `93/93` passed, `0` skipped (including HTTP `runSuspendedMutation` across all 10 status-page management routes, empty `PATCH {}` `400`, zero post-suspension `status_page.*` audit events, and active-vs-suspended domain reclaim).
  - Static and secret guards: `gen-migrations.mjs --check` (`71`), `verify-secret-scanner.mjs` (`21/21/0/0` with `GITLEAKS_BIN`), `verify_sources.py` (`PASS`), `git diff --check` (`0`).
  - Follow-up independent review on the amended commit and PR exact-head CI are pending before ready/merge.

These results do not replace PR exact-head CI, do not qualify the rest of workspace suspension, and do not change Community HOLD or Cloud/BYOC NO-GO.
