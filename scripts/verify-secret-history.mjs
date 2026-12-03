import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * All current-tree source matches are handled separately by verify-secret-scanner.mjs.
 * The archived baseline commit contains historical fixture and manifest matches
 * requiring independent historical review, so this history gate checks NEW commits.
 */
export const HISTORY_START_COMMIT = "dc02d027768c2ee9c9d1c05d98e1d1832cef36a4";

export function approvedHistoryReport(findings, approved, getLine) {
  if (!Array.isArray(findings) || !Array.isArray(approved)) {
    throw new Error("Historical secret scan results or reviewed fixtures are malformed");
  }
  const allowances = new Map();
  for (const fixture of approved) {
    if (
      !fixture || !/^[a-f0-9]{40}$/.test(fixture.commit) ||
      typeof fixture.file !== "string" || !fixture.file ||
      typeof fixture.rule !== "string" || !fixture.rule ||
      !Number.isSafeInteger(fixture.line) || fixture.line < 1 ||
      !/^[0-9a-f]{64}$/.test(fixture.sha256) ||
      !Number.isSafeInteger(fixture.count) || fixture.count < 1 ||
      typeof fixture.reason !== "string" || !fixture.reason.trim()
    ) {
      throw new Error("Reviewed historical fixture record is invalid");
    }
    const key = [fixture.commit, fixture.file, fixture.line, fixture.rule, fixture.sha256].join("\t");
    if (allowances.has(key)) throw new Error("Duplicate reviewed historical fixture record");
    allowances.set(key, fixture.count);
  }

  if (allowances.size === 0) {
    return {
      unexpected: findings.map((finding) => ({
        commit: finding.Commit,
        file: normalizeHistoryFile(finding.File),
        line: finding.StartLine,
        rule: finding.RuleID,
      })),
      stale: 0,
      scanned: findings.length,
    };
  }

  const unexpected = [];
  for (const finding of findings) {
    const file = normalizeHistoryFile(finding.File);
    const sourceLine = getLine(finding.Commit, file, finding.StartLine);
    const sha256 = createHash("sha256").update(sourceLine).digest("hex");
    const key = [finding.Commit, file, finding.StartLine, finding.RuleID, sha256].join("\t");
    const remaining = allowances.get(key) ?? 0;
    if (remaining > 0) allowances.set(key, remaining - 1);
    else unexpected.push({ commit: finding.Commit, file, line: finding.StartLine, rule: finding.RuleID });
  }
  const stale = Array.from(allowances.values()).reduce((sum, remaining) => sum + remaining, 0);
  return { unexpected, stale, scanned: findings.length };
}

function normalizeHistoryFile(file) {
  if (typeof file !== "string" || !file || file.includes("\0")) {
    throw new Error("Historical scanner reported an invalid path");
  }
  const root = process.cwd();
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved).replaceAll("\\", "/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    throw new Error("Historical scanner reported a path outside the repository");
  }
  return relative;
}

export function interpretHistoryScan(status, report, reportExists, approved = [], getLine = () => {
  throw new Error("Historical source line lookup is unavailable");
}) {
  if (status !== 0 && status !== 7) {
    throw new Error("History scanner failed or timed out");
  }
  if (!reportExists) {
    if (status === 7) throw new Error("History scanner reported matches but omitted the report");
  }
  if (report !== null && report !== undefined && !Array.isArray(report)) {
    throw new Error("History scanner returned invalid JSON findings");
  }
  const items = report ?? [];
  if (status === 0 && items.length > 0) {
    throw new Error("History scanner reported findings despite successful exit");
  }
  if (status === 7 && items.length === 0) {
    throw new Error("History scanner returned no findings despite match exit");
  }
  for (const hit of items) {
    if (
      !hit || typeof hit.File !== "string" ||
      typeof hit.RuleID !== "string" ||
      !/^[a-f0-9]{40}$/.test(hit.Commit) ||
      !Number.isSafeInteger(hit.StartLine) || hit.StartLine < 1
    ) {
      throw new Error("History scanner produced invalid finding metadata");
    }
  }
  const verdict = approvedHistoryReport(items, approved, getLine);
  return {
    total: items.length,
    reviewed: items.length - verdict.unexpected.length,
    unexpected: verdict.unexpected.length,
    stale: verdict.stale,
    blocked: verdict.unexpected.length > 0 || verdict.stale > 0,
    findings: verdict.unexpected,
  };
}

function gitCommand(args, root) {
  const result = spawnSync("git", args, {
    cwd: root, encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Required complete Git history or baseline revision was unavailable");
  }
  return result.stdout.trim();
}

function scan() {
  const root = process.cwd();
  if (!/^[a-f0-9]{40}$/.test(HISTORY_START_COMMIT)) {
    throw new Error("Historical baseline commit is not pinned to a full Git object ID");
  }
  if (gitCommand(["rev-parse", "--is-shallow-repository"], root) !== "false") {
    throw new Error("A complete checkout is required to audit history; fetch-depth: 0");
  }
  gitCommand(["merge-base", "--is-ancestor", HISTORY_START_COMMIT, "HEAD"], root);
  const commits = Number(gitCommand(["rev-list", "--count", `${HISTORY_START_COMMIT}..HEAD`], root));
  if (!Number.isSafeInteger(commits) || commits < 0) {
    throw new Error("Could not count Git commits since history baseline");
  }

  const binary = process.env.GITLEAKS_BIN || "gitleaks";
  const approved = JSON.parse(
    readFileSync(new URL("./secret-history-synthetic-fixtures.json", import.meta.url), "utf8"),
  );
  const sourceLines = new Map();
  const getLine = (commit, file, line) => {
    const key = `${commit}\t${file}`;
    if (!sourceLines.has(key)) {
      const blob = spawnSync("git", ["show", "--no-textconv", `${commit}:${file}`], {
        cwd: root, encoding: "utf8", timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024, windowsHide: true,
      });
      if (blob.error || blob.status !== 0) throw new Error("Historical source line could not be validated");
      sourceLines.set(key, blob.stdout.split(/\r?\n/));
    }
    const sourceLine = sourceLines.get(key)[line - 1];
    if (sourceLine === undefined) throw new Error("Historical scanner reported a missing source line");
    return sourceLine;
  };
  const temp = mkdtempSync(path.join(tmpdir(), "montral-history-secret-"));
  const reportPath = path.join(temp, "history-findings.json");
  try {
    const run = spawnSync(binary, [
      "git", ".", `--log-opts=${HISTORY_START_COMMIT}..HEAD`,
      "--no-banner", "--log-level", "error",
      "--redact=100", "--timeout", "180",
      "--report-format", "json", "--report-path", reportPath,
      "--exit-code", "7",
    ], {
      cwd: root, encoding: "utf8", timeout: 210_000,
      maxBuffer: 1024 * 1024, windowsHide: true,
    });
    if (run.error) throw new Error("Historical source scanner could not finish");
    const reportExists = existsSync(reportPath);
    let report;
    if (reportExists) {
      try {
        report = JSON.parse(readFileSync(reportPath, "utf8"));
      } catch {
        throw new Error("Historical source scanner returned malformed JSON");
      }
    }
    const verdict = interpretHistoryScan(run.status, report, reportExists, approved, getLine);
    console.log(
      `HISTORY_SECRET_SCAN_COUNTS commits_after_baseline=${commits} new_matches=${verdict.total} reviewed_fixtures=${verdict.reviewed} unexpected=${verdict.unexpected} stale=${verdict.stale}`,
    );
    if (verdict.blocked) {
      // Never log the matched text, secret, diff, evidence body or scanner report.
      console.error("HISTORY_SECRET_SCAN_BLOCKED: new committed secret patterns detected.");
      for (const hit of verdict.findings.slice(0, 20)) {
        console.error(
          `HISTORY_SECRET_SCAN_LOCATION commit=${hit.commit.slice(0, 12)} file=${hit.file.replace(/[^\x20-\x7e]/g,"?").slice(0,180)} line=${hit.line} rule=${hit.rule}`,
        );
      }
      process.exitCode = 1;
    } else {
      console.log("HISTORY_SECRET_SCAN_GATE_PASS: no new secret patterns introduced after the archived baseline.");
    }
  } finally {
    // A history report may contain secrets even if redaction is requested.
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    scan();
  } catch (error) {
    console.error(
      `HISTORY_SECRET_SCAN_UNVERIFIED: ${error instanceof Error ? error.message : "unknown failure"}`,
    );
    process.exitCode = 2;
  }
}
