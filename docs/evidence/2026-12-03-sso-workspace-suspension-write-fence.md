# SSO workspace suspension write fence

PR #243 addresses a persistence race in the SSO administrator routes. The general workspace middleware checked suspension before issuer discovery or DNS verification, while the route wrote connection and domain state afterward. An operator suspension could therefore commit during the network request and the SSO mutation could still persist.

The affected writes now run in a PostgreSQL transaction that locks the organization row with `FOR UPDATE` and checks `workspace_suspension` under that lock. This is the same organization-row lock used by the operator suspension transaction. If SSO obtains the lock first, its writes commit before suspension; if suspension commits first, the SSO mutation returns `workspace_suspended` without applying its writes. OIDC discovery and DNS lookup remain outside the transaction so network latency does not hold the lock.

Connection creation/update, dependent account/session/API-key invalidation, domain registration changes, connection deletion, SCIM-token revocation, and domain verification persistence are covered by the transaction boundary. The existing configuration revision check remains after discovery to reject stale edits. Database backends without transaction support fail closed with HTTP 503 for these mutations.

The PostgreSQL e2e regression pauses the settings request at the organization lock after middleware admission, commits a suspension transaction, resumes the request, and asserts a 403 `workspace_suspended` response with unchanged settings and no audit mutation. Exact-head CI is pending; the local frozen dependency installation stalled in this Windows worktree, so no local typecheck or PostgreSQL e2e result is claimed. An independent code review found no actionable issue; it did not execute tests.

This fence does not cancel an OIDC/DNS request already in progress. PR #242 covers monitor creation only so far; other mutation paths and persistence of probe results after already-issued network requests remain open. This change does not enable managed probe runtime credentials or alter Community HOLD / Cloud and BYOC NO-GO decisions.
