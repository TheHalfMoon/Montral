/**
 * JSON response-body assertions for HTTP monitors: one value, picked out of the parsed body by a small path, compared
 * with an expected text. The path language is a deliberately tiny, safe subset of JSONPath (no filters, wildcards,
 * slices, recursion or script): dot keys, bracket indexes and quoted bracket keys. It is parsed here by hand; nothing is
 * evaluated and no JSONPath library is involved. Kept identical for REST, MCP, imports, local checks and remote probes.
 */

import type { AssertionOp, AssertionSource, MonitorAssertion } from "@montral/repo";
export type { MonitorAssertion };

export const JSON_MATCH_MODES = ["equals", "contains", "exists"] as const;
export type JsonMatch = (typeof JSON_MATCH_MODES)[number];
export const ASSERTION_SOURCES: readonly AssertionSource[] = ["status", "header", "body", "json", "latency"];
export const ASSERTION_OPS: readonly AssertionOp[] = ["equals", "contains", "exists", "regex", "gt", "lt", "gte", "lte"];
export const MAX_ASSERTIONS = 16;
export const MAX_REGEX_LENGTH = 128;
export const MAX_REGEX_INPUT_CHARS = 8_192;
export const HTTP_MULTI_ASSERTION_CAPABILITY = "http-assertions-v2";
export const MAX_JSON_PATH_LENGTH = 200;
export const MAX_JSON_EXPECTED_LENGTH = 500;
/** Segments one path may have; a deeper value cannot be asserted on. */
export const MAX_JSON_PATH_DEPTH = 32;
/** Probes advertise this once they run JSON assertions; older ones would ignore the fields and pass every check. */
export const JSON_ASSERTION_CAPABILITY = "http-json-assertion-v1";
/** How much of a value (or path, or expected text) an error message shows: a response body must not leak into it. */
const SHOWN = 80;

/** A key of an object (string) or an index into an array (number). */
export type JsonPathSegment = string | number;

/** Unquoted keys: letters, digits, `_`, `-` and `$`. Anything else (spaces, dots, brackets…) needs `["…"]`. */
const BARE = /^[A-Za-z0-9_$-]+/;
/** A JSON string literal: the quoted key of `["…"]`, decoded with JSON.parse so escapes mean what they mean in JSON. */
const QUOTED = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"/;
/** An array index: 0, or digits without a leading zero. */
const INDEX = /^(?:0|[1-9][0-9]{0,8})\]/;

/**
 * The segments of `path`, or why it is not a path this subset accepts. Grammar: optional `$` (then `.` or `[`), a first
 * bare key or bracket, then any of `.key`, `[index]`, `["quoted key"]`. `status`, `$.data.items[0].state` and
 * `["key with space"].ok` are paths; `$` alone, `a..b`, `a.`, `[-1]`, `[*]`, `['x']` and `a[0` are not.
 */
export function parseJsonPath(path: string): { segments: JsonPathSegment[] } | { error: string } {
  if (path.length > MAX_JSON_PATH_LENGTH) return { error: `JSON path is longer than ${MAX_JSON_PATH_LENGTH} characters` };
  let rest = path;
  if (rest.startsWith("$")) {
    // `$` followed by a bare key character is the key `$…`, not the root
    if (rest.startsWith("$.")) rest = rest.slice(2);
    else if (rest.startsWith("$[")) rest = rest.slice(1);
    else if (rest === "$") return { error: "JSON path must name a key or index after $" };
  }
  const segments: JsonPathSegment[] = [];
  const bad = (why: string) => ({ error: `Invalid JSON path at character ${path.length - rest.length + 1}: ${why}` });
  let first = true;
  while (rest.length) {
    if (rest.startsWith("[")) {
      rest = rest.slice(1);
      const quoted = QUOTED.exec(rest);
      if (quoted) {
        rest = rest.slice(quoted[0].length);
        if (!rest.startsWith("]")) return bad('expected ] after the quoted key');
        segments.push(JSON.parse(quoted[0]) as string);
        rest = rest.slice(1);
      } else {
        const index = INDEX.exec(rest);
        if (!index) return bad('use [0] for an index or ["key"] for a key');
        segments.push(Number(index[0].slice(0, -1)));
        rest = rest.slice(index[0].length);
      }
    } else {
      // a bare key opens the path, or follows a dot
      if (!first) {
        if (!rest.startsWith(".")) return bad("expected . or [");
        rest = rest.slice(1);
      }
      const key = BARE.exec(rest);
      if (!key) return bad('a key needs letters, digits, _, - or $; quote others as ["key"]');
      segments.push(key[0]);
      rest = rest.slice(key[0].length);
    }
    first = false;
    if (segments.length > MAX_JSON_PATH_DEPTH) return { error: `JSON path is deeper than ${MAX_JSON_PATH_DEPTH} segments` };
  }
  if (!segments.length) return { error: "JSON path is empty" };
  return { segments };
}

/** Problem with a monitor's JSON path, or null (null and empty mean "no assertion"). */
export function jsonPathProblem(path: string | null | undefined): string | null {
  if (path == null || path === "") return null;
  const parsed = parseJsonPath(path);
  return "error" in parsed ? parsed.error : null;
}

/**
 * The value at `segments` in `root`, or undefined when it is not there. Only own properties of objects and in-range
 * indexes of arrays are followed: a key never reaches an array (`items.0` is a key "0"; write `items[0]`), an index
 * never reaches an object, and nothing inherited (`length`, `__proto__`, `constructor`) is visible.
 */
export function resolveJsonPath(root: unknown, segments: readonly JsonPathSegment[]): unknown {
  let at: unknown = root;
  for (const s of segments) {
    if (typeof s === "number") {
      if (!Array.isArray(at) || s >= at.length) return undefined;
      at = at[s];
    } else {
      if (at === null || typeof at !== "object" || Array.isArray(at) || !Object.prototype.hasOwnProperty.call(at, s)) return undefined;
      at = (at as Record<string, unknown>)[s];
    }
  }
  return at;
}

/** The text a value is compared as: a string as it is, anything else (number, boolean, null, object, array) as compact JSON. */
export const jsonStringForm = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** At most SHOWN characters of `s`, with an ellipsis when cut. */
export const clip = (s: string): string => (s.length > SHOWN ? `${s.slice(0, SHOWN - 1)}…` : s);

/**
 * Whether `value` (undefined: the path was not found) satisfies the assertion. equals: its string form is exactly
 * `expected` (so "true" matches true, "42" matches 42, "null" matches null, "ok" matches "ok"); contains: its string
 * form includes `expected`; exists: it is there at all, whatever it is (null included), and `expected` is ignored.
 */
export function jsonValueMatches(value: unknown, match: JsonMatch, expected: string | null | undefined): boolean {
  if (value === undefined) return false;
  if (match === "exists") return true;
  // a number outside double range parses to ±Infinity, which JSON.stringify would turn into "null"
  if (typeof value === "number" && !Number.isFinite(value)) return false;
  const form = jsonStringForm(value);
  return match === "contains" ? form.includes(expected ?? "") : form === (expected ?? "");
}

export type JsonAssertion = { jsonPath: string; jsonMatch?: string | null; jsonExpected?: string | null };

/**
 * Error for a response `body` that fails the assertion, or null when it passes. Messages name the path and show at most
 * SHOWN characters of anything taken from the body or the configuration.
 */
export function jsonAssertionError(body: string, a: JsonAssertion): string | null {
  const parsed = parseJsonPath(a.jsonPath);
  if ("error" in parsed) return clip(parsed.error);
  let root: unknown;
  try { root = JSON.parse(body); } catch { return "Response is not valid JSON"; }
  const value = resolveJsonPath(root, parsed.segments);
  const path = clip(a.jsonPath);
  if (value === undefined) return `JSON path ${path} not found`;
  const match = (JSON_MATCH_MODES as readonly string[]).includes(a.jsonMatch ?? "") ? (a.jsonMatch as JsonMatch) : "equals";
  if (match !== "exists" && typeof value === "number" && !Number.isFinite(value)) return `JSON path ${path} holds a number out of range`;
  let matched: boolean;
  let got: string;
  try {
    matched = jsonValueMatches(value, match, a.jsonExpected);
    // JSON.stringify shows a string value quoted and a number bare, so "42" and 42 can be told apart in the message
    got = matched ? "" : clip(JSON.stringify(value) ?? String(value));
  } catch {
    // JSON.parse accepts nesting that JSON.stringify cannot walk back (stack overflow): fail with a clear reason
    return `JSON path ${path} holds a value too deeply nested to compare`;
  }
  if (matched) return null;
  const want = clip(JSON.stringify(a.jsonExpected ?? ""));
  return match === "contains" ? `JSON path ${path} is ${got}, which does not contain ${want}` : `JSON path ${path} is ${got}, expected ${want}`;
}

const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/;
const NUMERIC_OPS: ReadonlySet<AssertionOp> = new Set(["gt", "lt", "gte", "lte"]);

/** Strict safety check blocking ReDoS-prone regex features (backrefs, lookarounds, nested/chained quantifiers). */
export function safeRegexProblem(pattern: string): string | null {
  if (!pattern || pattern.length > MAX_REGEX_LENGTH) return `Regex pattern must be 1 to ${MAX_REGEX_LENGTH} characters`;
  if (/\\(?:[1-9]|k<)/.test(pattern)) return "Regex backreferences are not allowed";
  if (/\(\?(?:=|\!|<=|<!)/.test(pattern)) return "Regex lookarounds are not allowed";
  if (/(?:[*+?]|{\d+(?:,\d*)?})\s*(?:[*+?]|{\d+(?:,\d*)?})/.test(pattern)) {
    return "Adjacent regex quantifiers are not allowed";
  }
  // Reject groups containing a repeating quantifier or alternation that are themselves quantified (e.g. (a+)+, (a|a)+)
  const stack: Array<{ hasQuant: boolean; hasAlt: boolean }> = [{ hasQuant: false, hasAlt: false }];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuant: false, hasAlt: false });
      continue;
    }
    if (ch === "|") {
      stack[stack.length - 1].hasAlt = true;
      continue;
    }
    if (ch === ")") {
      if (stack.length <= 1) return "Invalid regex parentheses";
      const frame = stack.pop()!;
      const next = pattern.slice(i + 1);
      const hasOuterQuant = /^(?:[*+?]|{\d+(?:,\d*)?})/.test(next);
      if (frame.hasQuant && hasOuterQuant) return "Nested regex quantifiers are not allowed";
      if (frame.hasAlt && hasOuterQuant) return "Alternation inside quantified regex groups is not allowed";
      const parent = stack[stack.length - 1];
      if (frame.hasQuant || hasOuterQuant) parent.hasQuant = true;
      if (frame.hasAlt) parent.hasAlt = true;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || (ch === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i)))) {
      stack[stack.length - 1].hasQuant = true;
    }
  }
  if (inClass || stack.length !== 1) return "Malformed regex character class or parentheses";
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern);
    return null;
  } catch {
    return "Invalid regular expression syntax";
  }
}

export function strictNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!NUMERIC_STRING_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function assertionsProblem(assertions: readonly MonitorAssertion[] | null | undefined, method = "GET"): string | null {
  if (!assertions || assertions.length === 0) return null;
  if (assertions.length > MAX_ASSERTIONS) return `At most ${MAX_ASSERTIONS} assertions may be configured`;
  for (let idx = 0; idx < assertions.length; idx++) {
    const a = assertions[idx];
    const tag = `Assertion #${idx + 1}`;
    if (!ASSERTION_SOURCES.includes(a.source)) return `${tag}: invalid source`;
    if (!ASSERTION_OPS.includes(a.op)) return `${tag}: invalid op`;
    if (method === "HEAD" && (a.source === "body" || a.source === "json")) {
      return `${tag}: HEAD monitors have no response body to assert on`;
    }
    if (a.source === "header") {
      if (!a.path || !HEADER_NAME_RE.test(a.path)) return `${tag}: header source requires a valid header name in path`;
    } else if (a.source === "json") {
      if (!a.path) return `${tag}: json source requires a JSON path`;
      const bad = jsonPathProblem(a.path);
      if (bad) return `${tag}: ${bad}`;
    } else if (a.path) {
      return `${tag}: path is only valid for header or json assertions`;
    }
    if (a.op === "exists") continue;
    if (a.expected === undefined || a.expected === null || (typeof a.expected === "string" && a.expected.length > MAX_JSON_EXPECTED_LENGTH)) {
      return `${tag}: expected value is required (up to ${MAX_JSON_EXPECTED_LENGTH} chars)`;
    }
    if (a.op === "regex") {
      if (typeof a.expected !== "string") return `${tag}: regex expected value must be a pattern string`;
      const rp = safeRegexProblem(a.expected);
      if (rp) return `${tag}: ${rp}`;
    }
    if (NUMERIC_OPS.has(a.op)) {
      if (a.source === "body") return `${tag}: numeric comparisons cannot target raw text body`;
      if (strictNumber(a.expected) === null) return `${tag}: numeric operator requires a finite numeric expected value`;
    }
  }
  return null;
}

export function evaluateAssertions(
  assertions: readonly MonitorAssertion[],
  ctx: {
    status: number;
    latencyMs: number;
    headers: Headers;
    body?: string;
    parsedJson?: unknown;
    jsonParseError?: boolean;
  },
): string | null {
  for (let idx = 0; idx < assertions.length; idx++) {
    const a = assertions[idx];
    const label = a.path ? `${a.source}(${clip(a.path)})` : a.source;
    let value: unknown;
    if (a.source === "status") {
      value = ctx.status;
    } else if (a.source === "latency") {
      value = ctx.latencyMs;
    } else if (a.source === "header") {
      const hdr = ctx.headers.get(a.path!);
      value = hdr === null ? undefined : hdr;
    } else if (a.source === "body") {
      value = ctx.body ?? "";
    } else {
      if (ctx.jsonParseError) return "Response is not valid JSON";
      const parsed = parseJsonPath(a.path!);
      if ("error" in parsed) return clip(parsed.error);
      value = resolveJsonPath(ctx.parsedJson, parsed.segments);
    }

    if (value === undefined) {
      return `${label} not found`;
    }
    if (a.op === "exists") {
      if (a.source === "body" && value === "") return "Response body is empty";
      continue;
    }
    if (NUMERIC_OPS.has(a.op)) {
      const actualNum = strictNumber(value);
      const wantNum = strictNumber(a.expected);
      if (actualNum === null) return `${label} is not a finite number`;
      if (wantNum === null) return `${label} comparison expected a finite number`;
      const ok =
        a.op === "gt" ? actualNum > wantNum
          : a.op === "lt" ? actualNum < wantNum
            : a.op === "gte" ? actualNum >= wantNum
              : actualNum <= wantNum;
      if (!ok) return `${label} (${actualNum}) failed ${a.op} ${wantNum}`;
      continue;
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      return `${label} holds a number out of range`;
    }
    const text = jsonStringForm(value);
    const wantText = String(a.expected ?? "");
    if (a.op === "equals") {
      if (text !== wantText) return `${label} is ${clip(text)}, expected ${clip(wantText)}`;
    } else if (a.op === "contains") {
      if (!text.includes(wantText)) return `${label} did not contain ${clip(wantText)}`;
    } else if (a.op === "regex") {
      const rp = safeRegexProblem(wantText);
      if (rp) return rp;
      const re = new RegExp(wantText);
      if (!re.test(text.slice(0, MAX_REGEX_INPUT_CHARS))) return `${label} did not match /${clip(wantText)}/`;
    }
  }
  return null;
}
