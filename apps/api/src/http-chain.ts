import type { HttpChainConfig, HttpChainStep } from "@montral/repo";
import type { PinnedTlsOptions } from "./pinnedfetch";
import type { CheckOutcome } from "./checker";
import { HTTP_METHODS, MAX_REQUEST_BODY_BYTES, methodAllowsBody } from "./http-request";
import {
  assertionsProblem,
  clip,
  evaluateAssertions,
  jsonPathProblem,
  jsonStringForm,
  parseJsonPath,
  resolveJsonPath,
} from "./json-assertion";
import { BlockedTarget, checkUserAgent, guardedFetch, readCapped, targetProblem } from "./netguard";

export const MAX_CHAIN_STEPS = 5;
export const MAX_CHAIN_EXTRACTIONS_PER_STEP = 8;
export const MAX_CHAIN_TOTAL_VARS = 16;
export const MAX_CHAIN_STEP_BODY_BYTES = 262_144;
export const MAX_CHAIN_VAR_CHARS = 2_048;
export const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const VAR_PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,31})\s*\}\}/g;
const FORBIDDEN_INTERPOLATED_HEADER = /^(?:host|content-length)$/i;

export async function httpChainProblem(chain: HttpChainConfig | null | undefined): Promise<string | null> {
  if (!chain || typeof chain !== "object" || Array.isArray(chain)) {
    return "httpChain configuration object is required for http_chain monitors";
  }
  if (!Array.isArray(chain.steps) || chain.steps.length < 1 || chain.steps.length > MAX_CHAIN_STEPS) {
    return `httpChain.steps must contain 1 to ${MAX_CHAIN_STEPS} steps`;
  }
  if (chain.timeoutMs !== undefined && (!Number.isInteger(chain.timeoutMs) || chain.timeoutMs < 1000 || chain.timeoutMs > 30000)) {
    return "httpChain.timeoutMs must be between 1000 and 30000";
  }
  const definedVars = new Set<string>();
  let totalExtracts = 0;
  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i];
    const tag = `Step ${i + 1}`;
    if (!step || typeof step !== "object") return `${tag}: invalid step`;
    if (!(HTTP_METHODS as readonly string[]).includes(step.method)) return `${tag}: unsupported HTTP method`;
    if (!step.url || typeof step.url !== "string" || step.url.length > 2048) return `${tag}: valid url is required`;
    // Replace placeholders in static target check only when the scheme+host prefix itself is already explicit http(s)://
    const sampleUrl = step.url.replace(VAR_PLACEHOLDER_RE, "placeholder");
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(sampleUrl);
    } catch {
      return `${tag}: url must be an absolute http:// or https:// URL`;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return `${tag}: only http:// and https:// URLs are allowed`;
    }
    // Never allow {{var}} to alter the scheme or hostname into a different SSRF target unless runtime re-checks (runtime always re-checks too).
    if (!step.url.includes("{{")) {
      const targetErr = await targetProblem("http", step.url);
      if (targetErr) return `${tag}: ${targetErr}`;
    } else {
      // Static authority host check even before runtime interpolation when host itself has no template
      const schemeHost = /^https?:\/\/([^/?#]+)/i.exec(step.url)?.[1] ?? "";
      if (!schemeHost.includes("{{")) {
        const targetErr = await targetProblem("http", parsedUrl.origin);
        if (targetErr) return `${tag}: ${targetErr}`;
      }
    }
    if (step.body != null && !methodAllowsBody(step.method)) {
      return `${tag}: ${step.method} requests must not carry a body`;
    }
    if (typeof step.body === "string" && new TextEncoder().encode(step.body).byteLength > MAX_REQUEST_BODY_BYTES) {
      return `${tag}: request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`;
    }
    if (step.expectedStatus !== undefined && (!Number.isInteger(step.expectedStatus) || step.expectedStatus < 100 || step.expectedStatus > 599)) {
      return `${tag}: expectedStatus must be between 100 and 599`;
    }
    if (step.maxRedirects !== undefined && step.maxRedirects !== null && (!Number.isInteger(step.maxRedirects) || step.maxRedirects < 0 || step.maxRedirects > 10)) {
      return `${tag}: maxRedirects must be between 0 and 10`;
    }
    if (step.headers) {
      for (const [k, v] of Object.entries(step.headers)) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/.test(k) || FORBIDDEN_INTERPOLATED_HEADER.test(k)) {
          return `${tag}: header "${clip(k)}" is invalid or reserved`;
        }
        if (typeof v !== "string" || v.length > 2000 || /[\r\n\u0000]/.test(v)) {
          return `${tag}: header value for "${clip(k)}" is invalid`;
        }
      }
    }
    const assertErr = assertionsProblem(step.assertions, step.method);
    if (assertErr) return `${tag}: ${assertErr}`;
    if (step.extract) {
      if (!Array.isArray(step.extract) || step.extract.length > MAX_CHAIN_EXTRACTIONS_PER_STEP) {
        return `${tag}: at most ${MAX_CHAIN_EXTRACTIONS_PER_STEP} extractions per step`;
      }
      totalExtracts += step.extract.length;
      if (totalExtracts > MAX_CHAIN_TOTAL_VARS) return `httpChain defines more than ${MAX_CHAIN_TOTAL_VARS} extractions`;
      for (const ex of step.extract) {
        if (!ex || (ex.from !== "json" && ex.from !== "header")) return `${tag}: extract.from must be json or header`;
        if (ex.from === "json") {
          if (step.method === "HEAD") return `${tag}: HEAD step cannot extract JSON`;
          const jp = jsonPathProblem(ex.path);
          if (jp || !ex.path) return `${tag}: ${jp ?? "extract.path is required"}`;
        } else if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/.test(ex.path ?? "")) {
          return `${tag}: invalid extract header name`;
        }
        if (!VAR_NAME_RE.test(ex.as ?? "")) return `${tag}: extract.as must match ${VAR_NAME_RE.source}`;
        definedVars.add(ex.as);
      }
    }
  }
  void definedVars;
  return null;
}

function interpolateText(raw: string, vars: Map<string, string>, headerSafe: boolean): string {
  return raw.replace(VAR_PLACEHOLDER_RE, (_, name: string) => {
    const v = vars.get(name) ?? "";
    if (headerSafe && /[\r\n\u0000]/.test(v)) {
      throw new Error("Extracted variable contains forbidden header control characters");
    }
    return v;
  });
}

function interpolateUrl(raw: string, vars: Map<string, string>, isHeader = false): string {
  const out = raw.replace(VAR_PLACEHOLDER_RE, (_, name: string) => {
    const v = vars.get(name) ?? "";
    if (/[\r\n\u0000]/.test(v)) {
      throw new Error("Extracted variable contains forbidden control characters");
    }
    return v;
  });
  void isHeader;
  const u = new URL(out);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Chain step URL must use http:// or https://");
  }
  return u.toString();
}

export async function runHttpChain(
  chain: HttpChainConfig,
  totalTimeoutMs: number,
  started: number,
  auth?: { headers?: Record<string, string>; tls?: PinnedTlsOptions },
): Promise<CheckOutcome> {
  const boundedTimeout = Math.min(Math.max(1000, chain.timeoutMs ?? totalTimeoutMs), 30_000);
  const signal = AbortSignal.timeout(boundedTimeout);
  const vars = new Map<string, string>();
  let totalDnsMs = 0;
  let totalConnectMs = 0;
  let totalTlsMs = 0;
  let totalTtfbMs = 0;
  let hasDns = false;
  let hasConnect = false;
  let hasTls = false;
  let hasTtfb = false;
  let lastStatusCode: number | undefined;

  const accumTimings = (t?: { dnsMs?: number; connectMs?: number; tlsMs?: number; ttfbMs?: number }) => {
    if (!t) return;
    if (t.dnsMs !== undefined) { totalDnsMs += t.dnsMs; hasDns = true; }
    if (t.connectMs !== undefined) { totalConnectMs += t.connectMs; hasConnect = true; }
    if (t.tlsMs !== undefined) { totalTlsMs += t.tlsMs; hasTls = true; }
    if (t.ttfbMs !== undefined) { totalTtfbMs += t.ttfbMs; hasTtfb = true; }
  };
  const timingSummary = () => ({
    ...(hasDns ? { dnsMs: totalDnsMs } : {}),
    ...(hasConnect ? { connectMs: totalConnectMs } : {}),
    ...(hasTls ? { tlsMs: totalTlsMs } : {}),
    ...(hasTtfb ? { ttfbMs: totalTtfbMs } : {}),
  });

  for (let i = 0; i < chain.steps.length; i++) {
    const step: HttpChainStep = chain.steps[i];
    const stepLabel = step.name?.trim() ? `Step ${i + 1} (${clip(step.name.trim())})` : `Step ${i + 1} (${step.method})`;
    const stepStarted = Date.now();
    let stepUrl: string;
    try {
      stepUrl = interpolateUrl(step.url, vars);
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - started, ...timingSummary(), error: `${stepLabel}: ${(e as Error).message}` };
    }
    const headers = new Headers({ "user-agent": checkUserAgent(), accept: "*/*", ...(auth?.headers ?? {}) });
    if (step.headers) {
      try {
        for (const [k, v] of Object.entries(step.headers)) {
          if (FORBIDDEN_INTERPOLATED_HEADER.test(k)) continue;
          headers.set(k, interpolateText(v, vars, true));
        }
      } catch (e) {
        return { ok: false, latencyMs: Date.now() - started, ...timingSummary(), error: `${stepLabel}: ${(e as Error).message}` };
      }
    }
    headers.delete("content-length");
    const stepBody = step.body != null && methodAllowsBody(step.method) ? interpolateText(step.body, vars, false) : undefined;
    const expected = step.expectedStatus ?? 200;
    const expectRedirect = [301, 302, 303, 307, 308].includes(expected);

    let fetched: Awaited<ReturnType<typeof guardedFetch>>;
    try {
      fetched = await guardedFetch(
        stepUrl,
        { method: step.method, headers, body: stepBody, signal },
        { follow: !expectRedirect, protectBody: true, maxRedirects: step.maxRedirects, tls: auth?.tls },
      );
    } catch (e) {
      if (e instanceof BlockedTarget) {
        return { ok: false, latencyMs: Date.now() - started, ...timingSummary(), error: `${stepLabel}: ${e.message}` };
      }
      throw e;
    }
    const { res, timings } = fetched;
    accumTimings(timings);
    lastStatusCode = res.status;
    const stepLatencyMs = Date.now() - stepStarted;
    const statusOk = res.status === expected || (expected === 200 && res.status >= 200 && res.status < 300);

    const needsBody =
      step.method !== "HEAD" &&
      (Boolean(step.assertions?.some((a) => a.source === "body" || a.source === "json")) ||
        Boolean(step.extract?.some((e) => e.from === "json")));

    if (!statusOk) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        statusCode: lastStatusCode,
        latencyMs: Date.now() - started,
        ...timingSummary(),
        error: `${stepLabel}: Expected ${expected}, got ${res.status}`,
      };
    }

    let bodyText = "";
    let parsedJson: unknown;
    let jsonParseError = false;
    if (needsBody) {
      const hasJson =
        Boolean(step.assertions?.some((a) => a.source === "json")) || Boolean(step.extract?.some((e) => e.from === "json"));
      bodyText = await readCapped(res, hasJson ? MAX_CHAIN_STEP_BODY_BYTES + 1 : MAX_CHAIN_STEP_BODY_BYTES, signal);
      if (hasJson) {
        if (new TextEncoder().encode(bodyText).byteLength > MAX_CHAIN_STEP_BODY_BYTES) {
          return {
            ok: false,
            statusCode: lastStatusCode,
            latencyMs: Date.now() - started,
            ...timingSummary(),
            error: `${stepLabel}: Response exceeded ${MAX_CHAIN_STEP_BODY_BYTES} bytes`,
          };
        }
        try {
          parsedJson = JSON.parse(bodyText);
        } catch {
          jsonParseError = true;
        }
      }
    } else {
      await res.body?.cancel().catch(() => {});
    }

    if (step.assertions?.length) {
      const assertErr = evaluateAssertions(step.assertions, {
        status: res.status,
        latencyMs: stepLatencyMs,
        headers: res.headers,
        body: bodyText,
        parsedJson,
        jsonParseError,
      });
      if (assertErr) {
        return {
          ok: false,
          statusCode: lastStatusCode,
          latencyMs: Date.now() - started,
          ...timingSummary(),
          error: `${stepLabel}: ${assertErr}`,
        };
      }
    }

    if (step.extract?.length) {
      for (const ex of step.extract) {
        let extracted: string | undefined;
        if (ex.from === "header") {
          const val = res.headers.get(ex.path);
          if (val !== null) extracted = val;
        } else {
          if (jsonParseError) {
            return {
              ok: false,
              statusCode: lastStatusCode,
              latencyMs: Date.now() - started,
              ...timingSummary(),
              error: `${stepLabel}: Response is not valid JSON for extraction`,
            };
          }
          const jp = parseJsonPath(ex.path);
          if (!("error" in jp)) {
            const rawVal = resolveJsonPath(parsedJson, jp.segments);
            if (rawVal !== undefined) extracted = jsonStringForm(rawVal);
          }
        }
        if (extracted === undefined) {
          return {
            ok: false,
            statusCode: lastStatusCode,
            latencyMs: Date.now() - started,
            ...timingSummary(),
            error: `${stepLabel}: Extraction source not found`,
          };
        }
        if (extracted.length > MAX_CHAIN_VAR_CHARS) {
          return {
            ok: false,
            statusCode: lastStatusCode,
            latencyMs: Date.now() - started,
            ...timingSummary(),
            error: `${stepLabel}: Extracted value exceeds ${MAX_CHAIN_VAR_CHARS} characters`,
          };
        }
        vars.set(ex.as, extracted);
      }
    }
  }

  return { ok: true, statusCode: lastStatusCode, latencyMs: Date.now() - started, ...timingSummary() };
}
