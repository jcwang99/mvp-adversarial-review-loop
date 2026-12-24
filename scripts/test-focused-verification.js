const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const policy = require("./lib/test-policy");
const state = require("./lib/state");
const fixtures = require("./test-policy-fixtures");

let runLogSequence = 0;
function runLog(command, exitCode = 0, id = (++runLogSequence).toString(16).padStart(32, "0")) {
  return `COMMAND=${command}\nREVIEWCTL_BEGIN=${id}\nEXIT_CODE=${exitCode}\nREVIEWCTL_END=${id}\n`;
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-focused-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Focused Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tests", "fix.test.js"), "require('node:test')('fix',()=>{});\n");
  fs.writeFileSync(path.join(dir, "tests", "other.test.js"), "require('node:test')('other',()=>{});\n");
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

function progressiveBaseline(dir, focused = "node --test {test_paths}") {
  const baselineLog = ".review-evidence/baseline-full.log";
  fixtures.write(dir, baselineLog, "COMMAND=node --test\nEXIT_CODE=0\n");
  fixtures.write(dir, ".review-evidence/baseline.md", [
    "# Baseline", "", "## Test Scope / Regression Policy",
    "- Tiering mode: progressive", "- Baseline full result: pass", `- Baseline full log: ${baselineLog}`,
    "- Expected test count: 1 / 1 / 0 / 0", "- Full suite composition: unit", `- Focused test command: ${focused}`,
    "- Impacted test command: node --test", "- Fast test command: node --test --test-name-pattern=fast",
    "- Fast test profile: none", "- Fast profile semantics: not_applicable", "- Long-running test policy: none",
    "- Long-running test inventory: none", "- Full runtime scale: not_applicable", "- Time/volume scaling evidence: not_applicable",
    "- Code quality command: not_applicable: no formatter or linter applies to synthetic fixture", "- Code quality policy: none", "- Baseline code quality result: not_applicable",
    "- Baseline code quality log: not_applicable", "- Full test command: node --test", "- Review test root: tests/review",
    "- Test file patterns: default", "- Adjacent test command: node --test {test_paths}", "- Adjacent selector flag:", "",
  ].join("\n"));
}

function evidence(dir, scope = "focused", risk = "normal", severity = "P2") {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: dir, encoding: "utf8" }).trim();
  const log = `.review-evidence/verification-${scope}.log`;
  const command = scope === "focused" ? "node --test \"tests/fix.test.js\"" : "node --test";
  fixtures.write(dir, log, `COMMAND=${command}\nEXIT_CODE=0\n`);
  return {
    schema_version: 1, verdict: "pass",
    regression: { scope, status: "pass", command, exit_status: 0, log, tree_hash_before: tree, tree_hash_after: tree,
      tested_commit: head, ...(scope === "focused" ? { test_paths: ["tests/fix.test.js"] } : {
        changed_paths: ["src/fix.js"], impacted_targets: ["tests/fix.test.js"], impact_basis: "fixture", dependency_closure: "transitive_reverse",
      }), test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 } },
    risk_assessment: risk, implementation_full_suite_status: "pass", implementation_fast_suite_status: "pass",
  };
}

let dir;
try {
  dir = project();
  progressiveBaseline(dir);
  const finding = { severity: "P2", implementation_status: "fixed", commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(),
    test_files: ["tests/fix.test.js"], verified_by: "verification-agent", reproduced_by: "review-agent" };
  fixtures.writeGreenEvidence(dir, ".review-evidence", execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: dir, encoding: "utf8" }).trim());
  const report = path.join(dir, ".review-evidence", "verification.md");
  fixtures.appendReport(dir, ".review-evidence/verification.md", "Reviewctl Verification Evidence", evidence(dir));
  assert.deepEqual(policy.validateVerificationEvidence(dir, finding, {}, report), []);

  fs.writeFileSync(path.join(dir, "tests/fix.test.js"), "require('node:test')('changed',()=>{});\n");
  assert.ok(policy.validateVerificationEvidence(dir, finding, {}, report).some(error => /工作区内容必须与 tested_commit/.test(error)));
  fs.writeFileSync(path.join(dir, "tests/fix.test.js"), "require('node:test')('fix',()=>{});\n");

  const bad = evidence(dir);
  bad.regression.command = "node --test tests/fix.test.js || echo success";
  fixtures.appendReport(dir, ".review-evidence/bad.md", "Reviewctl Verification Evidence", bad);
  assert.ok(policy.validateVerificationEvidence(dir, finding, {}, path.join(dir, ".review-evidence", "bad.md")).length);

  const high = evidence(dir, "focused", "high", "P2");
  fixtures.appendReport(dir, ".review-evidence/high.md", "Reviewctl Verification Evidence", high);
  assert.ok(policy.validateVerificationEvidence(dir, { ...finding, severity: "P2" }, {}, path.join(dir, ".review-evidence", "high.md")).some(error => /focused/.test(error)));

  for (const severity of ["P0", "P1"]) {
    const elevated = evidence(dir, "focused", "normal", severity);
    fixtures.appendReport(dir, `.review-evidence/${severity}.md`, "Reviewctl Verification Evidence", elevated);
    assert.ok(policy.validateVerificationEvidence(dir, { ...finding, severity }, {}, path.join(dir, ".review-evidence", `${severity}.md`)).some(error => /focused/.test(error)));
  }
  const mainVerified = evidence(dir);
  fixtures.appendReport(dir, ".review-evidence/main.md", "Reviewctl Verification Evidence", mainVerified);
  assert.ok(policy.validateVerificationEvidence(dir, { ...finding, verified_by: "main-agent" }, {}, path.join(dir, ".review-evidence", "main.md")).some(error => /focused/.test(error)));

  const manual = evidence(dir);
  fixtures.appendReport(dir, ".review-evidence/manual.md", "Reviewctl Verification Evidence", manual);
  assert.ok(policy.validateVerificationEvidence(dir, { ...finding, manual: true }, {}, path.join(dir, ".review-evidence", "manual.md"))
    .some(error => /手工、高风险/.test(error)));

  const fullEverywhere = evidence(dir);
  progressiveBaseline(dir, "node --test {test_paths}");
  const baselinePath = path.join(dir, ".review-evidence", "baseline.md");
  fs.writeFileSync(baselinePath, fs.readFileSync(baselinePath, "utf8").replace("Tiering mode: progressive", "Tiering mode: full-everywhere"));
  fixtures.appendReport(dir, ".review-evidence/full-everywhere.md", "Reviewctl Verification Evidence", fullEverywhere);
  assert.ok(policy.validateVerificationEvidence(dir, finding, {}, path.join(dir, ".review-evidence", "full-everywhere.md")).some(error => /full-everywhere/.test(error)));
  progressiveBaseline(dir);

  const untrackedPath = "tests/untracked.test.js";
  fs.writeFileSync(path.join(dir, untrackedPath), "require('node:test')('untracked',()=>{});\n");
  const untracked = evidence(dir);
  untracked.regression.test_paths = [untrackedPath];
  untracked.regression.command = 'node --test "tests/untracked.test.js"';
  fixtures.write(dir, untracked.regression.log, "COMMAND=" + untracked.regression.command + "\nEXIT_CODE=0\n");
  fixtures.appendReport(dir, ".review-evidence/untracked.md", "Reviewctl Verification Evidence", untracked);
  assert.ok(policy.validateVerificationEvidence(dir, { ...finding, test_files: [untrackedPath] }, {}, path.join(dir, ".review-evidence", "untracked.md"))
    .some(error => /已跟踪的普通测试文件/.test(error)));
  fs.rmSync(path.join(dir, untrackedPath));

  const malformedPath = evidence(dir);
  malformedPath.regression.test_paths = ["tests/fix.test.js\0extra"];
  fixtures.appendReport(dir, ".review-evidence/malformed-path.md", "Reviewctl Verification Evidence", malformedPath);
  assert.doesNotThrow(() => policy.validateVerificationEvidence(dir, { ...finding, test_files: malformedPath.regression.test_paths }, {}, path.join(dir, ".review-evidence", "malformed-path.md")));
  assert.ok(policy.validateVerificationEvidence(dir, { ...finding, test_files: malformedPath.regression.test_paths }, {}, path.join(dir, ".review-evidence", "malformed-path.md")).length);

  progressiveBaseline(dir, "node --test {bad}");
  assert.ok(policy.parseBaselinePolicy(dir).errors.some(error => /Focused test command/.test(error)));
  for (const command of ["node --test {test_paths} {test_paths}", "node --test {test_paths} extra", "node --test {test_paths} || true"]) {
    progressiveBaseline(dir, command);
    assert.ok(policy.parseBaselinePolicy(dir).errors.some(error => /Focused test command/.test(error)));
  }
  progressiveBaseline(dir, "not_applicable: batched only");
  assert.deepEqual(policy.parseBaselinePolicy(dir).errors, []);
  fs.writeFileSync(path.join(dir, ".review-evidence/baseline.md"),
    fs.readFileSync(path.join(dir, ".review-evidence/baseline.md"), "utf8").replace("Tiering mode: progressive", "Tiering mode: batched"));
  assert.ok(policy.parseBaselinePolicy(dir).errors.some(error => /batched 模式必须配置/.test(error)));
  const stemErrors = [];
  assert.equal(policy.expandFocusedCommand("node --test {test_stems}", ["tests/a/fix.test.js", "tests/b/fix.test.js"], stemErrors), null);
  assert.ok(stemErrors.some(error => /重名冲突/.test(error)));

  const head = "a".repeat(40);
  const tree = "b".repeat(40);
  const full = { status: "pass", run: { status: "pass" }, tested_commit: head, tree_hash: tree };
  const adjacent = { status: "pass", tested_commit: head, tree_hash: tree };
  assert.equal(policy.batchGatesReady(full, adjacent, head, tree), true);
  assert.equal(policy.batchGatesReady(full, null, head, tree), false);
  assert.equal(policy.batchGatesReady(null, adjacent, head, tree), false);
  // Either gate may be recorded first, but both must be present at the same HEAD.
  assert.equal(policy.batchGatesReady(full, adjacent, head, tree), true);
  for (const [changedFull, changedAdjacent, currentHead, currentTree] of [
    [null, adjacent, head, tree],
    [{ ...full, status: "fail" }, adjacent, head, tree],
    [full, { ...adjacent, status: "blocked" }, head, tree],
    [full, { ...adjacent, tested_commit: "c".repeat(40) }, head, tree],
    [full, adjacent, "d".repeat(40), tree],
    [full, { ...adjacent, tree_hash: "e".repeat(40) }, head, tree],
  ]) assert.equal(policy.batchGatesReady(changedFull, changedAdjacent, currentHead, currentTree), false);
  assert.equal(state.isTerminal({ verification: "batch_pending" }), true);
  const convergenceState = { rounds: [], adjacent_registry: [], final_audit: { preflight_batches: [], blocked_attempt: null } };
  const reasons = state.convergenceReasons(convergenceState, { max_rounds: 2 }, {
    findings: [{ id: "R1-F001-FUNC", decision: "accepted", verification: "batch_pending", severity: "P2" }],
  }, "converged");
  assert.ok(reasons.some(error => /batch_pending/.test(error)));

  progressiveBaseline(dir, "node --test {test_paths}");
  fs.writeFileSync(path.join(dir, ".review-evidence/baseline.md"),
    fs.readFileSync(path.join(dir, ".review-evidence/baseline.md"), "utf8").replace("Tiering mode: progressive", "Tiering mode: batched"));
  const batchedHead = fixtures.git(dir, ["rev-parse", "HEAD"]);
  const batchedTree = fixtures.git(dir, ["rev-parse", "HEAD^{tree}"]);
  const findingDir = ".review-evidence/round-1/R1-F001-FUNC";
  const focusedPaths = ["tests/fix.test.js", "tests/other.test.js"];
  const focusedPathRuns = focusedPaths.map((testPath, index) => {
    const command = `node --test ${JSON.stringify(testPath)}`;
    const log = `${findingDir}/green-focused-${index + 1}.log`;
    fixtures.write(dir, log, runLog(command));
    return {
      status: "pass", command, exit_status: 0, test_paths: [testPath],
      tested_commit: batchedHead, tree_hash_before: batchedTree, tree_hash_after: batchedTree,
      run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log,
    };
  });
  fixtures.appendReport(dir, `${findingDir}/implementation-result.md`, "Reviewctl GREEN Evidence", {
    schema_version: 1,
    risk_assessment: "normal",
    focused_suite: {
      status: "pass", test_paths: focusedPaths, path_runs: focusedPathRuns,
    },
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  const reproduction = `${findingDir}/reproduce.test.js`;
  fixtures.write(dir, reproduction, "require('node:test')('reproduction',()=>{});\n");
  const reproductionHash = policy.sha256File(path.join(dir, reproduction));
  const replayCommand = "node --test reproduction";
  fixtures.appendReport(dir, `${findingDir}/replay-review.md`, "Reviewctl Replay Evidence", {
    status: "pass", tested_commit: batchedHead, tree_hash_before: batchedTree, tree_hash_after: batchedTree,
    test_path: reproduction, test_sha256: reproductionHash, command: replayCommand,
  });
  const replayLog = `${findingDir}/verification-replay.log`;
  fixtures.write(dir, replayLog, runLog(replayCommand));
  const adjacentTests = [
    "tests/review/verifications/r1_f001_func_adjacent_normal.test.js",
    "tests/review/verifications/r1_f001_func_adjacent_edge.test.js",
  ];
  for (const file of adjacentTests) fixtures.write(dir, file, "require('node:test')('adjacent',()=>{});\n");
  const batchPendingReport = path.join(dir, findingDir, "verification-result.md");
  const batchPendingEvidence = {
    schema_version: 1, verdict: "batch_pending", risk_assessment: "normal",
    implementation_full_suite_status: "not_run", implementation_focused_suite_status: "pass",
    batch_pending: { round: 1, implementation_commit: batchedHead, adjacent_tests: adjacentTests },
    counterexample_replay: {
      status: "pass", command: replayCommand, exit_status: 0, tested_commit: batchedHead,
      tree_hash_before: batchedTree, tree_hash_after: batchedTree, test_path: reproduction,
      test_sha256: reproductionHash, test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: replayLog,
    },
  };
  fixtures.appendReport(dir, `${findingDir}/verification-result.md`, "Reviewctl Verification Evidence", batchPendingEvidence);
  const batchedFinding = {
    id: "R1-F001-FUNC", severity: "P2", decision: "accepted", verification: "batch_pending",
    implementation_status: "fixed", commit: batchedHead, test_files: focusedPaths,
    adjacent_tests: adjacentTests, adjacent_round: 1, verified_by: "agent", reproduced_by: "review-agent",
    manual: false, evidence_dir: findingDir,
  };
  assert.deepEqual(policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, {
    round: 1, adjacentTests, verifiedBy: "agent",
  }), []);
  fixtures.write(dir, replayLog, `COMMAND=${replayCommand}\nEXIT_CODE=0\n`);
  assert.ok(policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, {
    round: 1, adjacentTests, verifiedBy: "agent",
  }).some(error => /run-logged 回执/.test(error)));
  fixtures.write(dir, replayLog, runLog(replayCommand));
  const malformedReplayPath = {
    ...batchPendingEvidence,
    counterexample_replay: {
      ...batchPendingEvidence.counterexample_replay,
      test_path: `${findingDir}/reproduce.test.js\0extra`,
    },
  };
  fixtures.appendReport(dir, `${findingDir}/verification-result.md`, "Reviewctl Verification Evidence", malformedReplayPath);
  assert.doesNotThrow(() => policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, {
    round: 1, adjacentTests, verifiedBy: "agent",
  }));
  assert.ok(policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, {
    round: 1, adjacentTests, verifiedBy: "agent",
  }).some(error => /counterexample_replay.test_path/.test(error)));
  fixtures.appendReport(dir, `${findingDir}/verification-result.md`, "Reviewctl Verification Evidence", batchPendingEvidence);
  const changedCommand = {
    ...batchPendingEvidence,
    counterexample_replay: { ...batchPendingEvidence.counterexample_replay, command: "node --test unrelated" },
  };
  fixtures.appendReport(dir, `${findingDir}/verification-result.md`, "Reviewctl Verification Evidence", changedCommand);
  assert.ok(policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, { round: 1, adjacentTests, verifiedBy: "agent" })
    .some(error => /command 必须与 replay-review.md/.test(error)));
  fixtures.appendReport(dir, `${findingDir}/verification-result.md`, "Reviewctl Verification Evidence", batchPendingEvidence);
  fixtures.write(dir, focusedPathRuns[0].log, `COMMAND=${focusedPathRuns[0].command}\nEXIT_CODE=0\n`);
  assert.ok(policy.validateBatchPendingEvidence(dir, batchedFinding, batchPendingReport, { round: 1, adjacentTests, verifiedBy: "agent" })
    .some(error => /GREEN focused evidence path_runs\[0\].*run-logged/.test(error)));
  fixtures.write(dir, focusedPathRuns[0].log, runLog(focusedPathRuns[0].command));

  const focusedPolicy = policy.parseBaselinePolicy(dir).policy;
  const focusedBase = { status: "pass", test_paths: focusedPaths, path_runs: focusedPathRuns };
  assert.deepEqual(policy.validateFocusedSuite(dir, focusedBase, batchedFinding, focusedPolicy, "multi path focused", batchedTree), []);
  const writeFocusedReport = focusedSuite => fixtures.appendReport(dir, `${findingDir}/implementation-result.md`, "Reviewctl GREEN Evidence", {
    schema_version: 1, risk_assessment: "normal", focused_suite: focusedSuite,
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  const findingLogErrors = focusedSuite => {
    writeFocusedReport(focusedSuite);
    const errors = [];
    policy.validateFindingLogs(dir, { rounds: [] }, { findings: [batchedFinding] }, focusedPolicy, errors);
    return errors;
  };
  assert.deepEqual(findingLogErrors(focusedBase), []);
  const sameFileRuns = [focusedPathRuns[0], { ...focusedPathRuns[1], log: focusedPathRuns[0].log }];
  assert.ok(findingLogErrors({ ...focusedBase, path_runs: sameFileRuns }).some(error => /重复引用/.test(error)));
  const firstRunId = fs.readFileSync(path.join(dir, focusedPathRuns[0].log), "utf8").match(/REVIEWCTL_BEGIN=([a-f0-9]{32})/)?.[1];
  const duplicateIdLog = `${findingDir}/green-focused-duplicate-id.log`;
  fixtures.write(dir, duplicateIdLog, runLog(focusedPathRuns[1].command, 0, firstRunId));
  const duplicateIdRuns = [focusedPathRuns[0], { ...focusedPathRuns[1], log: duplicateIdLog }];
  assert.ok(findingLogErrors({ ...focusedBase, path_runs: duplicateIdRuns }).some(error => /重复引用/.test(error)));
  writeFocusedReport(focusedBase);
  const baselineReusedRun = { ...focusedPathRuns[0], log: ".review-evidence/baseline-full.log" };
  writeFocusedReport({ ...focusedBase, path_runs: [baselineReusedRun, focusedPathRuns[1]] });
  const implementationPath = path.join(dir, findingDir, "implementation-result.md");
  const baselineReuse = policy.parseImplementationEvidence(dir, implementationPath, batchedTree, {
    finding: batchedFinding, baseline: policy.parseBaselinePolicy(dir),
  });
  assert.ok(baselineReuse.errors.some(error => /不能复用 baseline full/.test(error)));
  writeFocusedReport(focusedBase);

  const reusedVerification = evidence(dir);
  reusedVerification.regression.log = focusedPathRuns[0].log;
  const reusedVerificationPath = path.join(dir, findingDir, "verification-reused-green-log.md");
  fixtures.appendReport(dir, path.relative(dir, reusedVerificationPath), "Reviewctl Verification Evidence", reusedVerification);
  assert.ok(policy.validateVerificationEvidence(dir, batchedFinding, {}, reusedVerificationPath)
    .some(error => /verification 必须有独立运行的日志/.test(error)));

  const highRiskVerification = evidence(dir);
  highRiskVerification.risk_assessment = "high";
  highRiskVerification.implementation_full_suite_status = "not_run";
  highRiskVerification.implementation_focused_suite_status = "pass";
  const highRiskVerificationPath = path.join(dir, findingDir, "verification-high-risk.md");
  fixtures.appendReport(dir, path.relative(dir, highRiskVerificationPath), "Reviewctl Verification Evidence", highRiskVerification);
  const highRiskErrors = policy.validateVerificationEvidence(dir, batchedFinding, {}, highRiskVerificationPath);
  assert.ok(highRiskErrors.some(error => /implementation_full_suite_status 必须为 pass/.test(error)));
  assert.ok(highRiskErrors.some(error => /P0\/P1、高风险.*验证阶段重跑 full/.test(error)));
  for (const [label, badFocused, pattern] of [
    ["missing", { ...focusedBase, path_runs: [focusedPathRuns[0]] }, /每个登记路径/],
    ["duplicate", { ...focusedBase, path_runs: [focusedPathRuns[0], focusedPathRuns[0]] }, /重复测试路径|一一对应/],
    ["wrong-command", { ...focusedBase, path_runs: [focusedPathRuns[0], {
      ...focusedPathRuns[1], command: 'node --test "tests/fix.test.js"',
    }] }, /command 必须与 baseline Focused test command/],
    ["wrong-commit", { ...focusedBase, path_runs: [focusedPathRuns[0], {
      ...focusedPathRuns[1], tested_commit: "f".repeat(40),
    }] }, /tested_commit 必须与 finding 修复提交一致/],
    ["zero-tests", { ...focusedBase, path_runs: [focusedPathRuns[0], {
      ...focusedPathRuns[1], test_counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
    }] }, /至少通过一个测试/],
  ]) {
    assert.ok(policy.validateFocusedSuite(dir, badFocused, batchedFinding, focusedPolicy, `multi path ${label}`, batchedTree)
      .some(error => pattern.test(error)), label);
  }
  const aggregateOnly = {
    status: "pass", command: `node --test ${focusedPaths.map(JSON.stringify).join(" ")}`,
    exit_status: 0, test_paths: focusedPaths,
    tested_commit: batchedHead, tree_hash_before: batchedTree, tree_hash_after: batchedTree,
    run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
    test_counts: { total: 2, passed: 2, failed: 0, skipped: 0 }, log: focusedPathRuns[0].log,
  };
  assert.ok(policy.validateFocusedSuite(dir, aggregateOnly, batchedFinding, focusedPolicy, "aggregate-only focused", batchedTree)
    .some(error => /多路径 focused suite 必须用 path_runs/.test(error)));
  assert.ok(policy.validateFocusedSuite(dir, { ...focusedBase, command: "ignored metadata" }, batchedFinding, focusedPolicy,
    "unexpected aggregate field", batchedTree).some(error => /不允许顶层字段 command/.test(error)));

  const impactedLog = ".review-evidence/already-fixed-impacted.log";
  fixtures.write(dir, impactedLog, "COMMAND=node --test\nEXIT_CODE=0\n");
  const alreadyFixedEvidence = {
    schema_version: 1,
    verdict: "pass",
    regression: {
      scope: "impacted", status: "pass", command: "node --test", exit_status: 0, log: impactedLog,
      tree_hash_before: batchedTree, tree_hash_after: batchedTree, tested_commit: batchedHead,
      changed_paths: ["README.md"], impacted_targets: ["tests/fix.test.js"],
      impact_basis: "fixture impact graph", dependency_closure: "transitive_reverse",
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
    },
    risk_assessment: "normal",
    implementation_full_suite_status: "not_run",
    already_fixed_baseline_exception: { baseline_head_ancestor: true, baseline_full_pass: true },
  };
  const alreadyFixedPath = path.join(dir, ".review-evidence/already-fixed-batched.md");
  fixtures.appendReport(dir, ".review-evidence/already-fixed-batched.md", "Reviewctl Verification Evidence", alreadyFixedEvidence);
  const alreadyFixedFinding = {
    ...batchedFinding, verification: "pending", implementation_status: "already_fixed", commit: batchedHead,
    verified_by: "agent", reproduced_by: "review-agent",
  };
  const alreadyFixedErrors = policy.validateVerificationEvidence(dir, alreadyFixedFinding, { baseline_head: batchedHead }, alreadyFixedPath);
  assert.ok(alreadyFixedErrors.some(error => /batched already_fixed finding 必须由验证阶段重跑 full/.test(error)));

  console.log("focused verification tests passed");
} finally {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}
