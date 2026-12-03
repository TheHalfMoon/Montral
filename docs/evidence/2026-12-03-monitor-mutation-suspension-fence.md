# Monitor mutation fence for workspace suspension

PR #242 extends the suspension transaction fence beyond monitor creation. `createMonitor`, bulk `createMonitors`, update (including pause/resume and heartbeat deadline recalculation), executed import, and delete now acquire the workspace `organization` row with `FOR UPDATE` and recheck `workspace_suspension` before writing. The operator suspension route takes the same organization-row lock, so the persisted ordering is explicit: the monitor mutation commits first, or it waits and refuses after suspension commits. Heartbeat interval/grace changes and `nextCheckAt` are written in one transaction to avoid a partial-update response if suspension wins between writes.

Read-only import preview remains read-only and does not take a mutation lock. Repository operations that are not on these user mutation paths, including scheduler result persistence after probe I/O, are not covered by this change.

The PostgreSQL operator e2e pauses monitor create, update, delete, and import after the request's middleware suspension read. It then suspends through the operator route, resumes the pending request, and checks for `workspace_suspended` plus unchanged/absent monitor rows. It also checks that a successful heartbeat interval update recalculates its deadline and that a refused update leaves interval and deadline unchanged. These expanded tests await exact-head CI; no local PostgreSQL result is claimed. The existing monitor-create test remains in place.

Community remains unmetered. This change does not activate dynamic probe credentials, deploy probes, or change Community HOLD / Cloud and BYOC NO-GO decisions.
