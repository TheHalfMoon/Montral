import { describe, expect, it } from "vitest";
import { buildOpenApiSpec } from "./openapi";

describe("buildOpenApiSpec", () => {
  it("emits valid OpenAPI 3.1.0 structure covering core Montral endpoints", () => {
    const spec = buildOpenApiSpec("https://status.example.com");
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("Montral API");
    expect(spec.servers).toEqual([{ url: "https://status.example.com" }]);
    expect(spec.components.securitySchemes).toHaveProperty("bearerAuth");
    expect(spec.components.securitySchemes).toHaveProperty("sessionCookie");

    const paths = Object.keys(spec.paths);
    for (const expectedPath of [
      "/api/openapi.json",
      "/api/monitors",
      "/api/monitors/{id}",
      "/api/incidents",
      "/api/channels/{id}/rotate-secret",
      "/api/alert-log/{id}/replay",
      "/api/hooks/inboxes/{id}/rotate-token",
      "/api/public/status/{slug}/atom.xml",
      "/api/settings",
      "/api/workspace/export",
      "/api/me/export",
      "/api/oncall/schedules",
      "/api/oncall/now",
      "/api/regions",
    ]) {
      expect(paths).toContain(expectedPath);
    }
    expect(paths).not.toContain("/api/oncall");
    expect(paths).not.toContain("/api/probes");
    expect(spec.paths["/api/monitors/{id}"].delete.responses).toHaveProperty("204");
    expect(() => JSON.stringify(spec)).not.toThrow();
  });
});
