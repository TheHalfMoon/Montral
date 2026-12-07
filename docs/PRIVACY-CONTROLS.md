# Montral Data Retention, Privacy & Export Controls

This document describes the runtime privacy, data minimization, retention, and export controls implemented in Montral.

## 1. Configurable Workspace Retention Policies

Owners and admins manage workspace retention policies via `GET /api/settings` and `PATCH /api/settings` (or in **Settings -> Alert log / Check history / Incident history**). `PATCH /api/settings` is blocked when the workspace is suspended or when using a project-scoped API key, and every modification writes an allowlisted audit entry (`workspace.settings.update`).

| Setting field | Bounds (days) | Default (days) | Pruning behavior in `purgeExpired()` |
|---|---|---|---|
| `alertLogRetentionDays` | `1`–`365` | `30` (`DEFAULT_ALERT_LOG_DAYS`) | Deletes `alert_delivery` rows older than configured days. |
| `checkRetentionDays` | `1`–`365` | `90` (`DEFAULT_CHECK_RETENTION_DAYS`) | Deletes raw `check_result` rows older than configured days (hourly `check_rollup` aggregates remain for `400` days). |
| `incidentRetentionDays` | `30`–`3650` | `365` (`DEFAULT_INCIDENT_RETENTION_DAYS`) | Deletes **only resolved** `incident` rows where `status = 'resolved'`, `resolved_at is not null`, and `resolved_at` is older than configured days. Open incidents (`investigating`, `identified`, `monitoring`, or null `resolved_at`) are never automatically deleted. |

In addition, append-only workspace audit logs retain records according to deployment configuration (`AUDIT_RETENTION_DAYS`, minimum `30`, default `365`) via `pruneAuditEvents()`.

## 2. Personal Account Export (`GET /api/me/export`)

- Requires an interactive signed-in browser session (`workspaceGrant === null`); API keys and OAuth tokens are refused with `403`.
- Enforces workspace SSO requirements across all administered workspaces (`ssoSatisfiesAll`).
- Exports user profile metadata, active session metadata, and workspaces the user belongs to (including operational objects only where the user holds `owner` or `admin`).

## 3. Workspace Operational Export (`GET /api/workspace/export`)

- Restricted strictly to workspace **owners and admins** (`requireManager`); regular members receive `403`.
- Refuses project-scoped API keys (`403`) and suspended workspaces (`403 workspace_suspended`).
- Rate-limited per workspace (`10` exports per hour, `429` above quota).
- Exports active workspace metadata, retention settings, projects, monitors, alert channels, incidents, status pages, maintenance windows, and workspace members (`Cache-Control: private, no-store`, `Content-Disposition: attachment; filename="montral-workspace-export.json"`).
- **Credential scrubbing**:
  - `heartbeat_token` and plaintext/encrypted `browser_secrets` values are never included (`browser_secrets` keys are masked to `••••••••`, tokens omitted).
  - Monitor request `headers` values are masked with `maskHeaders`, and non-empty `request_body` payloads are masked to `••••••••`.
  - Alert channel `config` credentials (`url`, `secret`, `previousSecret`, `botToken`, `routingKey`, `token`, `topic`, `userKey`) are masked with `maskConfig`.
  - Status page `access_password_hash` / `password_hash` fields are omitted.
- Every export records a `workspace.export` audit log entry.
