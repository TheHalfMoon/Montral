import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { HTTP_ASSERTION_CAPABILITY, HTTP_METHODS, HTTP_REQUEST_CAPABILITY, requestBodyProblem } from "../../api/src/http-request";
import { runCheck, type CheckInput } from "../../api/src/checker";
import { HTTP_MULTI_ASSERTION_CAPABILITY, JSON_ASSERTION_CAPABILITY, JSON_MATCH_MODES, MAX_JSON_EXPECTED_LENGTH, type MonitorAssertion, assertionsProblem, jsonPathProblem } from "../../api/src/json-assertion";
import { targetProblem } from "../../api/src/netguard";
import {
  KEY_VERSION_HEADER,
  MAX_SKEW_SEC,
  NONCE_HEADER,
  NonceReplayCache,
  PROBE_V2_NONCE,
  PROBE_V2_UUID_V4,
  PROBE_VALIDATION_TYPE,
  PROTOCOL_VERSION_HEADER,
  PROTOCOL_VERSION_V2,
  REGION_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  probeCredentialProofBody,
  probeV2Transcript,
  signProbe,
  verifyProbeWithRotation,
} from "../../api/src/probe-protocol";
import type { ManagedProbeCredentialStore } from "./managed-credential-store";

/**
 * Bounds the signed envelope, which is read before the signature can be checked: a 16 KiB request body (escaped) plus
 * custom headers fit with room to spare, and an unsigned caller cannot make a probe buffer more.
 */
export const MAX_BODY_BYTES = 64 * 1024;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** The scheduler's request, or the reason it is not acceptable. Only the types a probe runs; nothing else is let through. */
export function parseCheck(raw: unknown): { input: CheckInput } | { error: string } {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "Expected a JSON object" };
  if (o.type !== "http" && o.type !== "tcp" && o.type !== "websocket") return { error: "type must be http, tcp or websocket" };
  if (typeof o.target !== "string" || !o.target || o.target.length > 2048) return { error: "target is required" };
  const method = o.method ?? "GET";
  if (typeof method !== "string" || !(HTTP_METHODS as readonly string[]).includes(method)) return { error: "Unsupported HTTP method" };
  const requestBody = o.requestBody ?? null;
  if (requestBody !== null && typeof requestBody !== "string") return { error: "requestBody must be a string" };
  const problem = requestBodyProblem({ type: o.type, method, requestBody });
  if (problem) return { error: problem };
  const expectedStatus = o.expectedStatus ?? 200;
  if (!Number.isInteger(expectedStatus) || (expectedStatus as number) < 100 || (expectedStatus as number) > 599) return { error: "expectedStatus is out of range" };
  const timeoutMs = o.timeoutMs ?? 10000;
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 30000) return { error: "timeoutMs must be between 1000 and 30000" };
  const keyword = o.keyword ?? null;
  if (keyword !== null && (typeof keyword !== "string" || keyword.length > 500)) return { error: "keyword must be a string" };
  const keywordMode = o.keywordMode ?? "contains";
  if (keywordMode !== "contains" && keywordMode !== "absent") return { error: "keywordMode must be contains or absent" };
  const expectedLocation = o.expectedLocation ?? null;
  if (expectedLocation !== null && (typeof expectedLocation !== "string" || expectedLocation.length > 2048)) return { error: "expectedLocation must be a string" };
  const headers = o.headers ?? {};
  if (typeof headers !== "object" || Array.isArray(headers) || headers === null) return { error: "headers must be an object" };
  const entries = Object.entries(headers as Record<string, unknown>);
  if (entries.length > 50 || entries.some(([k, v]) => typeof v !== "string" || k.length > 100 || v.length > 2000)) return { error: "headers are not acceptable" };
  const wsMessage = o.wsMessage ?? null;
  if (wsMessage !== null && (typeof wsMessage !== "string" || wsMessage.length > 2000)) return { error: "wsMessage must be a string" };
  const jsonPath = o.jsonPath ?? null;
  if (jsonPath !== null && typeof jsonPath !== "string") return { error: "jsonPath must be a string" };
  const badPath = jsonPathProblem(jsonPath);
  if (badPath) return { error: badPath };
  const jsonExpected = o.jsonExpected ?? null;
  if (jsonExpected !== null && (typeof jsonExpected !== "string" || jsonExpected.length > MAX_JSON_EXPECTED_LENGTH)) return { error: "jsonExpected must be a string" };
  const jsonMatch = o.jsonMatch ?? "equals";
  if (!(JSON_MATCH_MODES as readonly unknown[]).includes(jsonMatch)) return { error: "jsonMatch must be equals, contains or exists" };
  const expectedHeaderName = o.expectedHeaderName ?? null;
  if (expectedHeaderName !== null && (typeof expectedHeaderName !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/.test(expectedHeaderName))) {
    return { error: "expectedHeaderName must be a valid HTTP header name" };
  }
  const expectedHeaderValue = o.expectedHeaderValue ?? null;
  if (expectedHeaderValue !== null && (typeof expectedHeaderValue !== "string" || expectedHeaderValue.length > 500 || /[\r\n]/.test(expectedHeaderValue))) {
    return { error: "expectedHeaderValue must be a single-line string up to 500 characters" };
  }
  const maxRedirects = o.maxRedirects ?? null;
  if (maxRedirects !== null && (typeof maxRedirects !== "number" || !Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10)) {
    return { error: "maxRedirects must be an integer between 0 and 10" };
  }
  const assertions = o.assertions ?? null;
  if (assertions !== null) {
    if (!Array.isArray(assertions)) return { error: "assertions must be an array" };
    const badAssert = assertionsProblem(assertions as MonitorAssertion[], method);
    if (badAssert) return { error: badAssert };
  }
  return {
    input: {
      type: o.type, target: o.target, method, expectedStatus: expectedStatus as number, timeoutMs: timeoutMs as number,
      keyword: keyword as string | null, keywordMode, expectedLocation: expectedLocation as string | null,
      expectedHeaderName: expectedHeaderName as string | null, expectedHeaderValue: expectedHeaderValue as string | null,
      maxRedirects: maxRedirects as number | null,
      ...(assertions ? { assertions: assertions as MonitorAssertion[] } : {}),
      headers: Object.fromEntries(entries) as Record<string, string>,
      wsMessage: wsMessage as string | null, requestBody,
      jsonPath: jsonPath as string | null, jsonExpected: jsonExpected as string | null, jsonMatch: jsonMatch as string,
    },
  };
}

/**
 * One check on request. The same code answers on every platform (Vercel function, plain Node server); only the thin
 * adapters around it differ. Nothing here depends on where it runs, so the region a result comes from is the place the
 * function is deployed to.
 */
const PROBE_CAPABILITIES = [HTTP_REQUEST_CAPABILITY, JSON_ASSERTION_CAPABILITY, HTTP_ASSERTION_CAPABILITY, HTTP_MULTI_ASSERTION_CAPABILITY];

export async function handleProbe(
  req: Request,
  o: {
    secret: string | undefined;
    previousSecret?: string;
    previousExpiresAt?: string;
    region?: string;
    managedCredentialStore?: ManagedProbeCredentialStore;
    nonceCache?: NonceReplayCache;
  },
): Promise<Response> {
  if (req.method === "GET") return json(200, { ok: true, region: o.region ?? null, capabilities: [...PROBE_CAPABILITIES] });
  if (req.method !== "POST") return json(405, { error: "POST a check to this endpoint" });
  const protocolVersion = req.headers.get(PROTOCOL_VERSION_HEADER);
  if (protocolVersion !== null && protocolVersion !== PROTOCOL_VERSION_V2) {
    return json(401, { error: "Unsupported probe protocol version" });
  }
  if (protocolVersion === PROTOCOL_VERSION_V2 && !o.managedCredentialStore) {
    return json(401, { error: "Managed probe credential authentication is not enabled" });
  }
  if (o.managedCredentialStore && protocolVersion !== PROTOCOL_VERSION_V2) {
    return json(401, { error: "Managed probe requires protocol v2" });
  }
  if (protocolVersion === null && !o.secret) return json(503, { error: "Probe has no PROBE_SECRET configured" });
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES) return json(413, { error: "Request too large" });
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { error: "Request too large" });

  let v2Verified = false;
  if (protocolVersion === PROTOCOL_VERSION_V2) {
    const store = o.managedCredentialStore!;
    const region = o.region ?? store.regionId;
    const reqRegion = req.headers.get(REGION_HEADER);
    const keyVersion = req.headers.get(KEY_VERSION_HEADER);
    const nonce = req.headers.get(NONCE_HEADER);
    const timestamp = req.headers.get(TIMESTAMP_HEADER);
    const signature = req.headers.get(SIGNATURE_HEADER);
    if (!region || reqRegion !== region || region !== store.regionId ||
        !keyVersion || !PROBE_V2_UUID_V4.test(keyVersion) ||
        !nonce || !PROBE_V2_NONCE.test(nonce) ||
        !timestamp || !/^\d{1,12}$/.test(timestamp) ||
        !signature || !/^[0-9a-f]{64}$/i.test(signature)) {
      return json(401, { error: "Bad or expired signature" });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = Number(timestamp);
    if (Math.abs(nowSec - ts) > MAX_SKEW_SEC) return json(401, { error: "Bad or expired signature" });
    if (o.nonceCache?.has(region, keyVersion, nonce, nowSec)) return json(401, { error: "Bad or expired signature" });
    const pathname = new URL(req.url).pathname;
    const bodySha256 = createHash("sha256").update(text).digest("hex");
    const transcript = probeV2Transcript({
      method: "POST", path: pathname, bodySha256, region, keyVersion, timestampSec: ts, nonce,
    });
    const supplied = Buffer.from(signature.toLowerCase(), "hex");
    const verified = await store.withSigningCredential(keyVersion, Date.now(), (credential) => {
      const expected = createHmac("sha256", credential).update(transcript).digest();
      try { return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied); }
      finally { expected.fill(0); }
    });
    supplied.fill(0);
    if (verified !== true) return json(401, { error: "Bad or expired signature" });
    o.nonceCache?.record(region, keyVersion, nonce, nowSec);
    v2Verified = true;
  } else {
    const verified = await verifyProbeWithRotation(o.secret!, o.previousSecret, o.previousExpiresAt, { timestamp: req.headers.get(TIMESTAMP_HEADER), signature: req.headers.get(SIGNATURE_HEADER), body: text });
    if (!verified) return json(401, { error: "Bad or expired signature" });
  }

  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return json(400, { error: "Body is not valid JSON" }); }
  if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).type === PROBE_VALIDATION_TYPE) {
    if (v2Verified) return json(400, { error: "Unsupported validation check on managed v2 request" });
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).length !== 2 || typeof value.challenge !== "string" || !/^[0-9a-f]{64}$/.test(value.challenge))
      return json(400, { error: "Invalid probe credential challenge" });
    const timestamp = req.headers.get(TIMESTAMP_HEADER)!;
    const region = o.region ?? null;
    const capabilities = [...PROBE_CAPABILITIES];
    return json(200, {
      ok: true, region, challenge: value.challenge, capabilities,
      signature: await signProbe(o.secret!, Number(timestamp), probeCredentialProofBody(region, value.challenge, capabilities)),
    });
  }
  const parsed = parseCheck(raw);
  if ("error" in parsed) return json(400, { error: parsed.error });
  // a signed request is still not allowed to aim the probe at a private address
  const blocked = await targetProblem(parsed.input.type, parsed.input.target);
  if (blocked) return json(400, { error: blocked, code: "target_not_allowed" });
  const outcome = await runCheck(parsed.input);
  return json(200, outcome);
}
