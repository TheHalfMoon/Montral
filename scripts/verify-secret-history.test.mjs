import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approvedHistoryReport, HISTORY_START_COMMIT, interpretHistoryScan } from "./verify-secret-history.mjs";

const finding = {
  Commit: "a".repeat(40),
  File: "apps/api/src/sample.test.ts",
  StartLine: 3,
  RuleID: "generic-api-key",
};
const sourceLine = "synthetic fixture line, not a credential";
const lineHash = createHash("sha256").update(sourceLine).digest("hex");
const approved = [{
  commit: finding.Commit, file: finding.File, line: finding.StartLine, rule: finding.RuleID,
  sha256: lineHash, count: 1, reason: "Fixed synthetic credential-like test value; reviewed as non-secret.",
}];
const sourceLineAtCommit = () => sourceLine;
const emptyVerdict = { total: 0, reviewed: 0, unexpected: 0, stale: 0, blocked: false, findings: [] };

test("baseline remains a full 40-character git SHA", () => {
  assert.match(HISTORY_START_COMMIT, /^[0-9a-f]{40}$/);
});

test("complete scan with zero matches passes", () => {
  assert.deepEqual(interpretHistoryScan(0, null, false), emptyVerdict);
  assert.deepEqual(interpretHistoryScan(0, undefined, false), emptyVerdict);
  assert.deepEqual(interpretHistoryScan(0, [], true), emptyVerdict);
  assert.deepEqual(interpretHistoryScan(0, null, true), emptyVerdict);
});

test("a historical finding after the baseline blocks", () => {
  assert.equal(interpretHistoryScan(7, [finding], true).blocked, true);
  assert.equal(interpretHistoryScan(7, [finding, finding], true).blocked, true);
});

test("one exact reviewed historical false positive is allowed", () => {
  assert.deepEqual(interpretHistoryScan(7, [finding], true, approved, sourceLineAtCommit), {
    total: 1, reviewed: 1, unexpected: 0, stale: 0, blocked: false, findings: [],
  });
});

test("the committed historical fixture hash matches its immutable source line", () => {
  const [fixture] = JSON.parse(readFileSync(new URL("./secret-history-synthetic-fixtures.json", import.meta.url), "utf8"));
  const source = spawnSync("git", ["show", "--no-textconv", `${fixture.commit}:${fixture.file}`], {
    cwd: process.cwd(), encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  assert.equal(source.status, 0);
  const line = source.stdout.split(/\r?\n/)[fixture.line - 1];
  assert.notEqual(line, undefined);
  assert.equal(createHash("sha256").update(line).digest("hex"), fixture.sha256);
  const finding = { Commit: fixture.commit, File: fixture.file, StartLine: fixture.line, RuleID: fixture.rule };
  assert.equal(interpretHistoryScan(7, [finding], true, [fixture], () => line).blocked, false);
});

test("historical approval cannot be reused for another commit, file, line, rule or source line", () => {
  const mutations = [
    { ...finding, Commit: "b".repeat(40) },
    { ...finding, File: "apps/api/src/other.test.ts" },
    { ...finding, StartLine: finding.StartLine + 1 },
    { ...finding, RuleID: "another-rule" },
  ];
  for (const item of mutations) {
    const verdict = interpretHistoryScan(7, [item], true, approved, sourceLineAtCommit);
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.unexpected, 1);
    assert.equal(verdict.stale, 1);
  }
  const changedLine = interpretHistoryScan(7, [finding], true, approved, () => `${sourceLine} changed`);
  assert.deepEqual([changedLine.blocked, changedLine.unexpected, changedLine.stale], [true, 1, 1]);
});

test("reviewed historical allowances must be consumed exactly once and cannot go stale", () => {
  assert.equal(interpretHistoryScan(0, [], true, approved, sourceLineAtCommit).stale, 1);
  assert.equal(interpretHistoryScan(0, null, false, approved, sourceLineAtCommit).blocked, true);
  assert.equal(interpretHistoryScan(7, [finding, finding], true, approved, sourceLineAtCommit).unexpected, 1);
  assert.throws(() => approvedHistoryReport([finding], [...approved, ...approved], sourceLineAtCommit), /Duplicate/);
});

test("invalid historical fixture metadata fails closed", () => {
  for (const fixture of [
    { ...approved[0], commit: "short" },
    { ...approved[0], file: "" },
    { ...approved[0], line: 0 },
    { ...approved[0], rule: "" },
    { ...approved[0], sha256: "bad" },
    { ...approved[0], count: 0 },
    { ...approved[0], reason: " " },
  ]) {
    assert.throws(() => approvedHistoryReport([], [fixture], sourceLineAtCommit), /invalid/);
  }
});

test("scanner error, timeout and unknown exit always fail closed", () => {
  for (const status of [null, -1, 1, 2, 124, 127]) {
    assert.throws(() => interpretHistoryScan(status, [], true), /failed or timed out/);
  }
});

test("an absent report after finding exit is not silently accepted", () => {
  assert.throws(() => interpretHistoryScan(7, undefined, false), /omitted/);
});

test("contradictory clean exit with findings is refused", () => {
  assert.throws(() => interpretHistoryScan(0, [finding], true), /despite successful exit/);
});

test("contradictory match exit with empty findings is refused", () => {
  assert.throws(() => interpretHistoryScan(7, [], true), /no findings/);
  assert.throws(() => interpretHistoryScan(7, null, true), /no findings/);
});

test("missing and nonarray reports fail closed", () => {
  assert.throws(() => interpretHistoryScan(0, {}, true), /invalid JSON/);
  assert.throws(() => interpretHistoryScan(7, {}, true), /invalid JSON/);
});

test("partial finding metadata cannot pass the gate", () => {
  for (const item of [
    { ...finding, Commit: "" },
    { ...finding, Commit: "not-a-full-sha" },
    { ...finding, RuleID: null },
    { ...finding, File: null },
    { ...finding, StartLine: 0 },
    { ...finding, StartLine: "3" },
  ]) {
    assert.throws(() => interpretHistoryScan(7, [item], true), /invalid finding metadata/);
  }
});
