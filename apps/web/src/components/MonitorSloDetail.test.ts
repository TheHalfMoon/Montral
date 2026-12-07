import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Monitor } from "../lib/api";
import { MonitorForm } from "./Monitors";

describe("MonitorForm Wave 1 HTTP assertions and SLO fields", () => {
  it("renders expected header, max redirects, and SLO fields for HTTP monitors", () => {
    const monitor = {
      id: "fixture-http",
      name: "API",
      type: "http",
      target: "https://example.com",
      method: "GET",
      expectedStatus: 200,
      intervalSec: 60,
      timeoutMs: 10000,
      failureThreshold: 3,
      status: "up",
      paused: false,
      lastCheckedAt: null,
      heartbeatToken: null,
      sloTargetPct: 99.9,
      sloWindowDays: 30,
      expectedHeaderName: "X-Health",
      expectedHeaderValue: "ok",
      maxRedirects: 3,
    } as Monitor;
    const html = renderToStaticMarkup(createElement(MonitorForm, { monitor, onClose() {}, onSaved() {} }));
    expect(html).toContain("Expected header name (optional)");
    expect(html).toContain('value="X-Health"');
    expect(html).toContain("Expected header value (optional)");
    expect(html).toContain('value="ok"');
    expect(html).toContain("Max redirects (optional, 0–10)");
    expect(html).toContain('value="3"');
    expect(html).toContain("SLO target % (optional)");
    expect(html).toContain('value="99.9"');
    expect(html).toContain('step="0.001"');
  });

  it("hides HTTP-only header/redirect fields for TCP monitors while keeping SLO fields", () => {
    const monitor = {
      id: "fixture-tcp",
      name: "TCP",
      type: "tcp",
      target: "1.1.1.1:443",
      method: "GET",
      expectedStatus: 200,
      intervalSec: 60,
      timeoutMs: 10000,
      failureThreshold: 3,
      status: "up",
      paused: false,
      lastCheckedAt: null,
      heartbeatToken: null,
    } as Monitor;
    const html = renderToStaticMarkup(createElement(MonitorForm, { monitor, onClose() {}, onSaved() {} }));
    expect(html).not.toContain("Expected header name (optional)");
    expect(html).not.toContain("Max redirects (optional, 0–10)");
    expect(html).toContain("SLO target % (optional)");
  });
});
