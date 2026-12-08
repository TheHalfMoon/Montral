/**
 * Machine-readable OpenAPI 3.1.0 specification served at `GET /api/openapi.json`.
 */

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const jsonResponse = (description: string, schema?: unknown) => ({
  description,
  ...(schema ? { content: { "application/json": { schema } } } : {}),
});

export function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Montral API",
      version: "0.1.0",
      description:
        "HTTP API for Montral uptime monitoring, SLO tracking, incident management, alerting, status pages, webhook inboxes, probes, and workspace governance.",
    },
    servers: [{ url: serverUrl }],
    security: [{ bearerAuth: [] }, { sessionCookie: [] }],
    tags: [
      { name: "Discovery" },
      { name: "Monitors" },
      { name: "Incidents" },
      { name: "Alerting" },
      { name: "Webhook Inboxes" },
      { name: "Status Pages" },
      { name: "On-Call" },
      { name: "Settings & Privacy" },
      { name: "Audit" },
    ],
    paths: {
      "/api/openapi.json": {
        get: {
          tags: ["Discovery"],
          summary: "Get OpenAPI 3.1 specification",
          security: [],
          responses: { "200": jsonResponse("OpenAPI 3.1.0 JSON document") },
        },
      },
      "/api/monitors": {
        get: {
          tags: ["Monitors"],
          summary: "List monitors in the active project (or workspace in All projects view)",
          description: "Returns a flat Monitor array by default. Supply any pagination/filter query parameter (limit, cursor, q, status, tag, includeSpark) for keyset-paginated `{ items, nextCursor, total }`.",
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 500 } },
            { name: "cursor", in: "query", required: false, schema: { type: "string" } },
            { name: "q", in: "query", required: false, schema: { type: "string", maxLength: 100 } },
            { name: "status", in: "query", required: false, schema: { type: "string", enum: ["up", "down", "degraded", "pending", "paused"] } },
            { name: "tag", in: "query", required: false, schema: { type: "string", maxLength: 64 } },
            { name: "includeSpark", in: "query", required: false, schema: { type: "boolean" } },
          ],
          responses: {
            "200": jsonResponse("Array of monitors, or `{ items, nextCursor, total }` when paginated", { type: "array", items: ref("Monitor") }),
            "400": jsonResponse("Invalid pagination/filter parameter", ref("ErrorResponse")),
            "401": jsonResponse("Unauthorized"),
          },
        },
        post: {
          tags: ["Monitors"],
          summary: "Create a monitor (including optional SLO objective and HTTP assertions)",
          requestBody: {
            required: true,
            content: { "application/json": { schema: ref("MonitorCreateInput") } },
          },
          responses: {
            "201": jsonResponse("Created monitor", ref("Monitor")),
            "400": jsonResponse("Validation error", ref("ErrorResponse")),
            "403": jsonResponse("Forbidden or workspace suspended"),
          },
        },
      },
      "/api/monitors/{id}": {
        get: {
          tags: ["Monitors"],
          summary: "Get monitor details, checks, phase timings, percentiles, and SLO error budget",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": jsonResponse("Monitor detail payload"),
            "404": jsonResponse("Not found"),
          },
        },
        patch: {
          tags: ["Monitors"],
          summary: "Update a monitor configuration",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": jsonResponse("Updated monitor", ref("Monitor")) },
        },
        delete: {
          tags: ["Monitors"],
          summary: "Delete a monitor",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "204": jsonResponse("Deleted (No Content)") },
        },
      },
      "/api/incidents": {
        get: {
          tags: ["Incidents"],
          summary: "List incidents in the active project or workspace",
          responses: { "200": jsonResponse("Array of incidents") },
        },
        post: {
          tags: ["Incidents"],
          summary: "Open a manual incident",
          responses: { "201": jsonResponse("Created incident") },
        },
      },
      "/api/incidents/{id}/updates": {
        post: {
          tags: ["Incidents"],
          summary: "Append a status update or resolve an incident",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "201": jsonResponse("Updated incident timeline") },
        },
      },
      "/api/channels": {
        get: {
          tags: ["Alerting"],
          summary: "List notification channels (credentials masked for non-owners/admins)",
          responses: { "200": jsonResponse("Array of alert channels") },
        },
        post: {
          tags: ["Alerting"],
          summary: "Create a notification channel",
          responses: { "201": jsonResponse("Created alert channel") },
        },
      },
      "/api/channels/{id}/rotate-secret": {
        post: {
          tags: ["Alerting"],
          summary: "Rotate webhook signing secret with configurable dual-signing overlap window",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { overlapHours: { type: "integer", minimum: 0, maximum: 168, default: 24 } },
                },
              },
            },
          },
          responses: { "200": jsonResponse("New webhook signing secret and previous secret expiration") },
        },
      },
      "/api/alert-log": {
        get: {
          tags: ["Alerting"],
          summary: "List alert delivery attempts including retry schedules and dead-letter state",
          responses: { "200": jsonResponse("Alert deliveries") },
        },
      },
      "/api/alert-log/{id}/replay": {
        post: {
          tags: ["Alerting"],
          summary: "Manually replay a failed or dead-lettered alert delivery",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": jsonResponse("Replay succeeded"),
            "409": jsonResponse("Delivery skipped or not replayable"),
            "502": jsonResponse("Replay target failed"),
          },
        },
      },
      "/api/hooks/inboxes": {
        get: {
          tags: ["Webhook Inboxes"],
          summary: "List webhook capture inboxes",
          responses: { "200": jsonResponse("Array of webhook inboxes") },
        },
        post: {
          tags: ["Webhook Inboxes"],
          summary: "Create a webhook capture inbox",
          responses: { "201": jsonResponse("Created inbox with initial ingest token") },
        },
      },
      "/api/hooks/inboxes/{id}/rotate-token": {
        post: {
          tags: ["Webhook Inboxes"],
          summary: "Rotate an inbox ingest token with optional overlap window",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": jsonResponse("New ingest token and previous token expiry") },
        },
      },
      "/api/status-pages": {
        get: {
          tags: ["Status Pages"],
          summary: "List workspace status pages",
          responses: { "200": jsonResponse("Array of status pages") },
        },
        post: {
          tags: ["Status Pages"],
          summary: "Create a status page",
          responses: { "201": jsonResponse("Created status page") },
        },
      },
      "/api/public/status/{slug}": {
        get: {
          tags: ["Status Pages"],
          summary: "Public status page JSON summary, uptime buckets, and active incidents",
          security: [],
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": jsonResponse("Public status payload"), "404": jsonResponse("Unknown or restricted page") },
        },
      },
      "/api/public/status/{slug}/rss.xml": {
        get: {
          tags: ["Status Pages"],
          summary: "Public RSS 2.0 feed of incidents and maintenance windows",
          security: [],
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "RSS 2.0 XML feed", content: { "application/rss+xml": { schema: { type: "string" } } } } },
        },
      },
      "/api/public/status/{slug}/atom.xml": {
        get: {
          tags: ["Status Pages"],
          summary: "Public RFC 4287 Atom 1.0 feed of incidents and maintenance windows",
          security: [],
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Atom 1.0 XML feed", content: { "application/atom+xml": { schema: { type: "string" } } } } },
        },
      },
      "/api/public/status/{slug}/maintenance.ics": {
        get: {
          tags: ["Status Pages"],
          summary: "Public iCalendar feed of maintenance windows",
          security: [],
          parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "iCalendar feed", content: { "text/calendar": { schema: { type: "string" } } } } },
        },
      },
      "/api/settings": {
        get: {
          tags: ["Settings & Privacy"],
          summary: "Read workspace retention and monthly report preferences",
          responses: { "200": jsonResponse("Workspace settings", ref("WorkspaceSettings")) },
        },
        patch: {
          tags: ["Settings & Privacy"],
          summary: "Update workspace retention (alert logs, checks, resolved incidents) or monthly report preference",
          requestBody: {
            required: true,
            content: { "application/json": { schema: ref("WorkspaceSettingsPatch") } },
          },
          responses: { "200": jsonResponse("Updated settings", ref("WorkspaceSettings")), "400": jsonResponse("Validation error") },
        },
      },
      "/api/workspace/export": {
        get: {
          tags: ["Settings & Privacy"],
          summary: "Export active workspace configuration and operational history with credentials masked (owner/admin only)",
          responses: {
            "200": jsonResponse("Secret-scrubbed workspace export JSON attachment"),
            "403": jsonResponse("Forbidden (requires owner/admin, unrestricted key, unsuspended workspace)"),
            "429": jsonResponse("Rate limit exceeded"),
          },
        },
      },
      "/api/me/export": {
        get: {
          tags: ["Settings & Privacy"],
          summary: "Export the signed-in user's GDPR account data",
          responses: {
            "200": jsonResponse("Personal account export JSON attachment"),
            "403": jsonResponse("Requires signed-in interactive session"),
          },
        },
      },
      "/api/oncall/schedules": {
        get: {
          tags: ["On-Call"],
          summary: "List on-call schedules in the workspace",
          responses: { "200": jsonResponse("On-call schedules") },
        },
      },
      "/api/oncall/now": {
        get: {
          tags: ["On-Call"],
          summary: "Get current on-call responders across schedules",
          responses: { "200": jsonResponse("Active on-call responders") },
        },
      },
      "/api/escalation-policies": {
        get: {
          tags: ["On-Call"],
          summary: "List escalation policies in the workspace",
          responses: { "200": jsonResponse("Escalation policies") },
        },
      },
      "/api/audit-events": {
        get: {
          tags: ["Audit"],
          summary: "Query append-only workspace audit log events",
          responses: { "200": jsonResponse("Audit event list") },
        },
      },
      "/api/regions": {
        get: {
          tags: ["Monitors"],
          summary: "List available monitoring check regions and deployment limits",
          responses: { "200": jsonResponse("Monitor probe regions") },
        },
      },
      "/api/probe-credentials": {
        get: {
          tags: ["Monitors"],
          summary: "List encrypted OAuth2 client-credentials and mTLS probe credentials (secrets always masked)",
          responses: { "200": jsonResponse("Masked probe credentials list") },
        },
        post: {
          tags: ["Monitors"],
          summary: "Create an encrypted OAuth2 client-credentials or mTLS client certificate credential (managers only)",
          responses: {
            "201": jsonResponse("Created probe credential (secrets masked)"),
            "400": jsonResponse("Validation or target error", ref("ErrorResponse")),
            "403": jsonResponse("Forbidden"),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Montral workspace API key (`mtl_...`) or OAuth access token.",
        },
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "better-auth.session_token",
          description: "Browser session cookie managed by Better Auth.",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: { type: "string" },
            code: { type: "string" },
          },
        },
        Monitor: {
          type: "object",
          required: ["id", "name", "type", "target", "status"],
          properties: {
            id: { type: "string", format: "uuid" },
            projectId: { type: "string", format: "uuid" },
            name: { type: "string" },
            type: { type: "string" },
            target: { type: "string" },
            status: { type: "string", enum: ["pending", "up", "degraded", "down", "paused"] },
            sloTargetPct: { type: ["number", "null"], minimum: 50, maximum: 99.999 },
            sloWindowDays: { type: ["integer", "null"], enum: [7, 30, 90, null] },
            sloBurnAlertsEnabled: { type: "boolean" },
            sloFastBurnThreshold: { type: ["number", "null"] },
            sloSlowBurnThreshold: { type: ["number", "null"] },
            expectedHeaderName: { type: ["string", "null"] },
            expectedHeaderValue: { type: ["string", "null"] },
            maxRedirects: { type: ["integer", "null"], minimum: 0, maximum: 10 },
            assertions: { type: ["array", "null"], maxItems: 16 },
            httpChain: { type: ["object", "null"] },
            grpcService: { type: ["string", "null"] },
            grpcTls: { type: "boolean" },
            probeCredentialId: { type: ["string", "null"], format: "uuid" },
            parentMonitorIds: { type: "array", items: { type: "string", format: "uuid" } },
            dependencyMode: { type: "string", enum: ["any", "all"] },
          },
        },
        MonitorCreateInput: {
          type: "object",
          required: ["name", "type"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 120 },
            type: { type: "string" },
            target: { type: "string" },
            intervalSec: { type: "integer", minimum: 60, maximum: 86400 },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 30000 },
            sloTargetPct: { type: "number", minimum: 50, maximum: 99.999 },
            sloWindowDays: { type: "integer", enum: [7, 30, 90] },
            expectedHeaderName: { type: "string" },
            expectedHeaderValue: { type: "string" },
            maxRedirects: { type: "integer", minimum: 0, maximum: 10 },
          },
        },
        WorkspaceSettings: {
          type: "object",
          required: ["alertLogRetentionDays", "checkRetentionDays", "incidentRetentionDays", "monthlyReport"],
          properties: {
            alertLogRetentionDays: { type: "integer", minimum: 1, maximum: 365 },
            checkRetentionDays: { type: "integer", minimum: 1, maximum: 365 },
            incidentRetentionDays: { type: "integer", minimum: 30, maximum: 3650 },
            monthlyReport: { type: "boolean" },
          },
        },
        WorkspaceSettingsPatch: {
          type: "object",
          properties: {
            alertLogRetentionDays: { type: "integer", minimum: 1, maximum: 365 },
            checkRetentionDays: { type: "integer", minimum: 1, maximum: 365 },
            incidentRetentionDays: { type: "integer", minimum: 30, maximum: 3650 },
            monthlyReport: { type: "boolean" },
          },
        },
      },
    },
  };
}
