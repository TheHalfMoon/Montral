# Alert queue fallback and workspace suspension

**Status:** local implementation, independent review, and targeted tests complete; hosted exact-head CI pending. This is a scoped correctness fix, not security clearance or release approval.

## Finding

`Repo.queueDeliveries` converts database insert failures into an empty result. The alert fanout interpreted a missing returned row as a reason to call the provider directly. A database connection failure can happen after PostgreSQL commits, so an empty result did not prove that no durable delivery was queued. Sending directly could duplicate a delivery later recovered by the worker. The untracked fallback also skipped the normal suspension check.

## Change

The no-row path never calls a provider directly. The row may nevertheless have committed and remain eligible for worker delivery, so the application also avoids writing a separate `failed` or `skipped` audit outcome that could contradict the durable queue. It logs a fixed warning that delivery may still occur. The queue worker remains responsible for processing any committed row and applies the normal workspace-suspension check before provider I/O. Subscriber notifications still run independently through `dispatchAlert`.

## Verification

- `apps/api/src/alerts.test.ts` and `apps/api/src/alert-channel-scope.test.ts`: 83/83 passed; tests cover ambiguous queue outcomes for suspended, active, and unverified workspaces, absence of direct provider calls and false audit records, and project-scoping assertions.
- API typecheck and `git diff --check`: passed.
- Independent review of the ambiguous durable-row behavior found no blocker. No audit outcome is fabricated when queue persistence cannot be determined; the pending delivery row is gated by both the queue claim's suspension predicate and the worker's pre-provider suspension check.
- Local runtime is Node 24.19.0, below the repository's declared Node 24.22.1 minimum; hosted exact-head CI is required.

Community remains HOLD; Cloud and BYOC remain NO-GO.
