import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ManagedProbeCredentialAuditEvent } from "../lib/operator-api";
import { ManagedProbeCredentialAuditView, ManagedProbeRegistrations } from "./ManagedProbeRegistrations";

describe("managed probe credential audit view", () => {
  it("shows lifecycle metadata while explaining the secret and execution boundary", () => {
    const events: ManagedProbeCredentialAuditEvent[] = [{
      id: "enrollment-1", versionId: "synthetic-version", action: "enrollment.consume", actorId: "probe-enrollment", createdAt: "2026-11-28T00:00:00.000Z",
    }, {
      id: "credential-2", versionId: "synthetic-version", action: "credential.activate", actorId: "operator-1", createdAt: "2026-11-28T00:01:00.000Z",
    }, {
      id: "credential-3", versionId: "synthetic-version", action: "credential.revoke_ack", actorId: "probe-revocation", createdAt: "2026-11-28T00:02:00.000Z",
    }];
    const html = renderToStaticMarkup(createElement(ManagedProbeCredentialAuditView, { region: "iad-east", events, error: "" }));
    expect(html).toContain("Credential lifecycle history");
    expect(html).toContain("enrollment.consume");
    expect(html).toContain("credential.activate");
    expect(html).toContain("credential.revoke_ack");
    expect(html).toContain("synthetic-version");
    expect(html).toContain("never displays credentials, ciphertext, encryption nonces, or enrollment tokens");
    expect(html).toContain("history does not mean monitoring is enabled");
  });

  it("shows a bounded empty state and safe errors", () => {
    expect(renderToStaticMarkup(createElement(ManagedProbeCredentialAuditView, { region: "iad-east", events: [], error: "" })))
      .toContain("No credential lifecycle events found for iad-east.");
    expect(renderToStaticMarkup(createElement(ManagedProbeCredentialAuditView, { region: "iad-east", events: [], error: "History unavailable" })))
      .toContain('role="alert"');
  });

  it("renders initial registration form and status shell cleanly without cached state", () => {
    const html = renderToStaticMarkup(createElement(ManagedProbeRegistrations, { onFailure: () => "failed" }));
    expect(html).toContain("Managed probe registrations");
    expect(html).toContain("Register metadata");
    expect(html).toContain("Loading managed probe registrations...");
  });
});
