import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { activeWebhookSecrets, computeRetryDelaySec, signStandardWebhook } from "./alerts";
import { buildAtom, buildLlmsTxt, FEED_LIMIT } from "./status-feeds";

const nasty = `Acme & Co <script>"quoted"</script> 'single'`;
const at = (min: number) => new Date(Date.UTC(2026, 5, 1) + min * 60_000);

describe("Standard Webhooks signing & active secret window", () => {
  it("emits Standard Webhooks headers and dual signatures for active rotated keys", async () => {
    const rawPrimary = Buffer.from("wave2-hmac-primary-material-01");
    const primary = `whsec_${rawPrimary.toString("base64")}`;
    const prev = "wave2-utf8-prev";
    const body = JSON.stringify({ kind: "incident.opened", incident: { id: "inc-1" } });

    const headers = await signStandardWebhook(body, [primary, prev], { id: "msg_test_1", timestamp: 1796600000 });
    expect(headers["webhook-id"]).toBe("msg_test_1");
    expect(headers["webhook-timestamp"]).toBe("1796600000");

    const sigs = headers["webhook-signature"].split(" ");
    expect(sigs).toHaveLength(2);

    const expectedPrimary = `v1,${createHmac("sha256", rawPrimary).update(`msg_test_1.1796600000.${body}`).digest("base64")}`;
    const expectedPrev = `v1,${createHmac("sha256", Buffer.from(prev, "utf8")).update(`msg_test_1.1796600000.${body}`).digest("base64")}`;
    expect(sigs[0]).toBe(expectedPrimary);
    expect(sigs[1]).toBe(expectedPrev);
  });

  it("includes previousSecret only while previousSecretExpiresAt is in the future", () => {
    const now = Date.UTC(2026, 6, 1, 12, 0, 0);
    expect(activeWebhookSecrets({
      secret: "cur-val",
      previousSecret: "prev-val",
      previousSecretExpiresAt: new Date(now + 60_000).toISOString(),
    }, now)).toEqual(["cur-val", "prev-val"]);

    expect(activeWebhookSecrets({
      secret: "cur-val",
      previousSecret: "prev-val",
      previousSecretExpiresAt: new Date(now - 1).toISOString(),
    }, now)).toEqual(["cur-val"]);

    expect(activeWebhookSecrets({
      secret: "cur-val",
      previousSecret: "prev-val",
      previousSecretExpiresAt: "not-a-date",
    }, now)).toEqual(["cur-val"]);
  });

  it("computes bounded exponential backoff with ±15% jitter", () => {
    expect(computeRetryDelaySec(1, () => 0)).toBe(51);
    expect(computeRetryDelaySec(1, () => 0.5)).toBe(60);
    expect(computeRetryDelaySec(1, () => 1)).toBe(69);

    expect(computeRetryDelaySec(2, () => 0)).toBe(255);
    expect(computeRetryDelaySec(2, () => 0.5)).toBe(300);
    expect(computeRetryDelaySec(2, () => 1)).toBe(345);

    expect(computeRetryDelaySec(3, () => 0.5)).toBe(1500);
    expect(computeRetryDelaySec(10, () => 0.5)).toBe(3600);
    expect(computeRetryDelaySec(10, () => 1)).toBe(4140);
  });
});

describe("RFC 4287 Atom status feed", () => {
  it("builds valid escaped Atom 1.0 XML ordered newest first and capped at FEED_LIMIT", () => {
    const xml = buildAtom({
      title: nasty,
      link: "https://status.example.com/status/acme?x=1&y=2",
      feedUrl: "https://status.example.com/api/public/status/acme/atom.xml",
      incidents: [{ id: "i1", title: nasty, status: "investigating", startedAt: at(2), updates: [{ body: "<b>outage</b> & lag", status: "investigating" }] }],
      maintenance: [{ id: "m1", name: "DB <b>upgrade</b>", startsAt: at(10), endsAt: at(70) }],
    });
    expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(xml).toContain('<link href="https://status.example.com/api/public/status/acme/atom.xml" rel="self" type="application/atom+xml" />');
    expect(xml).toContain("<id>urn:montral:maintenance:m1</id>");
    expect(xml).toContain("<id>urn:montral:incident:i1</id>");
    expect(xml).toContain("Acme &amp; Co &lt;script&gt;");
    expect(xml).not.toContain("<script>");
    expect(xml).not.toContain("<b>");
    expect(xml.indexOf("urn:montral:maintenance:m1")).toBeLessThan(xml.indexOf("urn:montral:incident:i1"));

    const manyInc = Array.from({ length: 40 }, (_, n) => ({ id: `i${n}`, title: `I${n}`, status: "resolved", startedAt: at(n), updates: [] }));
    const manyMaint = Array.from({ length: 40 }, (_, n) => ({ id: `m${n}`, name: `M${n}`, startsAt: at(100 + n), endsAt: at(200 + n) }));
    const capped = buildAtom({ title: "T", link: "https://x.example", incidents: manyInc, maintenance: manyMaint });
    expect(capped.match(/<entry>/g)).toHaveLength(FEED_LIMIT);
  });

  it("mentions atom.xml in llms.txt alongside rss.xml", () => {
    const txt = buildLlmsTxt({
      title: "Acme",
      link: "https://x.example/status/a",
      api: "https://x.example/api/public/status/a",
      overall: "Operational",
      components: [],
      incidents: [],
      maintenance: [],
      mcp: null,
    });
    expect(txt).toContain("- [RSS feed](https://x.example/api/public/status/a/rss.xml)");
    expect(txt).toContain("- [Atom feed](https://x.example/api/public/status/a/atom.xml)");
  });
});
