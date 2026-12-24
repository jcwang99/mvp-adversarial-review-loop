#!/usr/bin/env node

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  isCandidateTestFile,
  isReproductionTestFile,
  isAdjacentTestFile,
  isFormalTestFile,
  verdictMatches,
} = require("./lib/validate");
const { convergenceReasons, auditReentryTarget } = require("./lib/state");
const { generatedReportFingerprint } = require("./lib/render");

const CLI = path.join(__dirname, "reviewctl.js");
let passed = 0;
let failed = 0;
const temporaryProjects = [];
const testPolicyFixtures = require('./test-policy-fixtures');
const testPolicy = require("./lib/test-policy");
let fixtureRunSequence = 0;

function loggedTestOutput(command, exitCode = 0) {
  const runId = String(++fixtureRunSequence).padStart(32, "0");
  return `COMMAND=${command}\nREVIEWCTL_BEGIN=${runId}\nEXIT_CODE=${exitCode}\nREVIEWCTL_END=${runId}\n`;
}

function makeProject(initArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-"));
  temporaryProjects.push(dir);
  execFileSync("git", ["init", "-q", ...initArgs], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Review Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

function ensureAdjacentFixtureCases(project, paths) {
  for (const relative of paths) {
    const filename = path.join(project, relative);
    let source = fs.readFileSync(filename, "utf8");
    const marker = "__reviewctl_adjacent_receipt_fixture__";
    if (source.includes(marker) || /\btest\s*\(|require\(["']node:test["']\)\s*\(/.test(source)) continue;
    const testName = marker + " " + path.basename(relative);
    const test = path.extname(relative).toLowerCase() === ".mjs"
      ? `\nimport test from "node:test";\ntest(${JSON.stringify(testName)}, () => {});\n`
      : `\nrequire("node:test")(${JSON.stringify(testName)}, () => {});\n`;
    fs.appendFileSync(filename, test, "utf8");
  }
}

function createAdjacentRun(project, scope = "round", attempt = null) {
  const current = JSON.parse(execFileSync(process.execPath, [CLI, "status", "--json", "--project", project], {
    cwd: project, encoding: "utf8",
  })).state;
  const paths = scope === "round"
    ? JSON.parse(execFileSync(process.execPath, [CLI, "adjacent-plan", "--scope", "round", "--project", project], {
      cwd: project, encoding: "utf8",
    })).test_paths
    : testPolicy.adjacentTestPaths(current, project);
  if (!paths.length) throw new Error(`cannot record an empty ${scope} adjacent fixture`);
  ensureAdjacentFixtureCases(project, paths);
  const targetAttempt = scope === "all" ? (attempt ?? current.final_audit_attempt + 1) : null;
  const out = `.review-evidence/round-${current.current_round}/${scope === "all"
    ? `final-audit/attempt-${targetAttempt}/adjacent-run-${Date.now()}`
    : `adjacent-run-${Date.now()}`}`;
  const output = execFileSync(process.execPath, [CLI, "run-adjacent", "--scope", scope, "--out", out, "--project", project], {
    cwd: project, encoding: "utf8",
  });
  const runsRelative = /(?:^|\r?\n)RUNS=(\.review-evidence\/[^\r\n]+)/.exec(output)?.[1];
  if (!runsRelative) throw new Error(`run-adjacent did not return a runs.json path\n${output}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(project, runsRelative), "utf8"));
  const counts = manifest.runs.map(run => {
    const log = fs.readFileSync(path.join(project, run.log), "utf8");
    const total = /^# tests (\d+)$/m.exec(log)?.[1];
    const failedTests = /^# fail (\d+)$/m.exec(log)?.[1];
    if (total === undefined || failedTests === undefined) {
      throw new Error(`unable to read actual node --test counts from ${run.log}`);
    }
    return `${total}/${failedTests}`;
  }).join(",");
  return { runsRelative, manifest, counts, attempt: targetAttempt };
}

function recordAdjacentPass(project, scope = "round", attempt = null) {
  const receipt = createAdjacentRun(project, scope, attempt);
  const command = scope === "all" ? "record-final-adjacent-batch" : "record-adjacent-batch";
  const args = [command];
  if (scope === "all") args.push("--attempt", String(receipt.attempt));
  args.push("--status", "pass", "--runs", receipt.runsRelative, "--counts", receipt.counts);
  const recorded = run(project, args);
  return { ...receipt, recorded };
}

function run(project, args, { expectFail = false } = {}) {
  if (!expectFail && args[0] === "advance" && ["review", "final_audit"].includes(args[args.indexOf("--to") + 1])) {
    const statePath = path.join(project, ".review-evidence/state.json");
    if (fs.existsSync(statePath)) {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (state.current_phase === "round_decision") {
        const findingsPath = path.join(project, ".review-evidence/findings.json");
        const findings = JSON.parse(fs.readFileSync(findingsPath, "utf8")).findings || [];
        const adjacent = findings.filter((finding) => finding.adjacent_round === state.current_round && finding.verification === "pass" && (finding.adjacent_tests || []).length > 0);
        if (adjacent.length) recordAdjacentPass(project, "round");
        const allPaths = testPolicy.adjacentTestPaths(state, project);
        if (args[args.indexOf("--to") + 1] === "final_audit" && allPaths.length) {
          recordAdjacentPass(project, "all", state.final_audit_attempt + 1);
        }
      }
    }
  }
  if (args[0] === "record-finding" && !expectFail) {
    const id = String(args[args.indexOf("--id") + 1]).toUpperCase();
    const evidenceArg = args.indexOf("--evidence-dir");
    const evidence = evidenceArg >= 0
      ? args[evidenceArg + 1]
      : `.review-evidence/round-${id.match(/^R(\d+)-/)?.[1]}/${id}`;
    const replayPath = path.join(project, evidence, "replay-review.md");
    const testCandidate = (fs.existsSync(replayPath) && fs.readdirSync(path.join(project, evidence))
      .find(file => /^reproduce\./.test(file))) || "manual-steps.md";
    const testPath = path.join(project, evidence, testCandidate);
    if (fs.existsSync(replayPath) && fs.existsSync(testPath)) {
      execFileSync("git", ["add", "-f", "--", path.relative(project, testPath)], { cwd: project });
      let stagedChanges = false;
      try {
        execFileSync("git", ["diff", "--cached", "--quiet"], { cwd: project, stdio: "ignore" });
      } catch {
        stagedChanges = true;
      }
      if (stagedChanges) {
        execFileSync("git", ["commit", "-qm", `test(review): record replay fixture ${id}`], { cwd: project });
      }
      const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
      const replayEvidence = {
        schema_version: 1,
        tested_commit: commit,
        tested_tree_hash: testPolicyFixtures.git(project, ["rev-parse", "HEAD^{tree}"]),
        test_path: path.relative(project, testPath).replace(/\\/g, "/"),
        test_sha256: testPolicy.sha256GitFile(project, commit, path.relative(project, testPath).replace(/\\/g, "/")),
        command: testCandidate === "manual-steps.md" ? "manual" : "node --test reproduction",
        exit_status: testCandidate === "manual-steps.md" ? null : 0,
      };
      const replayStatus = args[args.indexOf("--reproduction-status") + 1];
      write(project, `${evidence}/replay-review.md`, `# Replay Review\n\n**Status**: ${replayStatus}\n\n## Reviewctl Replay Evidence\n\n\`\`\`json\n${JSON.stringify(replayEvidence, null, 2)}\n\`\`\`\n`);
    }
  }
  if (!expectFail && args[0] === 'record-implementation' && args.includes('fixed')) {
    const id = String(args[args.indexOf('--id') + 1]).toUpperCase();
    const commit = args[args.indexOf('--commit') + 1];
    const items = JSON.parse(fs.readFileSync(path.join(project, '.review-evidence/findings.json'), 'utf8')).findings;
    const finding = items.find((item) => item.id === id);
    const baseline = testPolicy.parseBaselinePolicy(project);
    const implementationPath = path.join(project, finding.evidence_dir, 'implementation-result.md');
    const existing = fs.existsSync(implementationPath)
      ? testPolicy.parseJsonSection(fs.readFileSync(implementationPath, 'utf8'), 'Reviewctl GREEN Evidence', 'fixture').value
      : null;
    if (!(baseline.policy?.tieringMode === 'batched' && existing?.focused_suite)) {
      testPolicyFixtures.writeGreenEvidence(project, finding.evidence_dir, testPolicyFixtures.git(project, ['rev-parse', commit + '^{tree}']));
    }
  }
  if (!expectFail && args[0] === 'record-verification' && args.includes('pass')) {
    const id = String(args[args.indexOf('--id') + 1]).toUpperCase();
    const items = JSON.parse(fs.readFileSync(path.join(project, '.review-evidence/findings.json'), 'utf8')).findings;
    const finding = items.find((item) => item.id === id);
    testPolicyFixtures.writeVerificationEvidence(project, finding.evidence_dir, finding);
  }
  let output;
  try {
    output = execFileSync(
      process.execPath,
      [CLI, ...args, "--project", project],
      { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (error) {
    if (expectFail) return error;
    const stderr = error.stderr ? String(error.stderr) : "";
    const stdout = error.stdout ? String(error.stdout) : "";
    error.message = `command failed: reviewctl ${args.join(" ")}\n${stdout}${stderr}`;
    throw error;
  }
  if (expectFail) throw new Error(`expected failure: ${args.join(" ")}`);
  return output;
}

function assertCommandFails(project, args) {
  let didFail = false;
  try {
    execFileSync(process.execPath, [CLI, ...args, "--project", project], {
      cwd: project,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    didFail = true;
  }
  assert.equal(didFail, true, `expected command to fail: reviewctl ${args.join(" ")}`);
}

function write(project, relative, content) {
  const absolute = path.join(project, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, "utf8");
}

function writeJson(project, relative, value) {
  write(project, relative, JSON.stringify(value, null, 2) + "\n");
}

function roleSlug(role) {
  return {
    SEC: "security",
    FUNC: "functionality",
    REL: "reliability",
    API: "api",
    PERF: "performance",
    UX: "accessibility",
    OPS: "operations",
    PROD: "product",
  }[role];
}

function writeHandoff(project, round, role, tempId, findings = []) {
  writeJson(
    project,
    `.review-evidence/round-${round}/inbox/${roleSlug(role)}/${tempId}/meta.json`,
    {
      round,
      role,
      role_slug: roleSlug(role),
      temp_id: tempId,
      created_at: new Date().toISOString(),
    }
  );
  writeJson(
    project,
    `.review-evidence/round-${round}/inbox/${roleSlug(role)}/${tempId}/handoff.json`,
    {
      review_status: "complete",
      round: String(round),
      role_slug: roleSlug(role),
      scope_checked: "test scope",
      commands: [],
      findings,
      blockers: [],
      uncovered_paths: [],
    }
  );
}

function init(project, maxRounds = 2) {
  run(project, [
    "init",
    "--max-rounds",
    String(maxRounds),
    "--user-confirmed",
  ]);
  write(
    project,
    ".review-evidence/baseline.md",
    "# Review Baseline\n\n## MVP Scope\n- Included: test\n- Explicitly excluded: none\n\n## Verification\n- Unit: node test\n"
  );
  testPolicyFixtures.writeBaseline(project);
}

function addRoundHandoffs(project, round) {
  writeHandoff(project, round, "SEC", `SEC-00${round}`);
  writeHandoff(project, round, "FUNC", `FUNC-00${round}`);
  writeHandoff(project, round, "REL", `REL-00${round}`);
}

function addCandidate(project, round, original, severity = "P2") {
  const role = original.split("-")[0];
  const evidence = `.review-evidence/round-${round}/inbox/${roleSlug(role)}/${original}`;
  write(project, `${evidence}/counterexample.md`, "# Candidate accounting fixture\n");
  writeHandoff(project, round, role, original, [{
    finding_id: original, severity, kind: "defect", confidence: "high",
    claim: "Synthetic lifecycle accounting fixture", evidence_dir: evidence,
    counterexample_file: `${evidence}/counterexample.md`, reproduction_file: "none",
    reproduction_status: "not_observed",
  }]);
}

function recordRejectedCandidate(project, round, number, originals) {
  const role = originals[0].split("-")[0];
  const id = `R${round}-F${String(number).padStart(3, "0")}-${role}`;
  const evidence = `.review-evidence/round-${round}/${id}`;
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: rejected\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\nNot reproduced.\n");
  write(project, `${evidence}/reproduce.test.js`, "// Accounting fixture reproduction\n");
  run(project, ["record-finding", "--id", id, "--role", role,
    ...originals.flatMap((original) => ["--original-id", original]),
    "--severity", "P2", "--decision", "rejected", "--reproduced", "false",
    "--reproduction-status", "not-reproduced", "--change-origin", "pre-existing"]);
  return id;
}

function setupAcceptedFinding(project, { id, role, original, severity, slug }) {
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, original, severity);
  run(project, ["advance", "--to", "adjudication"]);
  const evidence = `.review-evidence/round-1/${id}`;
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  write(project, `tests/review/reproductions/${slug}.test.js`, "// formal repro\n");
  const args = [
    "record-finding", "--id", id, "--role", role, "--original-id", original,
    "--severity", severity, "--decision", "accepted", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", evidence,
    "--change-origin", "pre-existing",
  ];
  if (["P0", "P1"].includes(severity)) {
    args.push("--challenge-required", "true", "--challenge-result", "supports");
  }
  run(project, args);
  return evidence;
}

function setupDeferredFinding(project, { id = "R1-F001-PERF", role = "PERF", original = "PERF-001", severity = "P2", slug = "perf" } = {}) {
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, original, severity);
  run(project, ["advance", "--to", "adjudication"]);
  const evidence = `.review-evidence/round-1/${id}`;
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: deferred\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  const args = [
    "record-finding", "--id", id, "--role", role, "--original-id", original,
    "--severity", severity, "--decision", "deferred", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", evidence,
    "--change-origin", "pre-existing", "--deferred-reason", "limited repair capacity",
    "--disposition-plan", "address in the next release",
  ];
  run(project, args);
  run(project, ["advance", "--to", "round_decision"]);
  return { evidence, args, slug };
}

function startAdjudication(project, round) {
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, round);
  run(project, ["advance", "--to", "adjudication"]);
}

function setupTwoCleanRounds(project) {
  init(project, 2);
  for (const round of [1, 2]) {
    run(project, ["advance", "--to", "review"]);
    addRoundHandoffs(project, round);
    run(project, ["advance", "--to", "adjudication"]);
    run(project, ["advance", "--to", "round_decision"]);
  }
  run(project, ["advance", "--to", "final_audit"]);
}

function test(name, fn) {
  if (process.env.REVIEWCTL_TEST_FILTER && !name.includes(process.env.REVIEWCTL_TEST_FILTER)) return;
  const temporaryStart = temporaryProjects.length;
  try {
    fn();
    for (const dir of temporaryProjects.slice(temporaryStart).reverse()) {
      const resolved = path.resolve(dir);
      if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !/^reviewctl-/.test(path.basename(resolved))) {
        throw new Error(`refusing to clean unexpected test fixture path: ${resolved}`);
      }
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    temporaryProjects.length = temporaryStart;
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error.message);
  }
}

test("role models resolve at startup, by domain and after resuming", () => {
  const project = makeProject();
  const start = ["init", "--max-rounds", "2", "--user-confirmed"];
  for (const invalid of [["no-such-role=x"], ["SEC="], ["sec=x", "security=y"]]) {
    run(project, [...start, ...invalid.flatMap((value) => ["--role-model", value])], { expectFail: true });
    assert.equal(fs.existsSync(path.join(project, ".review-evidence/review-config.json")), false);
  }
  run(project, [...start, "--role-model", "review=A", "--role-model", "func=provider/B", "--role-model", "repair=C"]);
  const template = fs.readFileSync(path.join(project, ".review-evidence/baseline.md"), "utf8");
  assert.match(template, /- Optimistic repair policy: off/);
  assert.doesNotMatch(template, /^## Verification$/m);
  const model = (role) => JSON.parse(run(project, ["model-for", "--role", role])).model;
  assert.equal(model("functionality"), "provider/B");
  assert.equal(model("REL"), "A");
  assert.equal(model("repair"), "C");
  for (const role of ["main", "verification", "replay", "challenge", "reinforce", "final-audit"]) assert.equal(model(role), null);
  run(project, ["model-for", "--role", "typo"], { expectFail: true });
  const config = JSON.parse(run(project, ["status", "--json"])).config;
  assert.deepEqual(config.role_models, { review: "A", FUNC: "provider/B", repair: "C" });
  delete config.role_models;
  writeJson(project, ".review-evidence/review-config.json", config);
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /role_models/);
});

test("interactive init accepts optional models and a blank default", () => {
  for (const [input, rounds, models] of [["\n", 5, {}], ["3 main=Main-A api=Model/B\n", 3, {main: "Main-A", API: "Model/B"}], ["review=A\n", 5, { review: "A" }]]) {
    const project = makeProject();
    execFileSync(process.execPath, [CLI, "init", "--interactive", "--project", project], { input });
    const config = JSON.parse(run(project, ["status", "--json"])).config;
    assert.equal(config.max_rounds, rounds);
    assert.deepEqual(config.role_models, models);
  }
});

// FUNC-001: every raw candidate must have exactly one accounted disposition.
test("validate rejects replay evidence when its reproduction file hash changes", () => {
  const project = makeProject();
  init(project);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P2",
    slug: "r1_f001_replay_hash",
  });
  const report = path.join(project, evidence, "replay-review.md");
  const original = fs.readFileSync(report, "utf8");
  fs.writeFileSync(report, original.replace("**Status**: reproduced", "**Status**: blocked"));
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /唯一 Status: reproduced/);
  fs.writeFileSync(report, original.replace('"exit_status": 0', '"exit_status": 1'));
  run(project, ["validate"]);
  fs.writeFileSync(report, original.replace('"exit_status": 0', '"exit_status": null'));
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /退出码/);
  fs.writeFileSync(report, original.replace('"exit_status": 0', '"exit_status": null').replace('"node --test reproduction"', '"manual"'));
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /manual-steps/);
  fs.writeFileSync(report, original);
  write(project, `${evidence}/reproduce.test.js`, "// altered after replay\n");
  const result = run(project, ["validate"], { expectFail: true });
  assert.match(String(result.stderr) + String(result.stdout), /replay 测试文件 SHA-256 不匹配/);
});

test("an inconclusive adjacent batch permits final audit but cannot converge", () => {
  const state = {
    current_phase: "report",
    rounds_consumed: 2,
    final_audit_attempt: 1,
    final_audit: { attempts: [{ attempt: 1, status: "complete", new_issues: 0 }], reentry_pending: false },
  };
  const finding = {
    id: "R1-F001-SEC", severity: "P2", decision: "accepted", verification: "pass",
    implementation_status: "fixed", commit: "abcdef1", test_files: ["tests/app.test.js"],
    adjacent_tests: ["tests/review/verifications/r1_f001_sec_adjacent.test.js"],
    adjacent_status: "inconclusive", reproduced: true, reproduction_status: "reproduced",
    change_origin: "pre-existing", original_ids: ["SEC-001"],
    evidence_dir: ".review-evidence/round-1/R1-F001-SEC", source: "review", manual: false,
  };
  const { convergenceReasons } = require("./lib/state");
  const reasons = convergenceReasons(state, { max_rounds: 2 }, { findings: [finding] }, "converged", { ackEmptyCoverage: true });
  assert.ok(reasons.some((reason) => /相邻测试批量验证尚未通过/.test(reason)));

  // Re-adjudication clears the finding's tests but preserves the original round's registry.
  const deferred = { ...finding, decision: "deferred", verification: "pending", implementation_status: "none",
    commit: null, test_files: [], adjacent_tests: [], adjacent_status: "not_required", adjacent_round: null };
  state.adjacent_registry = [{ round: 1, finding_id: finding.id, test_path: finding.adjacent_tests[0] }];
  state.rounds = [{ round: 1, status: "completed" }, { round: 2, status: "completed" }];
  const check = (target) => convergenceReasons(state, { max_rounds: 2 }, { findings: [deferred] }, target);
  for (const status of ["inconclusive", "fail", null]) {
    state.rounds[0].adjacent_batch = status ? { status } : null;
    for (const target of ["converged", "converged_with_manual_merge"]) {
      assert.match(check(target).join(" "), /round 1.*相邻测试批量验证尚未通过/);
    }
  }
  state.rounds[0].adjacent_batch = { status: "pass" };
  assert.deepStrictEqual(check("converged"), []);
});

test("reviewctl no longer accepts the removed merged-test argument", () => {
  const project = makeProject();
  init(project);
  const output = run(project, ["help"]);
  assert.doesNotMatch(output, /--merged-test/);
});

test("FUNC-001 blocks omitted candidates at the regular round boundary", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "FUNC-001");
  addCandidate(project, 1, "FUNC-002");
  run(project, ["advance", "--to", "adjudication"]);
  recordRejectedCandidate(project, 1, 1, ["FUNC-001"]);
  const failure = run(project, ["advance", "--to", "round_decision"], { expectFail: true });
  assert.match(String(failure.stderr), /candidate accounting.*FUNC-002/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"))).current_phase, "adjudication");
  recordRejectedCandidate(project, 1, 2, ["FUNC-002"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["validate"]);
});

test("FUNC-001 reconciles identities, exclusions, duplicate mappings and counts", () => {
  const { validateRoundCandidates } = require("./lib/validate");
  const project = makeProject();
  init(project);
  addRoundHandoffs(project, 1);
  for (const original of ["FUNC-001", "FUNC-002", "SEC-001", "REL-001"]) addCandidate(project, 1, original);
  const entry = { round: 1, raw_candidates: 4, duplicates: 2, screened_out: 1, replay_eligible: 1 };
  const data = { findings: [{ id: "R1-F001-FUNC", source: "review", original_ids: ["FUNC-001", "FUNC-002"] }] };
  const exclusions = [
    { original_id: "SEC-001", disposition: "duplicate", canonical_id: "R1-F001-FUNC", reason: "Same root cause" },
    { original_id: "REL-001", disposition: "screened_out_scope", reason: "Outside explicit MVP contract" },
  ];
  const check = () => {
    const errors = [];
    validateRoundCandidates(project, entry, data, errors);
    return errors.join("; ");
  };
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  assert.equal(check(), "");
  // Same-role duplicates can also be explicitly documented without double counting.
  exclusions.push({ original_id: "FUNC-002", disposition: "duplicate", canonical_id: "R1-F001-FUNC", reason: "Same claim" });
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  assert.equal(check(), "");
  for (const key of ["raw_candidates", "duplicates", "screened_out", "replay_eligible"]) {
    entry[key] += 1;
    assert.match(check(), new RegExp(key));
    entry[key] -= 1;
  }
  exclusions[2].canonical_id = "R1-F999-FUNC";
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  assert.match(check(), /canonical/);
  exclusions[2].canonical_id = "R1-F001-FUNC";
  exclusions[2].disposition = "screened_out_scope";
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  assert.match(check(), /FUNC-002/);
  exclusions.pop();
  exclusions.push({ original_id: "FUNC-999", disposition: "screened_out_scope", reason: "Invented candidate" });
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  assert.match(check(), /FUNC-999/);
  exclusions.pop();
  writeJson(project, ".review-evidence/round-1/screening.json", exclusions);
  data.findings[0].original_ids.push("FUNC-999");
  assert.match(check(), /FUNC-999/);
  data.findings[0].original_ids.pop();
  data.findings.push({ id: "R1-F002-FUNC", source: "review", original_ids: ["FUNC-001"] });
  assert.match(check(), /FUNC-001/);
  data.findings.pop();
  // Prior deferred and audit findings have independent accounting scopes.
  data.findings.push({ id: "R2-F001-FUNC", source: "review", original_ids: ["FUNC-001"], decision: "deferred" });
  data.findings.push({ id: "R1-F003-FUNC", source: "final-audit", original_ids: ["FA-001"] });
  assert.equal(check(), "");
  // Only the original inbox can establish submission provenance.
  fs.renameSync(path.join(project, ".review-evidence/round-1/inbox/functionality/FUNC-001"),
    path.join(project, ".review-evidence/round-1/R1-F001-FUNC"));
  assert.match(check(), /FUNC-001/);
});

test("FUNC-001 completed rounds are rechecked by validate and finalize", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  write(project, audit + "/targeted-review.md", "# Targeted Review\n");
  const record = ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "0", "--auditor", "independent-auditor"];
  assert.match(String(run(project, record, { expectFail: true }).stderr), /full_suite/);
  testPolicyFixtures.writeAuditEvidence(project, audit);
  const log = path.join(project, audit, "output-full-suite.log");
  const original = fs.readFileSync(log, "utf8");
  fs.appendFileSync(log, "EXIT_CODE=1\n");
  assert.match(String(run(project, record, { expectFail: true }).stderr), /EXIT_CODE/);
  fs.writeFileSync(log, original);
  run(project, record);
  fs.appendFileSync(log, "altered\n");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /摘要/);
  fs.writeFileSync(log, original);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"]);
  const finalReportPath = path.join(project, ".review-evidence/final-report.md");
  const finalReport = fs.readFileSync(finalReportPath);
  const finalized = JSON.parse(run(project, ["status", "--json"])).state;
  assert.equal(finalized.final_report_sha256, generatedReportFingerprint(finalReport.toString("utf8")));
  fs.appendFileSync(finalReportPath, "\nUSER NARRATIVE\n");
  run(project, ["validate"]);
  const narrativeReport = fs.readFileSync(finalReportPath, "utf8");
  write(project, ".review-evidence/final-report.md", narrativeReport.replace("- Status: CONVERGED", "- Status: INCOMPLETE"));
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /生成区 SHA-256/);
  fs.writeFileSync(finalReportPath, narrativeReport);
  run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"]);
  assert.match(fs.readFileSync(finalReportPath, "utf8"), /USER NARRATIVE/);
  addCandidate(project, 1, "FUNC-099");
  for (const args of [["validate"], ["finalize", "--status", "converged", "--ack-empty-coverage"]]) {
    const failure = run(project, args, { expectFail: true });
    assert.match(String(failure.stderr || failure.stdout), /candidate accounting/);
  }
});

test("FUNC-001 deduplicates identical batched inbox handoffs and rejects conflicts", () => {
  const { validateRoundCandidates } = require("./lib/validate");
  const project = makeProject();
  init(project);
  addCandidate(project, 1, "FUNC-001");
  const inbox = ".review-evidence/round-1/inbox/functionality/FUNC-001";
  const batch = JSON.parse(fs.readFileSync(path.join(project, inbox, "handoff.json")));
  batch.findings.push({ ...batch.findings[0], finding_id: "FUNC-002" });
  writeJson(project, `${inbox}/handoff.json`, batch);
  const data = { findings: [
    { id: "R1-F001-FUNC", role: "FUNC", original_ids: ["FUNC-001"] },
    { id: "R1-F002-FUNC", role: "FUNC", original_ids: ["FUNC-002"] },
  ] };
  const round = { round: 1, raw_candidates: 2, duplicates: 0, screened_out: 0, replay_eligible: 2 };
  for (const finding of data.findings) writeJson(project, `.review-evidence/round-1/${finding.id}/handoff.json`, batch);
  const check = () => {
    const errors = [];
    validateRoundCandidates(project, round, data, errors);
    return errors.join("; ");
  };
  assert.equal(check(), "");
  // Agents may save their complete batch response in each candidate inbox.
  writeHandoff(project, 1, "FUNC", "FUNC-002", batch.findings);
  assert.equal(check(), "");

  batch.findings[0].claim = "Conflicting copy";
  writeHandoff(project, 1, "FUNC", "FUNC-002", batch.findings);
  assert.match(check(), /FUNC-001.*矛盾/);
});

test("OPS-001 permits documented candidate promotion without losing evidence", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, {
    id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_promoted",
  });
  const inbox = ".review-evidence/round-1/inbox/functionality/FUNC-001";
  const candidate = "tests/review/candidates/r1_func_001.test.js";
  const handoff = JSON.parse(fs.readFileSync(path.join(project, inbox, "handoff.json")));
  handoff.findings[0].reproduction_file = candidate;
  writeJson(project, `${inbox}/handoff.json`, handoff);
  write(project, candidate, "// durable reproduction\n");
  run(project, ["validate"]);
  fs.renameSync(path.join(project, candidate), path.join(project, "tests/review/reproductions/r1_f001_promoted.test.js"));
  run(project, ["validate"]);
  run(project, ["advance", "--to", "repair"]);
  const promoted = path.join(project, "tests/review/reproductions/r1_f001_promoted.test.js");
  fs.unlinkSync(promoted);
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /复现测试/);
  fs.writeFileSync(promoted, "// durable reproduction\n");
  fs.unlinkSync(path.join(project, evidence, "reproduce.test.js"));
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /reproduce|reproduction_file/);
});

test("OPS-001 permits adjudicated rejected candidate deletion but rejects lost provenance", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "FUNC-001");
  const inbox = ".review-evidence/round-1/inbox/functionality/FUNC-001";
  const candidate = "tests/review/candidates/r1_func_001.test.js";
  const handoff = JSON.parse(fs.readFileSync(path.join(project, inbox, "handoff.json")));
  handoff.findings[0].reproduction_file = candidate;
  writeJson(project, `${inbox}/handoff.json`, handoff);
  write(project, candidate, "// candidate\n");
  run(project, ["advance", "--to", "adjudication"]);
  const id = recordRejectedCandidate(project, 1, 1, ["FUNC-001"]);
  fs.unlinkSync(path.join(project, candidate));
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["validate"]);
  fs.unlinkSync(path.join(project, `.review-evidence/round-1/${id}/reproduce.test.js`));
  const failure = run(project, ["validate"], { expectFail: true });
  assert.match(String(failure.stderr), /reproduction_file|reproduce/);
});

test("FUNC-002 reselecting a failed repair via adjudication requires a new implementation", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_retry" });
  const implement = ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"];
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n");
  run(project, ["advance", "--to", "repair"]);
  run(project, implement);
  run(project, ["advance", "--to", "verification"]);
  write(project, `${evidence}/verification-result.md`, "# Manual verification\n**Final Verdict**: fail\n");
  run(project, ["record-verification", "--id", id, "--status", "fail"]);
  run(project, ["advance", "--to", "adjudication"]);
  assert.equal(JSON.parse(run(project, ["status", "--json"])).state.active_finding, null);
  run(project, ["advance", "--to", "repair", "--finding", id]);
  run(project, ["advance", "--to", "verification"], { expectFail: true });
  const { state, findings: [finding] } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(state.active_finding, id);
  assert.equal(finding.verification_attempts, 1);
  assert.equal(finding.verification, "pending");
  assert.equal(finding.implementation_status, "none");
  run(project, implement);
  run(project, ["advance", "--to", "verification"]);
  write(project, `${evidence}/verification-result.md`, "# Manual verification\n**Final Verdict**: inconclusive\n");
  run(project, ["record-verification", "--id", id, "--status", "inconclusive"]);
  run(project, ["advance", "--to", "verification"], { expectFail: true });
  run(project, ["advance", "--to", "repair"], { expectFail: true });
  assert.ok(JSON.parse(run(project, ["status", "--json"])).state.next_action.includes(`mark-unresolved --id ${id}`));
});

test("FUNC-002 a terminal manual merge cannot silently reopen verification", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_merge" });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n## Manual Merge Guidance\nconflict\n");
  run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
  run(project, ["record-verification", "--id", id, "--status", "blocked_by_user_changes"]);
  assert.match(String(run(project, ["record-implementation", "--id", id, "--status", "blocked", "--reason", "duplicate"],
    { expectFail: true }).stderr), /已终结/);
  run(project, ["advance", "--to", "verification"], { expectFail: true });
  const { state, findings: [finding] } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(finding.verification, "blocked_by_user_changes");
  assert.equal(state.next_action, "advance --to round_decision");
  run(project, ["advance", "--to", "round_decision"]);
});

test("FUNC-002 preserves the repair limit through re-adjudication", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_retry" });
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n");
  write(project, `${evidence}/verification-result.md`, "# Manual verification\n**Final Verdict**: fail\n");
  run(project, ["advance", "--to", "repair"]);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      run(project, ["advance", "--to", "repair", "--finding", "R1-F999-FUNC"], { expectFail: true });
      run(project, ["advance", "--to", "repair", "--finding", id]);
    }
    run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
    run(project, ["advance", "--to", "verification"]);
    if (attempt) write(project, `${evidence}/verification-result.md`, "# Manual verification after second repair\n**Final Verdict**: fail\n");
    run(project, ["record-verification", "--id", id, "--status", "fail"]);
    run(project, ["record-verification", "--id", id, "--status", "fail"], { expectFail: true });
  }
  run(project, ["advance", "--to", "repair"], { expectFail: true });
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "repair"], { expectFail: true });
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FUNC-001", "--severity", "P2",
    "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  const finding = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"))).findings[0];
  assert.equal(finding.verification_attempts, 2);
  run(project, ["advance", "--to", "repair"], { expectFail: true });
  run(project, ["mark-unresolved", "--id", id, "--reason", "Two attempts exhausted"]);
  run(project, ["advance", "--to", "round_decision"]);
});

test("an inconclusive verification can be reassigned once without another repair", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_retry" });
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n");
  write(project, `${evidence}/verification-result.md`, "# Manual verification\n**Final Verdict**: inconclusive\n");
  const log = `${evidence}/attempt-1.log`;
  run(project, ["run-logged", "--command", "node --test", "--log", log]);
  testPolicyFixtures.appendReport(project, `${evidence}/verification-result.md`, "Reviewctl Verification Evidence", {
    verdict: "inconclusive", regression: { log }, full_test_suite: { log },
  });
  run(project, ["advance", "--to", "repair"]);
  run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
  run(project, ["advance", "--to", "verification"]);
  const check = ["record-verification", "--id", id, "--status", "inconclusive"];
  const wrong = run(project, ["record-verification", "--id", id, "--status", "fail"], { expectFail: true });
  assert.match(String(wrong.stderr), /Final Verdict/);
  run(project, check);
  run(project, check, { expectFail: true });
  run(project, ["advance", "--to", "verification"]);
  assert.match(String(run(project, check, { expectFail: true }).stderr), /上次验证/);
  fs.appendFileSync(path.join(project, evidence, "verification-result.md"), "Same log, edited notes.\n");
  assert.match(String(run(project, check, { expectFail: true }).stderr), /独立运行/);
  assert.ok(!fs.existsSync(path.join(project, evidence, "verification-attempt-2.md")));
  write(project, `${evidence}/verification-result.md`, "# Manual verification after retry\n**Final Verdict**: pass\n");
  testPolicyFixtures.writeVerificationEvidence(project, evidence, { implementation_status: "already_fixed" });
  fs.copyFileSync(path.join(project, log), path.join(project, evidence, "verification-full.log"));
  const pass = ["record-verification", "--id", id, "--status", "pass", "--adjacent-reason", "manual fixture"];
  assert.match(String(run(project, pass, { expectFail: true }).stderr), /独立运行/);
  assert.equal(JSON.parse(run(project, ["status", "--json"])).findings[0].verification_attempts, 1);
  write(project, `${evidence}/verification-result.md`, "# Manual verification after retry\n**Final Verdict**: blocked\n");
  run(project, check);
  assert.match(fs.readFileSync(path.join(project, evidence, "verification-attempt-1.md"), "utf8"), /inconclusive/);
  run(project, ["advance", "--to", "verification"], { expectFail: true });
  run(project, ["mark-unresolved", "--id", id, "--reason", "environment unavailable"]);
  run(project, ["advance", "--to", "round_decision"]);
});

test("FUNC-002 skips exhausted findings when selecting the next repair", () => {
  const project = makeProject();
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_retry" });
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n");
  write(project, `${evidence}/verification-result.md`, "# Manual verification\n**Final Verdict**: fail\n");
  run(project, ["advance", "--to", "repair"]);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      run(project, ["advance", "--to", "repair", "--finding", "R1-F999-FUNC"], { expectFail: true });
      run(project, ["advance", "--to", "repair", "--finding", id]);
    }
    run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
    run(project, ["advance", "--to", "verification"]);
    if (attempt) write(project, `${evidence}/verification-result.md`, "# Manual verification after second repair\n**Final Verdict**: fail\n");
    run(project, ["record-verification", "--id", id, "--status", "fail"]);
  }
  run(project, ["advance", "--to", "adjudication"]);
  const second = "R1-F002-FUNC";
  const secondEvidence = `.review-evidence/round-1/${second}`;
  addCandidate(project, 1, "FUNC-002");
  for (const name of ["counterexample.md", "adjudication.md", "replay-review.md", "reproduce.test.js", "implementation-result.md"]) {
    write(project, `${secondEvidence}/${name}`, fs.readFileSync(path.join(project, evidence, name), "utf8"));
  }
  write(project, "tests/review/reproductions/r1_f002_retry.test.js", "// second reproduction\n");
  run(project, ["record-finding", "--id", second, "--role", "FUNC", "--original-id", "FUNC-002", "--severity", "P2",
    "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  run(project, ["advance", "--to", "repair"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"))).active_finding, second);
  run(project, ["record-implementation", "--id", second, "--status", "blocked", "--reason", "dependency missing"]);
  run(project, ["next-finding"], { expectFail: true });
  run(project, ["mark-unresolved", "--id", id, "--reason", "repair budget exhausted"]);
  const { state } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(state.active_finding, second);
  assert.equal(state.next_action, "advance --to round_decision");
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
});

test("init records max_rounds and generated views", () => {
  const project = makeProject();
  const output = run(project, [
    "init",
    "--max-rounds",
    "3",
    "--user-confirmed",
  ]);
  assert.match(output, /init/i);
  const config = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/review-config.json"), "utf8")
  );
  assert.equal(config.max_rounds, 3);
  assert.equal(config.clean_rounds, 2);
  assert.equal(config.confirmed_by_user, true);
  assert.ok(fs.existsSync(path.join(project, ".review-evidence/state.json")));
  assert.ok(fs.existsSync(path.join(project, ".review-evidence/findings.json")));
  assert.ok(fs.existsSync(path.join(project, ".review-evidence/run-state.md")));
  const baseline = fs.readFileSync(path.join(project, ".review-evidence/baseline.md"), "utf8");
  assert.match(baseline, /Test Scope \/ Regression Policy/);
  assert.match(baseline, /Tiering mode/);
  assert.match(baseline, /Baseline full result/);
  assert.match(baseline, /Expected test count/);
  assert.match(baseline, /Full suite composition/);
  assert.match(baseline, /Feature matrix/);
  assert.match(baseline, /Full test command/);
  assert.match(baseline, /High-risk paths/);
  const warnings = JSON.parse(run(project, ["validate", "--json"])).warnings;
  const rejected = run(project, ["advance", "--to", "review"], { expectFail: true });
  for (const message of [warnings.join("\n"), String(rejected.stderr)]) {
    assert.match(message, /\[TODO\].*Included.*High-risk paths/);
    assert.match(message, /Long-running test inventory/);
    assert.match(message, /Expected test count/);
    assert.match(message, /references\/evidence-structure.md/);
  }
  fs.unlinkSync(path.join(project, ".review-evidence/review-config.json"));
  run(project, ["init", "--max-rounds", "2", "--user-confirmed"], { expectFail: true });
});

test("code quality policy requires a baseline result and GREEN evidence tied to the repair tree", () => {
  const project = makeProject();
  testPolicyFixtures.writeBaseline(project);
  const baselinePath = path.join(project, ".review-evidence/baseline.md");
  let baseline = fs.readFileSync(baselinePath, "utf8");
  baseline = baseline
    .replace("Code quality command: not_applicable: no formatter or linter applies to synthetic fixture", "Code quality command: cargo fmt --all -- --check && cargo clippy --workspace --all-targets --all-features -- -D warnings")
    .replace("Code quality policy: run the declared formatter/linter before each repair commit; no tool applies to this fixture", "Code quality policy: run formatter and linter before each repair commit")
    .replace("Baseline code quality result: not_applicable", "Baseline code quality result: pass")
    .replace("Baseline code quality log: not_applicable", "Baseline code quality log: .review-evidence/baseline-quality.log");
  fs.writeFileSync(baselinePath, baseline);
  const qualityCommand = "cargo fmt --all -- --check && cargo clippy --workspace --all-targets --all-features -- -D warnings";
  write(project, ".review-evidence/baseline-quality.log", `QUALITY_COMMAND=${qualityCommand}\nEXIT_CODE=0\n`);
  let parsed = testPolicy.parseBaselinePolicy(project);
  assert.deepEqual(parsed.errors, []);

  const tree = testPolicy.gitTree(project, "HEAD");
  const log = ".review-evidence/round-1/R1-F001-FUNC/output-quality.log";
  write(project, log, `QUALITY_COMMAND=${qualityCommand}\nEXIT_CODE=0\n`);
  const evidence = {
    status: "pass", command: qualityCommand, exit_status: 0,
    tree_hash_before: tree, tree_hash_after: tree,
    run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
    log,
  };
  assert.deepEqual(testPolicy.validateQualityRun(project, evidence, parsed.policy, "GREEN quality evidence", tree), []);
  assert.match(testPolicy.validateQualityRun(project, { ...evidence, exit_status: 1 }, parsed.policy, "GREEN quality evidence", tree).join("; "), /exit_status/);
  assert.match(testPolicy.validateQualityRun(project, { ...evidence, tree_hash_after: "f".repeat(40) }, parsed.policy, "GREEN quality evidence", tree).join("; "), /tree hash/);
  const id = "R1-F001-FUNC";
  const dir = ".review-evidence/round-1/" + id;
  const { guardCommit } = require("./lib/validate");
  const data = { findings: [{ id, evidence_dir: dir, decision: "accepted" }] };
  const state = { rounds: [], repair_baseline_index: { files: {}, head: testPolicyFixtures.git(project, ["rev-parse", "HEAD"]) } };
  write(project, "src/fix.js", "module.exports = 1;\n");
  testPolicyFixtures.git(project, ["add", "src/fix.js"]);
  const staged = testPolicyFixtures.git(project, ["write-tree"]);
  const full = testPolicyFixtures.fullSuite(project, dir, staged);
  const guard = qualityLog => {
    const quality_checks = { ...evidence, log: qualityLog, tree_hash_before: staged, tree_hash_after: staged };
    write(project, dir + "/implementation-result.md", "## Reviewctl GREEN Evidence\n```json\n" +
      JSON.stringify({ full_suite: full, quality_checks }) + "\n```\n");
    return guardCommit(project, id, [], data, state);
  };
  assert.match(guard(parsed.policy.qualityLog).join(" "), /独立运行的日志/);
  assert.deepEqual(guard(log), []);
  write(project, log, `QUALITY_COMMAND=${qualityCommand}\nEXIT_CODE=1\n`);
  assert.match(testPolicy.validateQualityRun(project, evidence, parsed.policy, "GREEN quality evidence", tree).join("; "), /EXIT_CODE=0/);
});

test("expectFail distinguishes successful commands and preserves failure diagnostics", () => {
  const project = makeProject();
  const failure = run(project, ["init", "--max-rounds", "2"], { expectFail: true });
  assert.notEqual(failure.status, 0);
  assert.ok("stdout" in failure);
  assert.ok("stderr" in failure);
  assert.notEqual(String(failure.stderr), "");

  assert.throws(
    () => run(project, ["init", "--max-rounds", "2", "--user-confirmed"], { expectFail: true }),
    /expected failure: init/
  );
});

test("init refuses missing user confirmation or invalid max_rounds", () => {
  const project = makeProject();
  run(project, ["init", "--max-rounds", "3"], { expectFail: true });
  run(project, ["init", "--max-rounds", "1", "--user-confirmed"], {
    expectFail: true,
  });
  run(project, ["init", "--max-rounds", "3", "--user-confirmed", "false"], {
    expectFail: true,
  });
});

test("init requires a Git worktree root with a committed baseline", () => {
  const project = makeProject();
  const nested = path.join(project, "nested");
  fs.mkdirSync(nested);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-unborn-"));
  temporaryProjects.push(empty);
  execFileSync("git", ["init", "-q"], { cwd: empty });
  for (const dir of [nested, empty]) {
    run(dir, ["init", "--max-rounds", "2", "--user-confirmed"], { expectFail: true });
    assert.ok(!fs.existsSync(path.join(dir, ".review-evidence")));
  }
});

test("illegal phase transition is rejected", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  run(project, ["advance", "--to", "repair"], { expectFail: true });
});

test("new-inbox creates the canonical path and rejects bad ids", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  run(project, [
    "new-inbox",
    "--round",
    "1",
    "--role",
    "SEC",
    "--temp-id",
    "SEC-001",
  ]);
  assert.ok(
    fs.existsSync(
      path.join(
        project,
        ".review-evidence/round-1/inbox/security/SEC-001/meta.json"
      )
    )
  );
  const scaffold = JSON.parse(fs.readFileSync(path.join(project,
    ".review-evidence/round-1/inbox/security/SEC-001/handoff.json"), "utf8"));
  assert.equal(scaffold.review_status, "pending");
  assert.deepEqual(scaffold.findings, []);
  run(
    project,
    ["new-inbox", "--round", "1", "--role", "SEC", "--temp-id", "BAD-001"],
    { expectFail: true }
  );
});

test("review to adjudication needs three role handoffs", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  run(project, ["advance", "--to", "adjudication"], { expectFail: true });
  addRoundHandoffs(project, 1);
  const file = ".review-evidence/round-1/inbox/security/SEC-001/handoff.json";
  const handoff = JSON.parse(fs.readFileSync(path.join(project, file)));
  writeJson(project, file, { ...handoff, review_status: "blocked" });
  assert.match(String(run(project, ["advance", "--to", "adjudication"], { expectFail: true }).stderr), /实际开展评审/);
  writeJson(project, file, { ...handoff, review_status: "partial" });
  run(project, ["advance", "--to", "adjudication"]);
});

test("accepted finding requires evidence before it is recorded", () => {
  const project = makeProject();
  init(project);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  run(project, ["advance", "--to", "adjudication"]);

  const findingArgs = [
    "record-finding",
    "--id",
    "R1-F001-SEC",
    "--role",
    "SEC",
    "--original-id",
    "SEC-001",
    "--severity",
    "P1",
    "--decision",
    "accepted",
    "--reproduced",
    "true",
    "--reproduction-status",
    "reproduced",
    "--evidence-dir",
    ".review-evidence/round-1/R1-F001-SEC",
    "--challenge-required",
    "true",
    "--challenge-result",
    "supports",
    "--change-origin",
    "pre-existing",
  ];
  run(project, findingArgs, { expectFail: true });

  write(project, ".review-evidence/round-1/R1-F001-SEC/counterexample.md", "# Counterexample\n");
  write(project, ".review-evidence/round-1/R1-F001-SEC/adjudication.md", "# Adjudication\n\n## Scope & Contract Check\nok\n\n## Decision\n**Status**: accepted\n");
  write(project, ".review-evidence/round-1/R1-F001-SEC/reproduce.test.js", "// repro\n");
  write(project, "tests/review/reproductions/r1_f001_auth_bypass.test.js", "// formal repro\n");
  run(project, findingArgs, { expectFail: true });

  write(project, ".review-evidence/round-1/R1-F001-SEC/replay-review.md", "# Replay Review\n\n**Status**: reproduced\n");
  const noOriginArgs = [];
  for (let index = 0; index < findingArgs.length; index += 1) {
    if (findingArgs[index] === "--change-origin") {
      index += 1;
      continue;
    }
    noOriginArgs.push(findingArgs[index]);
  }
  run(project, noOriginArgs, { expectFail: true });
  run(project, findingArgs);
  run(project, ["advance", "--to", "repair"]);
});

test("a reproduced problem with unknown origin needs real replay evidence and blocks P2 convergence", () => {
  const project = makeProject();
  init(project);
  startAdjudication(project, 1);
  const dir = ".review-evidence/round-1/R1-F001-FUNC";
  const args = ["record-finding", "--id", "R1-F001-FUNC", "--role", "FUNC", "--original-id", "FUNC-001",
    "--severity", "P2", "--decision", "needs-evidence", "--change-origin", "undetermined",
    "--reproduced", "true", "--reproduction-status", "reproduced"];
  write(project, dir + "/counterexample.md", "Observed mismatch\n");
  write(project, dir + "/adjudication.md", "**Status**: needs-evidence\n");
  write(project, dir + "/manual-steps.md", "Compare the displayed value with the expected one.\n");
  assert.match(String(run(project, args, { expectFail: true }).stderr), /replay-review/);
  write(project, dir + "/replay-review.md", "**Status**: reproduced\n");
  run(project, args);
  run(project, ["validate"]);
  const data = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json")));
  const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json")));
  assert.match(convergenceReasons(state, { max_rounds: 2 }, data, "converged").join(), /origin_unknown/);
  write(project, dir + "/manual-steps.md", "Changed after recording.\n");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /SHA-256/);
});

test("round closure counts an upgraded deferred P2 without predeclaring counts", () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "FUNC-001", "P3");
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-1/R1-F001-FUNC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\\n\\n## Decision\\n**Status**: deferred\\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\\n\\n**Status**: reproduced\\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\\n");
  const findingArgs = ["record-finding", "--id", "R1-F001-FUNC", "--role", "FUNC", "--original-id", "FUNC-001", "--severity", "P3", "--decision", "deferred", "--reproduced", "true", "--reproduction-status", "reproduced", "--evidence-dir", evidence, "--change-origin", "pre-existing", "--deferred-reason", "limited repair capacity", "--disposition-plan", "address in the next release"];
  run(project, findingArgs);
  findingArgs[findingArgs.indexOf("P3")] = "P2";
  run(project, findingArgs);

  run(project, ["advance", "--to", "round_decision"]);
  const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8"));
  assert.equal(state.current_phase, "round_decision");
  assert.equal(state.rounds[0].new_in_scope_p0p1p2, 1);
  assert.equal(state.rounds[0].replay_eligible, 1);
  assert.equal(state.rounds[0].raw_candidates, 1);
  run(project, ["validate"]);
});

test("prior-round deferred must be reviewed before leaving adjudication", () => {
  const project = makeProject();
  init(project, 3);
  const { args } = setupDeferredFinding(project);
  startAdjudication(project, 2);

  const blocked = run(project, ["advance", "--to", "round_decision"], { expectFail: true });
  assert.match(String(blocked.stderr), /deferred.*复核|复核.*deferred/i);

  const missing = run(project, args, { expectFail: true });
  assert.match(String(missing.stderr), /deferred-review/);
  const before = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"))).findings[0];

  const review = ["record-deferred-review", "--id", before.id, "--action", "continue"];
  run(project, review, { expectFail: true });
  run(project, [...review, "--reason", "still deferred this round"]);
  run(project, ["advance", "--to", "round_decision"]);

  const data = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8"));
  assert.equal(data.findings.length, 1);
  assert.equal(data.findings[0].decision, "deferred");
  assert.equal(data.findings[0].deferred_review_action, "continue");
  assert.equal(data.findings[0].deferred_review_round, 2);
  assert.equal(data.findings[0].deferred_review_reason, "still deferred this round");
  for (const key of ["authorization_receipts", "challenge_result", "verification_attempts", "disposition_plan", "original_ids"]) {
    assert.deepEqual(data.findings[0][key], before[key]);
  }
  run(project, ["advance", "--to", "final_audit"], { expectFail: true });
});

test("prior-round deferred can be included without duplicating the finding", () => {
  const project = makeProject();
  init(project, 2);
  const { evidence } = setupDeferredFinding(project);
  startAdjudication(project, 2);

  const before = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8")).findings[0];
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
  write(project, "tests/review/reproductions/r1_f001_perf.test.js", "// formal repro\n");
  run(project, ["record-deferred-review", "--id", before.id, "--action", "include", "--reason", "now worth fixing this round"]);
  run(project, ["advance", "--to", "repair"]);

  const data = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8"));
  assert.equal(data.findings.length, 1);
  assert.equal(data.findings[0].id, "R1-F001-PERF");
  assert.equal(data.findings[0].created_at, before.created_at);
  assert.equal(data.findings[0].decision, "accepted");
  assert.equal(data.findings[0].deferred_review_action, "include");
  assert.equal(data.findings[0].deferred_review_round, 2);
});

for (const included of [false, true]) test(`prior-round deferred can become needs-evidence and be adjudicated again (included=${included})`, () => {
  const project = makeProject();
  init(project, 3);
  const { evidence } = setupDeferredFinding(project);
  const id = "R1-F001-PERF";
  startAdjudication(project, 2);
  if (included) {
    write(project, `${evidence}/adjudication.md`, "**Status**: accepted\n");
    write(project, "tests/review/reproductions/r1_f001_perf.test.js", "// formal repro\n");
    run(project, ["record-deferred-review", "--id", id, "--action", "include", "--reason", "dependency ready"]);
    run(project, ["advance", "--to", "repair"]);
    write(project, `${evidence}/implementation-result.md`, "Blocked while rechecking the original evidence.\n");
    run(project, ["record-implementation", "--id", id, "--status", "blocked", "--reason", "origin uncertain"]);
    run(project, ["advance", "--to", "adjudication"]);
  }
  write(project, `${evidence}/adjudication.md`, "**Status**: needs-evidence\n");
  const args = ["record-finding", "--id", id, "--role", "PERF", "--original-id", "PERF-001",
    "--severity", "P2", "--decision", "needs-evidence", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--change-origin", "undetermined"];
  run(project, args);
  const { state, findings } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].decision, "needs-evidence");
  assert.equal(findings[0].needs_evidence_clarity, "origin_unknown");
  assert.equal(findings[0].deferred_review_action, included ? "include" : null);
  assert.equal(findings[0].deferred_review_round, included ? 2 : null);
  assert.match(convergenceReasons(state, { max_rounds: 3 }, { findings }, "converged").join(), /origin_unknown/);
  assert.match(String(run(project, [...args, "--deferred-review-action", "continue",
    "--deferred-review-reason", "still uncertain"], { expectFail: true }).stderr), /needs-evidence/);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["validate"]);
  startAdjudication(project, 3);
  write(project, `${evidence}/adjudication.md`, "**Status**: rejected\n");
  run(project, ["record-finding", "--id", id, "--role", "PERF", "--original-id", "PERF-001",
    "--severity", "P2", "--decision", "rejected", "--reproduced", "false",
    "--reproduction-status", "not-reproduced", "--change-origin", "pre-existing"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["validate"]);
});

test("prior-round deferred still needs counter-evidence after include and cannot_fix", () => {
  const project = makeProject();
  init(project, 3);
  const { evidence } = setupDeferredFinding(project);
  startAdjudication(project, 2);
  const id = "R1-F001-PERF";
  const review = ["record-deferred-review", "--id", id, "--action"];
  write(project, `${evidence}/adjudication.md`, "**Status**: accepted\n");
  write(project, "tests/review/reproductions/r1_f001_perf.test.js", "// formal repro\n");
  run(project, [...review, "include", "--reason", "now in scope"]);
  run(project, ["advance", "--to", "repair", "--finding", id]);
  write(project, `${evidence}/implementation-result.md`, "Cannot reproduce the original claim.\n");
  run(project, ["record-implementation", "--id", id, "--status", "cannot_fix", "--reason", "recheck claim"]);
  run(project, ["advance", "--to", "adjudication"]);

  write(project, `${evidence}/adjudication.md`, "**Status**: rejected\n");
  const reject = ["record-finding", "--id", id, "--role", "PERF", "--original-id", "PERF-001",
    "--severity", "P2", "--decision", "rejected", "--reproduced", "false",
    "--reproduction-status", "not-reproduced", "--change-origin", "pre-existing"];
  assert.match(String(run(project, reject, { expectFail: true }).stderr), /deferred-review/);
  const change = [...reject, "--deferred-review-action", "reject", "--deferred-review-reason", "independent replay"];
  assert.match(String(run(project, change, { expectFail: true }).stderr), /not-reproduced/);
  const replay = `${evidence}/replay-review.md`;
  const previous = fs.readFileSync(path.join(project, replay), "utf8");
  write(project, replay, previous + "\n**Status**: not-reproduced\n");
  assert.match(String(run(project, change, { expectFail: true }).stderr), /not-reproduced/);
  const corrected = previous.replace("Status**: reproduced", "Status**: not-reproduced");
  write(project, replay, corrected);
  run(project, [...review, "reject", "--reason", "independent replay"]);
  write(project, replay, previous);
  assert.match(String(run(project, ["advance", "--to", "round_decision"], { expectFail: true }).stderr), /not-reproduced/);
  write(project, replay, corrected);
  const data = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json")));
  const [finding] = data.findings;
  assert.equal(finding.decision, "rejected");
  assert.equal(finding.deferred_review_action, "reject");
  assert.equal(finding.deferred_review_round, 2);
  assert.equal(finding.deferred_review_reason, "independent replay");
  finding.deferred_review_action = "include";
  writeJson(project, ".review-evidence/findings.json", data);
  assert.match(String(run(project, ["advance", "--to", "round_decision"], { expectFail: true }).stderr), /include.*rejected/);
  finding.deferred_review_action = "reject";
  writeJson(project, ".review-evidence/findings.json", data);
  run(project, ["advance", "--to", "round_decision"]);
});

test("prior-round deferred can be rejected with counter-evidence", () => {
  const project = makeProject();
  init(project, 2);
  const { evidence } = setupDeferredFinding(project);
  startAdjudication(project, 2);

  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: rejected\n");
  const review = ["record-deferred-review", "--id", "R1-F001-PERF", "--action", "reject", "--reason", "new counter-evidence"];
  assert.match(String(run(project, review, { expectFail: true }).stderr), /not-reproduced/);
  const replay = `${evidence}/replay-review.md`;
  write(project, replay, fs.readFileSync(path.join(project, replay), "utf8").replace("Status**: reproduced", "Status**: not-reproduced"));
  run(project, review);
  run(project, ["advance", "--to", "round_decision"]);

  const data = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8"));
  assert.equal(data.findings.length, 1);
  assert.equal(data.findings[0].decision, "rejected");
  assert.equal(data.findings[0].deferred_review_action, "reject");
  const { state } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(state.rounds[0].new_in_scope_p0p1p2, 1);
  assert.equal(state.rounds[1].replay_eligible, 0);
  run(project, ["validate"]);
  assert.equal(data.findings[0].deferred_review_round, 2);
});

test("re-adjudication retires an adjacent promotion until explicitly promoted again", () => {
  const project = makeProject();
  const id = "R1-F001-FUNC";
  const formal = "tests/fix.test.js";
  const adjacent = "tests/review/verifications/r1_f001_func_adjacent_edge.test.js";
  const git = (...args) => testPolicyFixtures.git(project, args);
  const plan = () => JSON.parse(run(project, ["adjacent-plan", "--scope", "all"])).test_paths;
  const promotions = () => JSON.parse(run(project, ["status", "--json"])).state.adjacent_promotions;
  const promote = ["promote-adjacent-test", "--test", adjacent, "--finding", id, "--formal-test", formal,
    "--reason", "The formal test covers the same boundary"];
  write(project, formal, "require('node:test')('empty input', () => require('node:assert/strict').equal(''.trim(), ''));\n");
  git("add", formal);
  git("commit", "-qm", "existing regression");
  init(project);
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_func" });
  const verify = (...tests) => {
    run(project, ["advance", "--to", "repair"]);
    write(project, evidence + "/implementation-result.md", "## RED\nAlready fixed\n## GREEN\nVerified in HEAD\n");
    run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--commit", git("rev-parse", "HEAD"), "--test", formal]);
    run(project, ["advance", "--to", "verification"]);
    write(project, evidence + "/verification-result.md", "**Final Verdict**: pass\n");
    run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-reason", "One boundary case", ...tests]);
    run(project, ["advance", "--to", "round_decision"]);
  };
  write(project, adjacent, fs.readFileSync(path.join(project, formal)));
  verify("--adjacent-test", adjacent);
  recordAdjacentPass(project, "round");
  run(project, promote);
  const [original] = promotions();
  assert.deepEqual(plan(), []);

  startAdjudication(project, 2);
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FUNC-001", "--severity", "P2",
    "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  run(project, ["validate"]);
  assert.deepEqual(plan(), [adjacent]);
  verify();
  assert.deepEqual(plan(), [adjacent]);
  run(project, promote);
  assert.deepEqual(plan(), []);
  const history = promotions();
  assert.equal(history.length, 2);
  const { invalidated_at, ...retained } = history[0];
  assert.ok(invalidated_at);
  assert.deepEqual(retained, original);
  assert.match(String(run(project, promote, { expectFail: true }).stderr), /已经升级/);
  run(project, ["validate"]);
  run(project, ["advance", "--to", "final_audit"]);
  fs.appendFileSync(path.join(project, formal), "// user adds a new case\n");
  git("commit", "-qm", "extend the formal test during audit", "--", formal);
  run(project, ["record-audit", "--attempt", "1", "--status", "failed", "--new-issues", "0", "--auditor", "audit"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"], { expectFail: true });
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
});

test("full happy path reaches converged", () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "SEC-001", "P1");
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-1/R1-F001-SEC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Scope & Contract Check\nok\n\n## Decision\n**Status**: accepted\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  write(project, "tests/review/reproductions/r1_f001_auth_bypass.test.js", "// formal repro\n");
  run(project, [
    "record-finding",
    "--id",
    "R1-F001-SEC",
    "--role",
    "SEC",
    "--original-id",
    "SEC-001",
    "--severity",
    "P1",
    "--decision",
    "accepted",
    "--reproduced",
    "true",
    "--reproduction-status",
    "reproduced",
    "--evidence-dir",
    evidence,
    "--challenge-required",
    "true",
    "--challenge-result",
    "supports",
    "--change-origin",
    "pre-existing",
  ]);

  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nconfirmed\n\n## GREEN Phase\npass\n");
  write(project, "src/app.js", "module.exports = 1;\n");
  write(project, "tests/app.test.js", "// R1-F001-SEC\n");
  execFileSync("git", ["add", "src/app.js", "tests/app.test.js"], { cwd: project });
  testPolicyFixtures.writeGreenEvidence(
    project,
    evidence,
    testPolicyFixtures.git(project, ["write-tree"])
  );
  run(project, [
    "guard-commit",
    "--finding",
    "R1-F001-SEC",
    "--test",
    "tests/app.test.js",
  ]);
  execFileSync("git", ["commit", "-qm", "fix(review): R1-F001-SEC test"], {
    cwd: project,
  });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: project,
    encoding: "utf8",
  }).trim();
  run(project, [
    "record-implementation",
    "--id",
    "R1-F001-SEC",
    "--status",
    "fixed",
    "--commit",
    commit,
    "--test",
    "tests/app.test.js",
  ]);
  run(project, ["advance", "--to", "verification"]);
  write(project, `${evidence}/verification-result.md`, "# Verification Result\n\n**Final Verdict**: fail\n");
  write(project, "tests/review/verifications/r1_f001_auth_adjacent.test.js", "// adjacent\n");
  write(project, "tests/review/verifications/r1_f001_auth_adjacent_edge.test.js", "// adjacent edge\n");
  run(project, [
    "record-verification",
    "--id",
    "R1-F001-SEC",
    "--status",
    "pass",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent.test.js",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent_edge.test.js",
  ], { expectFail: true });

  write(project, `${evidence}/verification-result.md`, "# Verification Result\n\n**Final Verdict**: pass\n");
  run(project, [
    "record-verification",
    "--id",
    "R1-F001-SEC",
    "--status",
    "pass",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent.test.js",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent_edge.test.js",
  ], { expectFail: true });
  const adjacent = "tests/review/verifications/r1_f001_auth_adjacent.test.js";
  const finding = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"))).findings[0];
  testPolicyFixtures.writeVerificationEvidence(project, evidence, finding);
  for (const invalid of [adjacent, adjacent.replace("verifications/", "verifications/./")]) {
    run(project, ["record-verification", "--id", finding.id, "--status", "pass",
      "--adjacent-test", adjacent, "--adjacent-test", invalid], { expectFail: true });
  }
  run(project, [
    "record-verification",
    "--id",
    "R1-F001-SEC",
    "--status",
    "pass",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent.test.js",
    "--adjacent-test",
    "tests/review/verifications/r1_f001_auth_adjacent_edge.test.js",
  ]);
  run(project, ["advance", "--to", "round_decision"]);

  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 2);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "review"], { expectFail: true });
  const missingAggregate = run(project, ["advance", "--to", "final_audit"], { expectFail: true });
  assert.match(String(missingAggregate.stderr), /全历史相邻测试/);
  assert.equal(JSON.parse(run(project, ["adjacent-plan", "--scope", "round"])).test_paths.length, 0);
  assert.equal(JSON.parse(run(project, ["adjacent-plan", "--scope", "all"])).test_paths.length, 2);
  // Isolated synthetic lifecycle evidence: a failed aggregate reopens this round.
  const aggregatePlan = JSON.parse(run(project, ["adjacent-plan", "--scope", "all"]));
  const aggregateLog = ".review-evidence/aggregate-failed.log";
  write(project, aggregateLog, `COMMAND=${aggregatePlan.command}\nEXIT_CODE=1\n`);
  run(project, ["record-final-adjacent-batch", "--attempt", "1", "--status", "fail",
    "--command", aggregatePlan.command, "--exit-status", "1", "--tree-hash", testPolicy.gitTree(project, "HEAD"),
    "--tested-commit", testPolicyFixtures.git(project, ["rev-parse", "HEAD"]), "--log", aggregateLog,
    "--test-count", "2", "--failed-count", "1", "--failed-finding", "R1-F001-SEC"]);
  const failedAggregate = run(project, ["advance", "--to", "final_audit"], { expectFail: true });
  assert.match(String(failedAggregate.stderr), /全历史相邻测试/);
  run(project, ["advance", "--to", "adjudication"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"))).final_audit_attempt, 0);
  assert.match(String(run(project, ["advance", "--to", "round_decision"], { expectFail: true }).stderr), /失败候选/);
  addCandidate(project, 2, "FUNC-002");
  recordRejectedCandidate(project, 2, 1, ["FUNC-002"]);
  run(project, ["advance", "--to", "round_decision"]);
  const git = (...args) => testPolicyFixtures.git(project, args);
  const formal = "tests/app.test.js";
  const verified = git("rev-parse", "HEAD");
  git("rm", "-q", formal);
  git("commit", "-qm", "delete the verified test");
  write(project, formal, "// unrelated test at the original path\n");
  git("add", formal);
  git("commit", "-qm", "reuse the deleted path");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /测试文件不存在/);
  git("checkout", "-q", "--detach", verified);

  // Follow the pure rename even when a later commit extends the test.
  const renamed = "tests/renamed.test.js";
  git("mv", formal, renamed);
  git("commit", "-qm", "rename a regression test");
  run(project, ["validate"]);
  const pureRename = git("rev-parse", "HEAD");
  const original = fs.readFileSync(path.join(project, renamed));
  fs.appendFileSync(path.join(project, renamed), "require('node:assert').equal(2, 2);\n");
  git("commit", "-qam", "append another regression");
  run(project, ["validate"]);
  const extended = git("rev-parse", "HEAD");

  // Reusing the old name neither invalidates nor replaces the moved test.
  write(project, formal, "// unrelated test at the original path\n");
  git("add", formal);
  git("commit", "-qm", "reuse the old name after a rename");
  run(project, ["validate"]);
  git("rm", "-q", renamed);
  git("commit", "-qm", "remove only the moved test");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /测试文件不存在/);
  git("checkout", "-q", "--detach", extended);

  // Restoring the original bytes cannot turn a deletion or a rewrite into a pure rename.
  git("rm", "-q", renamed);
  git("commit", "-qm", "delete the regression");
  write(project, renamed, original);
  git("add", renamed);
  git("commit", "-qm", "recreate the file");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /测试文件不存在/);
  git("checkout", "-q", "--detach", pureRename);
  const rewritten = "tests/rewritten.test.js";
  git("mv", renamed, rewritten);
  write(project, rewritten, "// unrelated test\n");
  git("commit", "-qam", "rename and rewrite together");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /测试文件不存在/);
  git("checkout", "-q", "--detach", extended);
  // Later rounds may change HEAD without invalidating historical verification.
  write(project, "README.md", "later round documentation\n");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "later round change"], { cwd: project });
  run(project, ["validate"]);
  run(project, ["advance", "--to", "final_audit"]);

  assert.match(fs.readFileSync(path.join(project, ".review-evidence/round-2/final-audit/attempt-1/adjacent-batch-attempt-1.md"), "utf8"), /"status": "fail"/);

  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  // A copied verification run from the earlier HEAD is not a fresh audit.
  const verificationLog = path.join(project, evidence, "verification-full.log");
  const runId = "c".repeat(32);
  fs.writeFileSync(verificationLog, `COMMAND=node --test\nREVIEWCTL_BEGIN=${runId}\nEXIT_CODE=0\nREVIEWCTL_END=${runId}\n`);
  testPolicyFixtures.writeAuditEvidence(project, audit);
  fs.copyFileSync(verificationLog, path.join(project, audit, "output-full-suite.log"));
  const reused = run(project, ["record-audit", "--attempt", "1", "--status", "complete",
    "--new-issues", "0", "--auditor", "test-auditor"], { expectFail: true });
  assert.match(String(reused.stderr), /独立运行/);
  testPolicyFixtures.writeAuditEvidence(project, audit);
  run(project, [
    "record-audit",
    "--attempt",
    "1",
    "--status",
    "complete",
    "--new-issues",
    "0",
    "--auditor",
    "test-auditor",
  ]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"]);

  const state = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(state.overall_status, "converged");
  assert.equal(state.current_phase, "report");
  assert.ok(
    fs.existsSync(path.join(project, ".review-evidence/final-report.md"))
  );
  const reportPath = path.join(project, ".review-evidence/final-report.md");
  fs.appendFileSync(reportPath, "\nUSER NARRATIVE\n");
  run(project, ["finalize", "--status", "converged"]);
  assert.match(fs.readFileSync(reportPath, "utf8"), /USER NARRATIVE/);
  run(project, ["validate"]);
  // OPS-002: completed cleanup must remain auditable from durable evidence.
  fs.rmSync(path.join(project, "tests/review"), { recursive: true });
  run(project, ["validate"]);
  run(project, ["normalize"]);
  run(project, ["finalize", "--status", "converged"]);
  const formalTest = path.join(project, "tests/renamed.test.js");
  const formalContent = fs.readFileSync(formalTest);
  fs.unlinkSync(formalTest);
  run(project, ["validate"], { expectFail: true });
  fs.writeFileSync(formalTest, formalContent);
  fs.unlinkSync(path.join(project, evidence, "reproduce.test.js"));
  run(project, ["validate"], { expectFail: true });
});

test("final audit rejected issue at max_rounds can still converge", () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 2);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "final_audit"]);

  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit, "pass", 1);
  run(project, [
    "record-audit",
    "--attempt",
    "1",
    "--status",
    "complete",
    "--new-issues",
    "1",
    "--auditor",
    "test-auditor",
  ]);
  run(project, [
    "record-audit",
    "--attempt",
    "1",
    "--status",
    "complete",
    "--new-issues",
    "1",
    "--auditor",
    "test-auditor",
  ], { expectFail: true });
  run(project, ["advance", "--to", "report"], { expectFail: true });
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-2/R2-F001-FUNC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: rejected\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: not-reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  run(project, [
    "record-finding",
    "--id",
    "R2-F001-FUNC",
    "--role",
    "FUNC",
    "--original-id",
    "FA-001",
    "--severity",
    "P2",
    "--decision",
    "rejected",
    "--reproduced",
    "false",
    "--reproduction-status",
    "not-reproduced",
    "--evidence-dir",
    evidence,
    "--change-origin",
    "pre-existing",
    "--source",
    "final-audit",
    "--audit-attempt",
    "1",
  ]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"]);
  const state = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(state.overall_status, "converged");
});

test("blocked finding can advance to the next finding", () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "SEC-001", "P1");
  addCandidate(project, 1, "FUNC-001");
  run(project, ["advance", "--to", "adjudication"]);

  function addFinding({ id, role, original, severity, slug, challenge }) {
    const evidence = `.review-evidence/round-1/${id}`;
    write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
    write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
    write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
    write(project, `${evidence}/reproduce.test.js`, "// repro\n");
    write(project, `tests/review/reproductions/${slug}.test.js`, "// formal repro\n");
    const args = [
      "record-finding", "--id", id, "--role", role, "--original-id", original,
      "--severity", severity, "--decision", "accepted", "--reproduced", "true",
      "--reproduction-status", "reproduced", "--evidence-dir", evidence,
      "--change-origin", "pre-existing",
    ];
    if (challenge) args.push("--challenge-required", "true", "--challenge-result", "supports");
    run(project, args);
  }

  addFinding({ id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1", slug: "r1_f001_auth", challenge: true });
  addFinding({ id: "R1-F002-FUNC", role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f002_func", challenge: false });
  run(project, ["advance", "--to", "repair", "--finding", "R1-F001-SEC"]);
  write(project, ".review-evidence/round-1/R1-F001-SEC/implementation-result.md", "# Implementation Result\n\n## RED Phase\nconfirmed\n\n## GREEN Phase\npass\n\n## Manual Merge Guidance\nconflict\n");
  run(project, [
    "record-implementation", "--id", "R1-F001-SEC", "--status", "prepared",
    "--reason", "user changes conflict",
  ]);
  run(project, [
    "record-verification", "--id", "R1-F001-SEC", "--status", "blocked_by_user_changes",
  ]);
  run(project, ["next-finding", "--finding", "R1-F001-SEC"], { expectFail: true });
  run(project, ["next-finding", "--finding", "R1-F002-FUNC"]);
  const state = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(state.active_finding, "R1-F002-FUNC");
  run(project, ["validate"]);

  write(project, ".review-evidence/round-1/R1-F002-FUNC/implementation-result.md", "# Implementation Result\n\ncannot fix\n");
  run(project, [
    "record-implementation", "--id", "R1-F002-FUNC", "--status", "cannot_fix",
    "--reason", "requires architecture change",
  ]);
  run(project, ["validate"]);
  run(project, ["advance", "--to", "adjudication"]);
  write(project, ".review-evidence/round-1/R1-F002-FUNC/adjudication.md", "# Adjudication\n\n## Decision\n**Status**: deferred\n");
  run(project, [
    "record-finding", "--id", "R1-F002-FUNC", "--role", "FUNC", "--original-id", "FUNC-001",
    "--severity", "P2", "--decision", "deferred", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", ".review-evidence/round-1/R1-F002-FUNC",
    "--change-origin", "pre-existing", "--deferred-reason", "needs architecture",
    "--disposition-plan", "next release",
  ]);
  run(project, ["validate"]);
  run(project, ["advance", "--to", "round_decision"]);
  const stateAfter = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(stateAfter.current_phase, "round_decision");
  const findingAfter = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8")
  ).findings.find((finding) => finding.id === "R1-F002-FUNC");
  assert.equal(findingAfter.implementation_status, "none");
  assert.equal(findingAfter.verification, "pending");
  assert.equal(findingAfter.unresolved, false);
});

for (const file of ["src/manual.js", "README.md", "tests/README.md"]) test(`manual finding can repair and verify ${file} without an automated test`, () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "FUNC-001");
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-1/R1-F001-FUNC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${evidence}/manual-steps.md`, "# Manual Steps\n\n1. click the button\n");
  run(project, [
    "record-finding", "--id", "R1-F001-FUNC", "--role", "FUNC", "--original-id", "FUNC-001",
    "--severity", "P2", "--decision", "accepted", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", evidence,
    "--change-origin", "pre-existing",
  ]);
  run(project, ["advance", "--to", "repair"]);

  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## Manual\n\nfixed the flow\n");
  write(project, file, file.endsWith(".md") ? "Document the correct button.\n" : "module.exports = 1;\n");
  execFileSync("git", ["add", file], { cwd: project });
  testPolicyFixtures.writeGreenEvidence(project, evidence, testPolicyFixtures.git(project, ["write-tree"]));
  const guard = ["guard-commit", "--finding", "R1-F001-FUNC"];
  if (file.endsWith(".md")) run(project, guard, { expectFail: true });
  run(project, [...guard, "--manual"]);
  execFileSync("git", ["commit", "-qm", "fix(review): R1-F001-FUNC manual"], { cwd: project });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  run(project, [
    "record-implementation", "--id", "R1-F001-FUNC", "--status", "fixed",
    "--commit", commit, "--manual",
  ]);
  run(project, ["advance", "--to", "verification"]);

  write(project, `${evidence}/verification-result.md`, "# Verification Result\n\n## 人工复测\n\nindependently re-tested\n\n**Final Verdict**: pass\n");
  run(project, [
    "record-verification", "--id", "R1-F001-FUNC", "--status", "pass",
    "--adjacent-reason", "manual UI flow has no stable automated adjacent path",
  ]);
  run(project, ["validate"]);
  run(project, ["advance", "--to", "round_decision"]);
});

test("clean-rounds shortens a quiet tail but requires two rounds and valid configuration", () => {
  const project = makeProject();
  const args = ["init", "--max-rounds", "5", "--user-confirmed", "--clean-rounds"];
  for (const invalid of ["0", "6", "bad"]) run(project, [...args, invalid], { expectFail: true });
  run(project, [...args, "1"]);
  testPolicyFixtures.writeBaseline(project);
  setupDeferredFinding(project);
  run(project, ["advance", "--to", "final_audit"], { expectFail: true });
  startAdjudication(project, 2);
  run(project, ["record-deferred-review", "--id", "R1-F001-PERF", "--action", "continue", "--reason", "still pending"]);
  assert.match(run(project, ["advance", "--to", "round_decision"]), /advance --to final_audit/);
  run(project, ["advance", "--to", "final_audit"]);
  const result = run(project, ["record-audit", "--attempt", "1", "--status", "failed", "--new-issues", "0", "--auditor", "blind"]);
  assert.match(result, /advance --to report/);
  run(project, ["advance", "--to", "report"]);
  write(project, ".review-evidence/screening-log.md", "- Awareness: r2 documentation tip\n");
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
  assert.match(fs.readFileSync(path.join(project, ".review-evidence/final-report.md"), "utf8"), /## Awareness\s+- Awareness: r2 documentation tip/);
  const { config } = JSON.parse(run(project, ["status", "--json"]));
  writeJson(project, ".review-evidence/review-config.json", { ...config, clean_rounds: 2, max_rounds: 4 });
  const failed = run(project, ["validate", "--json"], { expectFail: true });
  const diagnostics = JSON.parse(failed.stdout);
  assert.match(diagnostics.errors.join("\n"), /clean_rounds/);
  assert.match(diagnostics.errors.join("\n"), /max_rounds/);
  assert.ok(diagnostics.coverage && Array.isArray(diagnostics.warnings));
  write(project, ".review-evidence/state.json", "{");
  const broken = run(project, ["validate", "--json"], { expectFail: true });
  assert.match(JSON.parse(broken.stdout).errors.join(" "), /state.json/);
});

test("a completed verification selects the requested next repair without skipping an open verification", () => {
  const project = makeProject();
  init(project);
  const first = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id: first, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_first" });
  for (const n of [2, 3]) {
    const id = `R1-F00${n}-FUNC`;
    const original = `FUNC-00${n}`;
    addCandidate(project, 1, original);
    const dir = `.review-evidence/round-1/${id}`;
    for (const file of ["adjudication.md", "counterexample.md", "replay-review.md", "reproduce.test.js"]) {
      write(project, `${dir}/${file}`, fs.readFileSync(path.join(project, evidence, file), "utf8"));
    }
    write(project, `tests/review/reproductions/r1_f00${n}_extra.test.js`, "// reproduction\n");
    run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", original, "--severity", "P2",
      "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  }
  run(project, ["advance", "--to", "repair", "--finding", first]);
  write(project, `${evidence}/implementation-result.md`, "# Manual implementation\nRED GREEN\n");
  run(project, ["record-implementation", "--id", first, "--status", "already_fixed", "--manual"]);
  run(project, ["advance", "--to", "verification"]);
  const select = ["advance", "--to", "repair", "--finding", "R1-F003-FUNC"];
  run(project, select, { expectFail: true });
  run(project, ["advance", "--to", "adjudication"], { expectFail: true });
  write(project, `${evidence}/verification-result.md`, "# Manual review\n**Final Verdict**: pass\n");
  run(project, ["record-verification", "--id", first, "--status", "pass", "--adjacent-reason", "manual fixture"]);
  run(project, select);
  assert.equal(JSON.parse(run(project, ["status", "--json"])).state.active_finding, "R1-F003-FUNC");
  const third = evidence.replace(first, "R1-F003-FUNC");
  write(project, third + "/implementation-result.md", "# Manual implementation\nRED GREEN\n");
  run(project, ["record-implementation", "--id", "R1-F003-FUNC", "--status", "already_fixed", "--manual"]);
  run(project, ["advance", "--to", "verification"]);
  const report = "/verification-result.md";
  const copy = fs.readFileSync(path.join(project, evidence + report), "utf8");
  write(project, third + report, copy);
  const verify = ["record-verification", "--id", "R1-F003-FUNC", "--status", "pass", "--adjacent-reason", "manual fixture"];
  assert.match(String(run(project, verify, { expectFail: true }).stderr), /独立.*日志/);
  write(project, third + report, "# Manual review\n**Final Verdict**: pass\n");
  run(project, verify);
  run(project, ["validate"]);
  write(project, third + report, copy);
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /独立.*日志/);
});

test("max_rounds cannot be changed after init", () => {
  const project = makeProject();
  init(project, 2);
  const configPath = path.join(project, ".review-evidence/review-config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.max_rounds = 3;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  run(project, ["validate"], { expectFail: true });
});

test("progressive mode requires a current-HEAD full regression gate before leaving round decision", () => {
  const project = makeProject();
  init(project, 2);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  let baselineText = fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive");
  fs.writeFileSync(baseline, baselineText);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  const missing = run(project, ["advance", "--to", "review"], { expectFail: true });
  assert.match(String(missing.stderr), /regression gate/);

  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, commit);
  const log = ".review-evidence/round-1/full-suite.log";
  write(project, log, "COMMAND=node --test\nEXIT_CODE=0\n");
  write(project, ".review-evidence/round-1/full-suite.json", JSON.stringify({ full_suite: {
    status: "pass", command: "node --test", exit_status: 0,
    tree_hash_before: tree, tree_hash_after: tree, tested_commit: commit,
    run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
    test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
    expected_test_count_delta: 0, expected_skipped_count_delta: 0, log,
  } }));
  const readmePath = path.join(project, "README.md");
  const originalReadme = fs.readFileSync(readmePath, "utf8");
  write(project, "README.md", originalReadme + "dirty during gate registration\n");
  const dirtyGate = run(project, ["record-round-regression", "--status", "pass", "--evidence", ".review-evidence/round-1/full-suite.json"], { expectFail: true });
  assert.match(String(dirtyGate.stderr), /工作树有未提交改动/);
  fs.writeFileSync(readmePath, originalReadme);
  run(project, ["record-round-regression", "--status", "pass", "--evidence", ".review-evidence/round-1/full-suite.json"]);
  write(project, "README.md", originalReadme + "dirty after gate registration\n");
  const dirtyAdvance = run(project, ["advance", "--to", "review"], { expectFail: true });
  assert.match(String(dirtyAdvance.stderr), /工作树出现未提交改动/);
  fs.writeFileSync(readmePath, originalReadme);
  run(project, ["advance", "--to", "review"]);
  const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8"));
  assert.equal(state.current_phase, "review");
  assert.equal(state.rounds[0].regression_gate.status, "pass");
  addRoundHandoffs(project, 2);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  assert.match(run(project, ["status"]), /record-round-regression --reuse/);
  run(project, ["record-round-regression", "--reuse"]);
  run(project, ["advance", "--to", "final_audit"]);
});

test("progressive round reuse accepts a verified finding's independent full run", () => {
  const project = makeProject();
  write(project, "tests/fix.test.js", "// R1-F001-FUNC committed regression\n");
  testPolicyFixtures.git(project, ["add", "tests/fix.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "add existing formal regression"]);
  init(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_func" });
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "# Already fixed\n## RED\nregression already passes\n## GREEN\nverified in HEAD\n");
  run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--commit", testPolicyFixtures.git(project, ["rev-parse", "HEAD"]), "--test", "tests/fix.test.js"]);
  run(project, ["advance", "--to", "verification"]);
  write(project, evidence + "/verification-result.md", "# Verification\n**Final Verdict**: pass\n");
  run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-reason", "isolated fixture"]);
  run(project, ["advance", "--to", "round_decision"]);
  const finding = JSON.parse(run(project, ["status", "--json"])).findings[0];
  const reportFile = path.join(project, evidence, "verification-result.md");
  const report = testPolicy.parseJsonSection(fs.readFileSync(reportFile, "utf8"), "Reviewctl Verification Evidence", "evidence").value;
  const copy = ".review-evidence/round-1/copied-full.json";
  write(project, copy, JSON.stringify({ full_suite: report.full_test_suite }));
  assert.match(String(run(project, ["record-round-regression", "--status", "pass", "--evidence",
    copy], { expectFail: true }).stderr), /独立日志/);
  const originalGreen = fs.readFileSync(path.join(project, evidence, "implementation-result.md"), "utf8");
  testPolicyFixtures.writeGreenEvidence(project, evidence, testPolicy.gitTree(project, "HEAD"));
  const greenFile = path.join(project, evidence, "implementation-result.md");
  const greenText = fs.readFileSync(greenFile, "utf8");
  const green = testPolicy.parseJsonSection(greenText, "Reviewctl GREEN Evidence", "green").value;
  const baselineLog = testPolicy.parseBaselinePolicy(project).policy.baselineLog;
  fs.writeFileSync(greenFile, greenText.replace(green.full_suite.log, baselineLog));
  assert.match(testPolicy.parseImplementationEvidence(project, greenFile, testPolicy.gitTree(project, "HEAD"),
    { finding }).errors.join("\n"), /不能复用 baseline/);
  fs.writeFileSync(greenFile, originalGreen);
  run(project, ["record-round-regression", "--reuse"]);
  const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8"));
  const gate = state.rounds[0].regression_gate;
  assert.equal(gate.reused_from, id);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 2);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FUNC-001", "--severity", "P2",
    "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  write(project, evidence + "/verification-result.md", "# New verification in progress\n");
  run(project, ["validate"]);
  assert.equal(testPolicy.sha256File(path.join(project, gate.evidence_file)), gate.evidence_sha256);
});

test("progressive round reuse binds the original baseline run and refuses changed inputs", () => {
  const project = makeProject();
  write(project, "smoke.test.js", 'require("node:test")("smoke", () => {});\n');
  const git = (...args) => testPolicyFixtures.git(project, args);
  write(project, ".review-evidence/notes.md", "review notes\n");
  git("add", "-f", "smoke.test.js", ".review-evidence/notes.md");
  testPolicyFixtures.git(project, ["commit", "-qm", "add smoke test"]);
  git("update-index", "--assume-unchanged", ".review-evidence/notes.md");
  init(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  const policy = fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive");
  fs.writeFileSync(baseline, policy);
  const head = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, head);
  const result = execFileSync(process.execPath, ["--test"], { cwd: project, encoding: "utf8" });
  const log = ".review-evidence/baseline-full.log";
  const originalLog = "COMMAND=node --test\n" + result + "\nEXIT_CODE=0\n";
  write(project, log, originalLog);
  const suite = { status: "pass", command: "node --test", exit_status: 0, tested_commit: head,
    tree_hash_before: tree, tree_hash_after: tree, run_location: "main-workspace",
    workspace_clean_before: true, workspace_clean_after: true, test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
    expected_test_count_delta: 0, expected_skipped_count_delta: 0, log };
  writeJson(project, ".review-evidence/baseline-full.json", { full_suite: suite });
  const reuse = ["record-round-regression", "--reuse"];
  for (const round of [1, 2]) {
    run(project, ["advance", "--to", "review"]);
    addRoundHandoffs(project, round);
    run(project, ["advance", "--to", "adjudication"]);
    run(project, ["advance", "--to", "round_decision"]);
    run(project, ["validate"]);
    if (round === 1) {
      writeJson(project, ".review-evidence/baseline-full.json", { full_suite: suite, changed: true });
      assert.match(String(run(project, reuse, { expectFail: true }).stderr), /文件哈希/);
      writeJson(project, ".review-evidence/baseline-full.json", { full_suite: suite });
      write(project, log, originalLog + "extra output\n");
      assert.match(String(run(project, reuse, { expectFail: true }).stderr), /log hash/);
      write(project, log, originalLog);
      fs.appendFileSync(baseline, "\nchanged configuration\n");
      assert.match(String(run(project, reuse, { expectFail: true }).stderr), /baseline 已变更/);
      fs.writeFileSync(baseline, policy);
      write(project, "new-input.json", "{}\n");
      assert.match(String(run(project, reuse, { expectFail: true }).stderr), /未提交改动/);
      fs.unlinkSync(path.join(project, "new-input.json"));
      for (const flag of ["assume-unchanged", "skip-worktree"]) {
        git("update-index", "--" + flag, "smoke.test.js");
        const local = 'throw new Error("local change");\n';
        write(project, "smoke.test.js", local);
        assert.equal(git("--no-optional-locks", "status", "--porcelain", "--", "smoke.test.js"), "");
        const index = fs.readFileSync(path.join(project, ".git/index"));
        const error = run(project, reuse, { expectFail: true });
        assert.match(String(error.stderr), /assume-unchanged.*skip-worktree.*smoke\.test\.js/);
        assert.deepEqual(fs.readFileSync(path.join(project, ".git/index")), index);
        assert.equal(fs.readFileSync(path.join(project, "smoke.test.js"), "utf8"), local);
        git("update-index", "--no-" + flag, "smoke.test.js");
        git("restore", "--", "smoke.test.js");
      }
    }
    run(project, reuse);
    const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8"));
    assert.equal(state.rounds[round - 1].regression_gate.reused_from, "baseline");
  }
  run(project, ["validate"]);
  testPolicyFixtures.git(project, ["commit", "--allow-empty", "-qm", "same tree, different HEAD"]);
  assert.match(String(run(project, reuse, { expectFail: true }).stderr), /不同 HEAD/);
  run(project, ["record-round-regression", "--status", "inconclusive", "--reason", "environment changed"]);
  assert.match(String(run(project, reuse, { expectFail: true }).stderr), /没有可复用/);
});

for (const issues of [0, 1]) test(`two unchanged progressive rounds reach a report with two real full-suite invocations (rejected=${issues})`, () => {
  const project = makeProject();
  const counter = ".review-evidence/full-invocations.txt";
  write(project, "contract.test.js", 'require("node:test")("contract", () => require("node:fs").appendFileSync("' + counter + '", "run\\n"));\n');
  testPolicyFixtures.git(project, ["add", "contract.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "add project contract"]);
  init(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const head = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, head);
  const runFull = (log) => {
    const output = execFileSync(process.execPath, ["--test"], { cwd: project, encoding: "utf8" });
    assert.match(output, /^(?:# pass|ℹ pass) 1$/m);
    write(project, log, "COMMAND=node --test\n" + output + "\nEXIT_CODE=0\n");
    return { full_suite: { command: "node --test", status: "pass", exit_status: 0, tested_commit: head,
      tree_hash_before: tree, tree_hash_after: tree, run_location: "main-workspace", workspace_clean_before: true,
      workspace_clean_after: true, test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
      expected_test_count_delta: 0, expected_skipped_count_delta: 0, log } };
  };
  writeJson(project, ".review-evidence/baseline-full.json", runFull(".review-evidence/baseline-full.log"));
  for (const round of [1, 2]) {
    startAdjudication(project, round);
    run(project, ["advance", "--to", "round_decision"]);
    run(project, ["record-round-regression", "--reuse"]);
  }
  run(project, ["advance", "--to", "final_audit"]);
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, dir + "/blind-scan.md", "review_status: complete\nChecked the project contract.\n");
  const evidence = runFull(dir + "/output-full-suite.log");
  write(project, dir + "/targeted-review.md", "review_status: complete\n### Overall Status\n**Status**: pass\n\n## Reviewctl Audit Evidence\n~~~json\n" + JSON.stringify(evidence) + "\n~~~\n");
  if (issues) write(project, dir + "/inbox/FA-001/counterexample.md", "Possible issue.\n");
  const recordAudit = ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", String(issues), "--auditor", "audit-1"];
  if (!issues) {
    const full = path.join(project, evidence.full_suite.log);
    const original = fs.readFileSync(full);
    fs.unlinkSync(full);
    fs.linkSync(path.join(project, ".review-evidence/baseline-full.log"), full);
    assert.match(String(run(project, recordAudit, { expectFail: true }).stderr), /独立运行的日志/);
    fs.unlinkSync(full);
    fs.writeFileSync(full, original);
  }
  const auditReadmePath = path.join(project, "README.md");
  const auditReadme = fs.readFileSync(auditReadmePath, "utf8");
  write(project, "README.md", auditReadme + "dirty during audit registration\n");
  const dirtyRecordAudit = run(project, recordAudit, { expectFail: true });
  assert.match(String(dirtyRecordAudit.stderr), /工作树有未提交改动/);
  fs.writeFileSync(auditReadmePath, auditReadme);
  run(project, recordAudit);
  if (issues) {
    run(project, ["advance", "--to", "adjudication"]);
    const finding = ".review-evidence/round-2/R2-F001-FUNC";
    const replay = finding + "/manual-steps.md";
    write(project, finding + "/counterexample.md", "Report a possible issue.\n");
    write(project, finding + "/adjudication.md", "**Status**: rejected\n");
    write(project, replay, "Check contract: no discrepancy.\n");
    const proof = { tested_commit: head, tested_tree_hash: tree, test_path: replay,
      test_sha256: testPolicy.sha256File(path.join(project, replay)), command: "manual", exit_status: null };
    write(project, finding + "/replay-review.md", "**Status**: not-reproduced\n## Reviewctl Replay Evidence\n~~~json\n" + JSON.stringify(proof) + "\n~~~\n");
    execFileSync(process.execPath, [CLI, "record-finding", "--id", "R2-F001-FUNC", "--role", "FUNC", "--original-id", "FA-001",
      "--severity", "P2", "--decision", "rejected", "--reproduced", "false", "--reproduction-status", "not-reproduced",
      "--change-origin", "pre-existing", "--source", "final-audit", "--audit-attempt", "1"], { cwd: project });
    run(project, ["advance", "--to", "round_decision"]);
  }
  write(project, "README.md", auditReadme + "dirty after audit registration\n");
  run(project, ["advance", "--to", "report"]);
  const dirtyFinalize = run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"], { expectFail: true });
  assert.match(String(dirtyFinalize.stderr), /工作树或 index 有未提交改动/);
  if (issues) {
    run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
    assert.equal(JSON.parse(run(project, ["status", "--json"])).state.overall_status, "incomplete");
    return;
  }
  fs.writeFileSync(auditReadmePath, auditReadme);
  run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"]);
  assert.equal(fs.readFileSync(path.join(project, counter), "utf8"), "run\nrun\n");
  write(project, "src.js", "module.exports = 2;\n");
  testPolicyFixtures.git(project, ["add", "src.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "change audited code"]);
  assert.match(String(run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"], { expectFail: true }).stderr), /终审后项目|最终审计后项目/);
});

test("progressive GREEN accepts fast evidence only for normal-risk P2/P3 findings", () => {
  const project = makeProject();
  testPolicyFixtures.writeBaseline(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: progressive"));
  const tree = testPolicy.gitTree(project, "HEAD");
  const dir = ".review-evidence/round-1/R1-F001-FUNC";
  const log = `${dir}/output-fast-suite.log`;
  write(project, log, "COMMAND=node --test --test-name-pattern=fast\nEXIT_CODE=0\n");
  write(project, `${dir}/implementation-result.md`, `# Implementation Result\n\n## RED Phase\nconfirmed\n\n## GREEN Phase\npass\n\n## Reviewctl GREEN Evidence\n\n\`\`\`json\n${JSON.stringify({
    risk_assessment: "normal",
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
    fast_suite: {
      status: "pass", command: "node --test --test-name-pattern=fast", exit_status: 0,
      fast_profile: "none",
      tree_hash_before: tree, tree_hash_after: tree, run_location: "main-workspace",
      workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log,
    },
  }, null, 2)}\n\`\`\`\n`);
  const filename = path.join(project, dir, "implementation-result.md");
  const normal = testPolicy.parseImplementationEvidence(project, filename, tree, { finding: { severity: "P2" } });
  assert.deepEqual(normal.errors, []);
  const critical = testPolicy.parseImplementationEvidence(project, filename, tree, { finding: { severity: "P1" } });
  assert.match(critical.errors.join("; "), /P0\/P1/);
});

test("batched mode requires one current-HEAD full gate at round decision", () => {
  const project = makeProject();
  init(project, 2);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: batched")
    .replace("Focused test command: node --test", "Focused test command: node --test {test_paths}"));
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  const missing = run(project, ["advance", "--to", "review"], { expectFail: true });
  assert.match(String(missing.stderr), /当前 HEAD 的轮末 full regression gate/);
  const fullSuite = testPolicyFixtures.fullSuite(project, ".review-evidence/round-1", testPolicy.gitTree(project, "HEAD"));
  fullSuite.tested_commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  writeJson(project, ".review-evidence/round-1/full-suite.json", { full_suite: fullSuite });
  run(project, ["record-round-regression", "--status", "pass", "--evidence", ".review-evidence/round-1/full-suite.json"]);
  run(project, ["advance", "--to", "review"]);
});

function recordBatchedPendingFixture(project, { id, evidenceDir, formalTest, sourcePath, adjacentTests }) {
  const focusedCommand = `node --test ${JSON.stringify(formalTest)}`;
  const greenLog = `${evidenceDir}/green-focused.log`;
  write(project, greenLog, loggedTestOutput(focusedCommand));
  const implementation = `${evidenceDir}/implementation-result.md`;
  testPolicyFixtures.appendReport(project, implementation, "Reviewctl GREEN Evidence", {
    risk_assessment: "normal",
    focused_suite: {
      status: "pass", command: focusedCommand, exit_status: 0, test_paths: [formalTest],
      tested_commit: null, tree_hash_before: null, tree_hash_after: null,
      run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: greenLog,
    },
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  write(project, sourcePath, "module.exports = value => value.trim();\n");
  write(project, formalTest, `require("node:test")("${id} regression", () => require("node:assert/strict").equal(require("../src/${path.basename(sourcePath)}")(" x "), "x"));\n`);
  testPolicyFixtures.git(project, ["add", sourcePath, formalTest]);
  testPolicyFixtures.git(project, ["commit", "-qm", `fix: ${id}`]);
  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, commit);
  const implementationReport = path.join(project, implementation);
  const implementationJson = testPolicy.parseJsonSection(fs.readFileSync(implementationReport, "utf8"), "Reviewctl GREEN Evidence", "fixture").value;
  implementationJson.focused_suite.tested_commit = commit;
  implementationJson.focused_suite.tree_hash_before = tree;
  implementationJson.focused_suite.tree_hash_after = tree;
  testPolicyFixtures.appendReport(project, implementation, "Reviewctl GREEN Evidence", implementationJson);
  const implementationText = fs.readFileSync(implementationReport, "utf8");
  fs.writeFileSync(implementationReport, `# Implementation Result\n\n## RED Phase\nThe focused regression failed before the repair.\n\n## GREEN Phase\nThe focused regression passed after the repair.\n\n${implementationText}`);
  run(project, ["record-implementation", "--id", id, "--status", "fixed", "--commit", commit, "--test", formalTest]);
  run(project, ["advance", "--to", "verification"]);

  const reproduction = `${evidenceDir}/reproduce.test.js`;
  const replayCommand = "node --test reproduction";
  const replayHash = testPolicy.sha256File(path.join(project, reproduction));
  const replayLog = `${evidenceDir}/verification-replay.log`;
  write(project, replayLog, loggedTestOutput(replayCommand));
  testPolicyFixtures.appendReport(project, `${evidenceDir}/replay-review.md`, "Reviewctl Replay Evidence", {
    status: "pass", tested_commit: commit, tested_tree_hash: tree, tree_hash_before: tree,
    tree_hash_after: tree, test_path: reproduction, test_sha256: replayHash,
    command: replayCommand, exit_status: 0,
  });
  for (const file of adjacentTests) write(project, file, 'require("node:test")("adjacent", () => {});\n');
  testPolicyFixtures.appendReport(project, `${evidenceDir}/verification-result.md`, "Reviewctl Verification Evidence", {
    schema_version: 1, verdict: "batch_pending", risk_assessment: "normal",
    implementation_full_suite_status: "not_run", implementation_focused_suite_status: "pass",
    batch_pending: { round: 1, implementation_commit: commit, adjacent_tests: adjacentTests },
    counterexample_replay: {
      status: "pass", command: replayCommand, exit_status: 0, tested_commit: commit,
      tree_hash_before: tree, tree_hash_after: tree, test_path: reproduction, test_sha256: replayHash,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: replayLog,
    },
  });
  fs.appendFileSync(path.join(project, `${evidenceDir}/verification-result.md`), "\n**Final Verdict**: batch_pending\n");
  run(project, ["record-verification", "--id", id, "--status", "batch_pending",
    ...adjacentTests.flatMap(file => ["--adjacent-test", file])]);
  return { commit, tree, implementation };
}

test("batched findings preserve replay evidence across sequential repairs and promote together", () => {
  const project = makeProject();
  init(project, 2);
  const id = "R1-F001-FUNC";
  const evidenceDir = setupAcceptedFinding(project, {
    id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_func",
  });
  const secondId = "R1-F002-FUNC";
  const secondEvidenceDir = `.review-evidence/round-1/${secondId}`;
  addCandidate(project, 1, "FUNC-002");
  write(project, `${secondEvidenceDir}/counterexample.md`, "# Second Counterexample\n");
  write(project, `${secondEvidenceDir}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
  write(project, `${secondEvidenceDir}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${secondEvidenceDir}/reproduce.test.js`, "// second repro\n");
  write(project, "tests/review/reproductions/r1_f002_second.test.js", "// formal second repro\n");
  run(project, ["record-finding", "--id", secondId, "--role", "FUNC", "--original-id", "FUNC-002",
    "--severity", "P2", "--decision", "accepted", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", secondEvidenceDir,
    "--change-origin", "pre-existing"]);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: batched")
    .replace("Focused test command: node --test", "Focused test command: node --test {test_paths}"));

  run(project, ["advance", "--to", "repair"]);
  const formalTest = "tests/fix.test.js";
  write(project, "src/fix.js", "module.exports = value => value.trim();\n");
  const focusedCommand = `node --test ${JSON.stringify(formalTest)}`;
  const greenLog = `${evidenceDir}/green-focused.log`;
  write(project, greenLog, loggedTestOutput(focusedCommand));
  const implementation = `${evidenceDir}/implementation-result.md`;
  testPolicyFixtures.appendReport(project, implementation, "Reviewctl GREEN Evidence", {
    risk_assessment: "normal",
    focused_suite: {
      status: "pass", command: focusedCommand, exit_status: 0, test_paths: [formalTest],
      tested_commit: null, tree_hash_before: null, tree_hash_after: null,
      run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: greenLog,
    },
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  write(project, formalTest, 'require("node:test")("trim regression", () => require("node:assert/strict").equal(require("../src/fix")(" x "), "x"));\n');
  testPolicyFixtures.git(project, ["add", "src/fix.js", formalTest]);
  testPolicyFixtures.git(project, ["commit", "-qm", "fix: trim input"]);
  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, commit);
  const implementationReport = path.join(project, implementation);
  let implementationText = fs.readFileSync(implementationReport, "utf8");
  const implementationJson = testPolicy.parseJsonSection(implementationText, "Reviewctl GREEN Evidence", "fixture").value;
  implementationJson.focused_suite.tested_commit = commit;
  implementationJson.focused_suite.tree_hash_before = tree;
  implementationJson.focused_suite.tree_hash_after = tree;
  testPolicyFixtures.appendReport(project, implementation, "Reviewctl GREEN Evidence", implementationJson);
  implementationText = fs.readFileSync(implementationReport, "utf8");
  fs.writeFileSync(implementationReport, `# Implementation Result\n\n## RED Phase\nThe focused regression failed before the repair.\n\n## GREEN Phase\nThe focused regression passed after the repair.\n\n${implementationText}`);
  write(project, greenLog, `COMMAND=${focusedCommand}\nEXIT_CODE=0\n`);
  const unmarkedGreen = run(project, ["record-implementation", "--id", id, "--status", "fixed",
    "--commit", commit, "--test", formalTest], { expectFail: true });
  assert.match(String(unmarkedGreen.stderr), /run-logged 回执/);
  write(project, greenLog, loggedTestOutput(focusedCommand));
  execFileSync(process.execPath, [CLI, "record-implementation", "--id", id, "--status", "fixed",
    "--commit", commit, "--test", formalTest, "--project", project], { cwd: project, stdio: "pipe" });

  run(project, ["advance", "--to", "verification"]);
  const reproduction = `${evidenceDir}/reproduce.test.js`;
  const replayCommand = "node --test reproduction";
  const replayHash = testPolicy.sha256File(path.join(project, reproduction));
  const replayLog = `${evidenceDir}/verification-replay.log`;
  write(project, replayLog, loggedTestOutput(replayCommand));
  testPolicyFixtures.appendReport(project, `${evidenceDir}/replay-review.md`, "Reviewctl Replay Evidence", {
    status: "pass", tested_commit: commit, tested_tree_hash: tree, tree_hash_before: tree,
    tree_hash_after: tree, test_path: reproduction, test_sha256: replayHash,
    command: replayCommand, exit_status: 0,
  });
  const adjacentTests = [
    "tests/review/verifications/r1_f001_func_adjacent_normal.test.js",
    "tests/review/verifications/r1_f001_func_adjacent_edge.test.js",
  ];
  for (const file of adjacentTests) write(project, file, 'require("node:test")("adjacent", () => {});\n');
  testPolicyFixtures.appendReport(project, `${evidenceDir}/verification-result.md`, "Reviewctl Verification Evidence", {
    schema_version: 1, verdict: "batch_pending", risk_assessment: "normal",
    implementation_full_suite_status: "not_run", implementation_focused_suite_status: "pass",
    batch_pending: { round: 1, implementation_commit: commit, adjacent_tests: adjacentTests },
    counterexample_replay: {
      status: "pass", command: replayCommand, exit_status: 0, tested_commit: commit,
      tree_hash_before: tree, tree_hash_after: tree, test_path: reproduction, test_sha256: replayHash,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: replayLog,
    },
  });
  fs.appendFileSync(path.join(project, `${evidenceDir}/verification-result.md`), "\n**Final Verdict**: batch_pending\n");
  write(project, replayLog, `COMMAND=${replayCommand}\nEXIT_CODE=0\n`);
  const unmarkedReplay = run(project, ["record-verification", "--id", id, "--status", "batch_pending",
    ...adjacentTests.flatMap(file => ["--adjacent-test", file])], { expectFail: true });
  assert.match(String(unmarkedReplay.stderr), /run-logged 回执/);
  write(project, replayLog, loggedTestOutput(replayCommand));
  run(project, ["record-verification", "--id", id, "--status", "batch_pending",
    ...adjacentTests.flatMap(file => ["--adjacent-test", file])]);
  write(project, replayLog, `COMMAND=${replayCommand}\nEXIT_CODE=0\n`);
  const tamperedPending = run(project, ["validate"], { expectFail: true });
  assert.match(String(tamperedPending.stderr), /run-logged 回执/);
  write(project, replayLog, loggedTestOutput(replayCommand));
  run(project, ["advance", "--to", "repair"]);
  assert.equal(JSON.parse(run(project, ["status", "--json"])).state.active_finding, secondId);
  const secondAdjacentTests = [
    "tests/review/verifications/r1_f002_func_adjacent_normal.test.js",
    "tests/review/verifications/r1_f002_func_adjacent_edge.test.js",
  ];
  recordBatchedPendingFixture(project, {
    id: secondId,
    evidenceDir: secondEvidenceDir,
    formalTest: "tests/second-fix.test.js",
    sourcePath: "src/second-fix.js",
    adjacentTests: secondAdjacentTests,
  });
  const gateCommit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const gateTree = testPolicy.gitTree(project, gateCommit);
  run(project, ["validate"]);
  run(project, ["advance", "--to", "round_decision"]);
  assert.match(String(run(project, ["advance", "--to", "review"], { expectFail: true }).stderr), /当前 HEAD 的轮末 full regression gate/);

  const fullEvidence = ".review-evidence/round-1/full-suite.json";
  const fullRun = testPolicyFixtures.fullSuite(project, ".review-evidence/round-1", gateTree);
  fullRun.tested_commit = gateCommit;
  writeJson(project, fullEvidence, { full_suite: fullRun });
  run(project, ["record-round-regression", "--status", "pass", "--evidence", fullEvidence]);
  assert.match(String(run(project, ["advance", "--to", "review"], { expectFail: true }).stderr), /相邻测试批测未通过/);
  recordAdjacentPass(project, "round");
  run(project, ["advance", "--to", "review"]);

  const { findings } = JSON.parse(run(project, ["status", "--json"]));
  const finding = findings.find(item => item.id === id);
  assert.equal(finding.verification, "pass");
  assert.ok(finding.batch_resolution);
  const secondFinding = findings.find(item => item.id === secondId);
  assert.equal(secondFinding.verification, "pass");
  assert.ok(secondFinding.batch_resolution);
  assert.equal(finding.batch_resolution.implementation_report_sha256,
    testPolicy.sha256File(path.join(project, implementation)));
  run(project, ["validate"]);

  const approvedImplementation = fs.readFileSync(path.join(project, implementation), "utf8");
  const approvedGreenLog = fs.readFileSync(path.join(project, greenLog), "utf8");
  write(project, greenLog, `COMMAND=${focusedCommand}\nEXIT_CODE=0\n`);
  const tamperedGreen = run(project, ["validate"], { expectFail: true });
  assert.match(String(tamperedGreen.stderr), /run-logged 回执/);
  fs.writeFileSync(path.join(project, greenLog), approvedGreenLog);
  write(project, implementation, `${approvedImplementation}\npost-promotion edit\n`);
  const tamperedImplementation = run(project, ["validate"], { expectFail: true });
  assert.match(String(tamperedImplementation.stderr), /implementation report hash/);
  fs.writeFileSync(path.join(project, implementation), approvedImplementation);
  run(project, ["validate"]);
});

test("batch-resolution receipt remains valid after re-entry archives its gates", () => {
  const project = makeProject();
  write(project, "tests/fix.test.js", "// formal TDD test\n");
  testPolicyFixtures.git(project, ["add", "tests/fix.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "add formal test"]);
  init(project, 2);
  const baselinePath = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baselinePath, fs.readFileSync(baselinePath, "utf8")
    .replace("Tiering mode: default", "Tiering mode: batched")
    .replace("Focused test command: node --test", "Focused test command: node --test {test_paths}"));

  const round = 1;
  const id = "R1-F001-FUNC";
  const evidenceDir = `.review-evidence/round-${round}/${id}`;
  const oldHead = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const oldTree = testPolicy.gitTree(project, oldHead);
  const adjacentTests = [
    "tests/review/verifications/r1_f001_func_adjacent_edge.test.js",
    "tests/review/verifications/r1_f001_func_adjacent_normal.test.js",
  ].sort();
  const otherAdjacentTests = [
    "tests/review/verifications/r1_f002_rel_adjacent_edge.test.js",
    "tests/review/verifications/r1_f002_rel_adjacent_normal.test.js",
  ].sort();
  const aggregateAdjacentTests = [...adjacentTests, ...otherAdjacentTests].sort();
  for (const file of aggregateAdjacentTests) write(project, file, "// adjacent test\n");

  const focusedCommand = 'node --test "tests/fix.test.js"';
  const greenLog = `${evidenceDir}/green-focused.log`;
  write(project, greenLog, loggedTestOutput(focusedCommand));
  testPolicyFixtures.appendReport(project, `${evidenceDir}/implementation-result.md`, "Reviewctl GREEN Evidence", {
    risk_assessment: "normal",
    focused_suite: {
      status: "pass", command: focusedCommand, exit_status: 0, test_paths: ["tests/fix.test.js"],
      tested_commit: oldHead, tree_hash_before: oldTree, tree_hash_after: oldTree,
      run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: greenLog,
    },
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });

  const reproduction = `${evidenceDir}/reproduce.test.js`;
  write(project, reproduction, "// replay fixture\n");
  const replayHash = testPolicy.sha256File(path.join(project, reproduction));
  const replayCommand = "node --test reproduction";
  testPolicyFixtures.appendReport(project, `${evidenceDir}/replay-review.md`, "Reviewctl Replay Evidence", {
    status: "pass", tested_commit: oldHead, tree_hash_before: oldTree, tree_hash_after: oldTree,
    test_path: reproduction, test_sha256: replayHash, command: replayCommand,
  });
  const replayLog = `${evidenceDir}/verification-replay.log`;
  write(project, replayLog, loggedTestOutput(replayCommand));
  const verificationEvidence = {
    schema_version: 1, verdict: "batch_pending", risk_assessment: "normal",
    implementation_full_suite_status: "not_run", implementation_focused_suite_status: "pass",
    batch_pending: { round, implementation_commit: oldHead, adjacent_tests: adjacentTests },
    counterexample_replay: {
      status: "pass", command: replayCommand, exit_status: 0, tested_commit: oldHead,
      tree_hash_before: oldTree, tree_hash_after: oldTree, test_path: reproduction, test_sha256: replayHash,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: replayLog,
    },
  };
  testPolicyFixtures.appendReport(project, `${evidenceDir}/verification-result.md`, "Reviewctl Verification Evidence", verificationEvidence);

  const fullEvidence = `.review-evidence/round-${round}/full-suite.json`;
  const fullRun = testPolicyFixtures.fullSuite(project, `.review-evidence/round-${round}`, oldTree);
  fullRun.tested_commit = oldHead;
  writeJson(project, fullEvidence, { full_suite: fullRun });
  const fullGate = {
    status: "pass", command: fullRun.command, tested_commit: oldHead, tree_hash: oldTree,
    evidence_file: fullEvidence, evidence_sha256: testPolicy.sha256File(path.join(project, fullEvidence)),
    run: fullRun, log_sha256: testPolicy.sha256File(path.join(project, fullRun.log)),
  };

  const adjacentLog = `.review-evidence/round-${round}/adjacent-original.log`;
  const adjacentCommand = testPolicy.expandAdjacentCommand(testPolicy.parseBaselinePolicy(project).policy, aggregateAdjacentTests);
  write(project, adjacentLog, `COMMAND=${adjacentCommand}\nEXIT_CODE=0\n`);
  const adjacentBatch = {
    status: "pass", test_paths: aggregateAdjacentTests, tested_commit: oldHead, tree_hash: oldTree,
    command: adjacentCommand, exit_status: 0, log: adjacentLog,
    log_sha256: testPolicy.sha256File(path.join(project, adjacentLog)),
    test_count: aggregateAdjacentTests.length, failed_count: 0, failures: [],
    test_hashes: Object.fromEntries(aggregateAdjacentTests.map(file => [file, testPolicy.sha256File(path.join(project, file))])),
  };
  const adjacentReportPath = path.join(project, `.review-evidence/round-${round}/adjacent-batch.md`);
  const adjacentReportText = batch => `# Adjacent Test Batch\n\n## Reviewctl Adjacent Batch Evidence\n\n\`\`\`json\n${JSON.stringify(batch, null, 2)}\n\`\`\`\n`;
  fs.writeFileSync(adjacentReportPath, adjacentReportText(adjacentBatch));

  const state = {
    current_round: round, current_phase: "round_decision",
    adjacent_registry: [
      ...adjacentTests.map(test_path => ({ round, finding_id: id, test_path })),
      ...otherAdjacentTests.map(test_path => ({ round, finding_id: "R1-F002-REL", test_path })),
    ],
    final_audit: { preflight_batches: [] },
    rounds: [{ round, regression_gate: fullGate, regression_gate_attempts: [], adjacent_batch: adjacentBatch }],
  };
  const finding = {
    id, severity: "P2", decision: "accepted", verification: "batch_pending", implementation_status: "fixed",
    commit: oldHead, test_files: ["tests/fix.test.js"], adjacent_tests: adjacentTests, adjacent_round: round,
    verified_by: "agent", reproduced_by: "review-agent", manual: false, evidence_dir: evidenceDir,
  };
  const receipt = testPolicy.batchResolutionReceipt(project, finding, state, round);
  assert.ok(receipt);
  finding.verification = "pass";
  finding.batch_resolution = receipt;

  write(project, "README.md", "new audit repair checkpoint\n");
  testPolicyFixtures.git(project, ["add", "README.md"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "audit repair checkpoint"]);
  state.rounds[0].regression_gate = null;
  state.rounds[0].regression_gate_attempts.push(fullGate);
  state.rounds[0].adjacent_batch = null;
  const archivePath = path.join(project, `.review-evidence/round-${round}/adjacent-batch-attempt-1.md`);
  fs.copyFileSync(adjacentReportPath, archivePath);
  fs.writeFileSync(adjacentReportPath, adjacentReportText({
    status: "inconclusive", reason: "new audit repair requires rerun", test_paths: adjacentTests,
    tested_commit: testPolicyFixtures.git(project, ["rev-parse", "HEAD"]),
    tree_hash: testPolicy.gitTree(project, "HEAD"),
  }));

  assert.deepEqual(testPolicy.validateBatchResolution(project, finding, state), []);

  const originalArchive = fs.readFileSync(archivePath, "utf8");
  fs.writeFileSync(archivePath, adjacentReportText({ ...adjacentBatch, test_count: 0 }));
  receipt.adjacent_report_sha256 = testPolicy.sha256File(archivePath);
  assert.ok(testPolicy.validateBatchResolution(project, finding, state).some(error => /相邻批测计数非法|覆盖全部测试文件/.test(error)));
  fs.writeFileSync(archivePath, originalArchive);
  receipt.adjacent_report_sha256 = testPolicy.sha256File(archivePath);
  assert.deepEqual(testPolicy.validateBatchResolution(project, finding, state), []);

  write(project, "README.md", "later repair commit\n");
  testPolicyFixtures.git(project, ["add", "README.md"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "later repair commit"]);
  finding.commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  assert.ok(testPolicy.validateBatchResolution(project, finding, state)
    .some(error => /tested_commit 必须包含该 finding 的修复提交/.test(error)));
});

test("adjudication entry allows only current-round staged canonical finding directories", () => {
  const project = makeProject();
  init(project, 2);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  fs.mkdirSync(path.join(project, ".review-evidence/round-1/R1-F001-FUNC"), { recursive: true });
  run(project, ["advance", "--to", "adjudication"]);
  const blocked = run(project, ["advance", "--to", "round_decision"], { expectFail: true });
  assert.match(String(blocked.stderr), /目录存在但 findings.json 没有对应条目/);
});

test("batched GREEN requires the finding's focused TDD test for ordinary repairs", () => {
  const project = makeProject();
  init(project, 2);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: batched")
    .replace("Focused test command: node --test", "Focused test command: node --test {test_paths}"));
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_batched" });
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "## RED Phase\nreproduced\n\n## GREEN Phase\nfixed\n");
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  const formalCommand = 'node --test "tests/fix.test.js"';
  const greenLog = evidence + "/green-focused.log";
  write(project, greenLog, loggedTestOutput(formalCommand));
  testPolicyFixtures.git(project, ["add", "src/fix.js", "tests/fix.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "fix(review): " + id]);
  const fix = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, fix);
  testPolicyFixtures.appendReport(project, evidence + "/implementation-result.md", "Reviewctl GREEN Evidence", {
    risk_assessment: "normal",
    focused_suite: {
      status: "pass", command: formalCommand, exit_status: 0,
      tested_commit: fix,
      tree_hash_before: tree, tree_hash_after: tree, run_location: "main-workspace",
      workspace_clean_before: true, workspace_clean_after: true,
      test_paths: ["tests/fix.test.js"], test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log: greenLog,
    },
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  execFileSync(process.execPath, [CLI, "record-implementation", "--id", id, "--status", "fixed", "--commit", fix,
    "--test", "tests/fix.test.js"], { cwd: project, stdio: "ignore" });
  const implementation = testPolicy.parseImplementationEvidence(project, path.join(project, evidence, "implementation-result.md"), tree,
    { finding: { ...JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/findings.json"), "utf8")).findings[0], test_files: ["tests/fix.test.js"], implementation_status: "fixed" } });
  assert.deepEqual(implementation.errors, []);
  const missing = { ...implementation.evidence };
  delete missing.focused_suite;
  testPolicyFixtures.appendReport(project, evidence + "/implementation-result.md", "Reviewctl GREEN Evidence", missing);
  const rejected = testPolicy.parseImplementationEvidence(project, path.join(project, evidence, "implementation-result.md"), tree,
    { finding: { severity: "P2", test_files: ["tests/fix.test.js"], implementation_status: "fixed" } });
  assert.match(rejected.errors.join("; "), /focused/);
  const fullSuite = testPolicyFixtures.fullSuite(project, evidence, tree, evidence + "/green-full.log");
  fullSuite.tested_commit = fix;
  testPolicyFixtures.appendReport(project, evidence + "/implementation-result.md", "Reviewctl GREEN Evidence", {
    risk_assessment: "high", risk_reason: "shared authentication boundary",
    full_suite: fullSuite,
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
  });
  const highRisk = testPolicy.parseImplementationEvidence(project, path.join(project, evidence, "implementation-result.md"), tree,
    { finding: { severity: "P1", reproduced_by: "agent", test_files: ["tests/fix.test.js"], implementation_status: "fixed", commit: fix } });
  assert.deepEqual(highRisk.errors, []);
});

test("scaled fast profiles require retained and uncovered semantics", () => {
  const project = makeProject();
  testPolicyFixtures.writeBaseline(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: progressive")
    .replace("Fast test profile: none", "Fast test profile: accelerated-time"));
  const tree = testPolicy.gitTree(project, "HEAD");
  const dir = ".review-evidence/round-1/R1-F001-FUNC";
  const log = `${dir}/output-fast-suite.log`;
  write(project, log, "COMMAND=node --test --test-name-pattern=fast\nEXIT_CODE=0\n");
  const evidence = {
    risk_assessment: "normal",
    quality_checks: {
      status: "not_applicable",
      command: "not_applicable: no formatter or linter applies to synthetic fixture",
      reason: "no formatter or linter applies to synthetic fixture",
    },
    fast_suite: {
      status: "pass", command: "node --test --test-name-pattern=fast", exit_status: 0,
      fast_profile: "accelerated-time", tree_hash_before: tree, tree_hash_after: tree,
      run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
      test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, log,
    },
  };
  const report = `${dir}/implementation-result.md`;
  const reportPath = path.join(project, report);
  write(project, report, `## Reviewctl GREEN Evidence\n\n\`\`\`json\n${JSON.stringify(evidence, null, 2)}\n\`\`\`\n`);
  let parsed = testPolicy.parseImplementationEvidence(project, reportPath, tree, { finding: { severity: "P2" } });
  assert.match(parsed.errors.join("; "), /scaling_notes/);
  evidence.fast_suite.scaling_notes = "600s logical interval driven by injected clock; full retains 10-minute wall-clock soak";
  parsed = testPolicy.parseImplementationEvidence(project, reportPath, tree, { finding: { severity: "P2" } });
  assert.match(parsed.errors.join("; "), /Fast profile semantics/);
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Fast profile semantics: not_applicable", "Fast profile semantics: 10-minute schedule asserted; real-time scheduler jitter not represented"));
  parsed = testPolicy.parseImplementationEvidence(project, reportPath, tree, { finding: { severity: "P2" } });
  assert.match(parsed.errors.join("; "), /retained_contracts/);
  evidence.fast_suite.retained_contracts = "poll interval and retry limit";
  evidence.fast_suite.uncovered_semantics = "wall-clock scheduler jitter and two-hour resource accumulation";
  write(project, report, `## Reviewctl GREEN Evidence\n\n\`\`\`json\n${JSON.stringify(evidence, null, 2)}\n\`\`\`\n`);
  parsed = testPolicy.parseImplementationEvidence(project, reportPath, tree, { finding: { severity: "P2" } });
  assert.deepEqual(parsed.errors, []);
  const errors = testPolicy.validateFastRun(project, {
    ...evidence.fast_suite, command: "wrong", workspace_clean_before: false, tree_hash_after: "a".repeat(40),
  }, parsed.policy, "GREEN fast evidence", tree).join("\n");
  assert.match(errors, /node --test --test-name-pattern=fast.*wrong/);
  assert.ok(errors.includes(tree) && errors.includes("tree_hash_after=" + "a".repeat(40)));
  assert.match(errors, /workspace_clean_before.*true.*false/);
});

test("all tiers require long-test inventory and full runs bind original runtime scale", () => {
  const project = makeProject();
  testPolicyFixtures.writeBaseline(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  let baselineText = fs.readFileSync(baseline, "utf8");
  fs.writeFileSync(baseline, baselineText.replace("- Long-running test inventory: none\n", ""));
  assert.match(testPolicy.parseBaselinePolicy(project).errors.join("; "), /Long-running test inventory/);
  baselineText = baselineText
    .replace("Long-running test inventory: none", "Long-running test inventory:巡查周期稳定性")
    .replace("Full runtime scale: not_applicable", "Full runtime scale:巡查间隔10分钟；持续运行2小时；本地真实文件系统");
  fs.writeFileSync(baseline, baselineText);
  write(project, ".review-evidence/baseline-full.log", [
    "COMMAND=node --test", "RUNTIME_PROFILE=original",
    "LONG_RUNNING_TESTS=巡查周期稳定性",
    "FULL_RUNTIME_SCALE=巡查间隔10分钟；持续运行2小时；本地真实文件系统", "EXIT_CODE=0", "",
  ].join("\n"));
  let parsedPolicy = testPolicy.parseBaselinePolicy(project);
  assert.equal(parsedPolicy.errors.length, 0, parsedPolicy.errors.join("; "));

  const tree = testPolicy.gitTree(project, "HEAD");
  const log = ".review-evidence/round-1/R1-F001-FUNC/full.log";
  write(project, log, "COMMAND=node --test\nEXIT_CODE=0\n");
  const run = {
    status: "pass", command: "node --test", exit_status: 0,
    tree_hash_before: tree, tree_hash_after: tree,
    run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
    test_counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
    expected_test_count_delta: 0, expected_skipped_count_delta: 0,
    long_running_test_ids: ["巡查周期稳定性"], runtime_profile: "original",
    runtime_scale: parsedPolicy.policy.fullScale,
    runtime_scale_evidence: "src/config.js default and captured run log", log,
  };
  let errors = testPolicy.validateFullRun(project, run, parsedPolicy.policy);
  assert.match(errors.join("; "), /RUNTIME_PROFILE=original/);

  fs.writeFileSync(path.join(project, run.log), [
    "COMMAND=node --test", "RUNTIME_PROFILE=original",
    "LONG_RUNNING_TESTS=巡查周期稳定性",
    `FULL_RUNTIME_SCALE=${parsedPolicy.policy.fullScale}`, "EXIT_CODE=0", "",
  ].join("\n"));
  errors = testPolicy.validateFullRun(project, run, parsedPolicy.policy);
  assert.deepEqual(errors, []);
  run.runtime_scale = "30-second巡查";
  errors = testPolicy.validateFullRun(project, run, parsedPolicy.policy);
  assert.match(errors.join("; "), /runtime_scale 必须与 baseline/);
  run.runtime_scale = parsedPolicy.policy.fullScale;

  fs.writeFileSync(path.join(project, ".review-evidence/baseline-full.log"), [
    "COMMAND=node --test", "RUNTIME_PROFILE=original",
    "LONG_RUNNING_TESTS=巡查周期稳定性",
    `FULL_RUNTIME_SCALE=${parsedPolicy.policy.fullScale}`, "EXIT_CODE=0", "",
  ].join("\n"));
  assert.deepEqual(testPolicy.parseBaselinePolicy(project).errors, []);

  fs.writeFileSync(baseline, baselineText.replace("Long-running test inventory:巡查周期稳定性", "Long-running test inventory: [TODO]"));
  parsedPolicy = testPolicy.parseBaselinePolicy(project);
  assert.match(parsedPolicy.errors.join("; "), /Long-running test inventory/);
});

test("a failed progressive full gate reopens adjudication and preserves its attempt", () => {
  const project = makeProject();
  init(project, 2);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8")
    .replace("Tiering mode: default", "Tiering mode: progressive"));
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  const tree = testPolicy.gitTree(project, commit);
  const log = ".review-evidence/round-1/full-suite-failed.log";
  write(project, log, "COMMAND=node --test\nEXIT_CODE=1\n");
  write(project, ".review-evidence/round-1/full-suite-failed.json", JSON.stringify({ full_suite: {
    status: "fail", command: "node --test", exit_status: 1,
    tree_hash_before: tree, tree_hash_after: tree, tested_commit: commit,
    run_location: "main-workspace", workspace_clean_before: true, workspace_clean_after: true,
    test_counts: { total: 1, passed: 0, failed: 1, skipped: 0 },
    expected_test_count_delta: 0, expected_skipped_count_delta: 0, log,
  } }));
  run(project, ["record-round-regression", "--status", "fail", "--evidence", ".review-evidence/round-1/full-suite-failed.json"]);
  testPolicyFixtures.git(project, ["commit", "--amend", "-qm", "reword initial commit"]);
  assert.equal(testPolicy.gitTree(project, "HEAD"), tree);
  run(project, ["validate"]);
  write(project, "README.md", "Updated by the project owner.\n");
  testPolicyFixtures.git(project, ["commit", "-qm", "update README", "--", "README.md"]);
  run(project, ["advance", "--to", "review"], { expectFail: true });
  run(project, ["advance", "--to", "adjudication"]);
  const state = JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8"));
  assert.equal(state.current_phase, "adjudication");
  assert.equal(state.rounds[0].regression_gate, null);
  assert.equal(state.rounds[0].regression_gate_attempts.length, 1);
  const logPath = path.join(project, log);
  fs.renameSync(logPath, logPath + ".saved");
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /regression log 不存在/);
  fs.renameSync(logPath + ".saved", logPath);
  const inbox = ["new-inbox", "--round", "1", "--role", "FUNC", "--temp-id", "FUNC-002"];
  run(project, ["new-inbox", "--round", "1", "--role", "OPS", "--temp-id", "OPS-002"], { expectFail: true });
  assert.equal(run(project, inbox).trim(), ".review-evidence/round-1/inbox/functionality/FUNC-002");
  addCandidate(project, 1, "FUNC-002");
  const omitted = run(project, ["advance", "--to", "round_decision"], { expectFail: true });
  assert.match(String(omitted.stderr), /FUNC-002/);
  recordRejectedCandidate(project, 1, 1, ["FUNC-002"]);
  run(project, ["advance", "--to", "round_decision"]);
  const closed = JSON.parse(run(project, ["status", "--json"])).state.rounds[0];
  assert.equal(closed.raw_candidates, 1);
  assert.equal(closed.replay_eligible, 1);
  assert.equal(closed.new_in_scope_p0p1p2, 0);
  assert.equal(closed.regression_gate_attempts[0].tested_commit, commit);
  run(project, inbox, { expectFail: true });
  const stale = run(project, ["record-round-regression", "--status", "pass", "--evidence", ".review-evidence/round-1/full-suite-failed.json"], { expectFail: true });
  assert.match(String(stale.stderr), /当前 HEAD/);

  fs.appendFileSync(logPath, "\n");
  fs.appendFileSync(path.join(project, closed.regression_gate_attempts[0].evidence_file), "\n");
  const damaged = run(project, ["validate"], { expectFail: true });
  assert.match(String(damaged.stderr), /fail regression log hash 不匹配/);
  assert.match(String(damaged.stderr), /regression evidence 文件哈希不匹配/);
});

test("authorize records the user decision", () => {
  const project = makeProject();
  init(project);
  run(project, [
    "authorize",
    "--action",
    "parallel",
    "--decision",
    "authorized",
    "--scope",
    "test scope",
  ]);
  const state = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(state.authorizations.length, 1);
  assert.match(state.blockers[0], /authorized/);
});

test("validate detects manual edits to generated views", () => {
  const project = makeProject();
  init(project);
  const runState = path.join(project, ".review-evidence/run-state.md");
  fs.appendFileSync(runState, "\nmanual edit\n");
  run(project, ["validate"], { expectFail: true });
});

test("coverage reports adjusted counterexample coverage", () => {
  const project = makeProject();
  init(project);
  run(project, ["coverage"]);
  const output = run(project, ["coverage"]);
  assert.match(output, /coverage/i);
});

test("project test layout governs the whole workflow and keeps temporary files out of commits", () => {
  const project = makeProject();
  init(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  const layout = "- Review test root: modules/app/.review\n- Test file patterns: test_{name}.py, {name}IT.java, {name}.check.mjs\n";
  fs.appendFileSync(baseline, layout);
  const root = "modules/app/.review";
  const candidate = root + "/candidates/test_r1_func_001.py";
  const reproduction = root + "/reproductions/test_r1_f001_case.py";
  const id = "R1-F001-FUNC";
  const evidence = ".review-evidence/round-1/" + id;
  const git = (...args) => testPolicyFixtures.git(project, args);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 1);
  addCandidate(project, 1, "FUNC-001");
  const handoffFile = ".review-evidence/round-1/inbox/functionality/FUNC-001/handoff.json";
  const handoff = JSON.parse(fs.readFileSync(path.join(project, handoffFile)));
  handoff.findings[0].reproduction_file = candidate;
  writeJson(project, handoffFile, handoff);
  write(project, candidate, "assert True\n");
  run(project, ["advance", "--to", "adjudication"]);
  write(project, evidence + "/counterexample.md", "Counterexample\n");
  write(project, evidence + "/adjudication.md", "**Status**: accepted\n");
  write(project, evidence + "/replay-review.md", "**Status**: reproduced\n");
  write(project, evidence + "/reproduce.py", "assert True\n");
  write(project, reproduction, "assert True\n");
  fs.unlinkSync(path.join(project, candidate));
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FUNC-001",
    "--severity", "P2", "--decision", "accepted", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  run(project, ["advance", "--to", "repair"]);
  const formal = "modules/app/src/test/java/LoginIT.java";
  const source = "modules/app/src/main/java/Login.java";
  write(project, formal, "class LoginIT {}\n");
  write(project, source, "class Login {}\n");
  write(project, evidence + "/implementation-result.md", "RED then GREEN\n");
  const guard = ["guard-commit", "--finding", id, "--test", formal];
  const green = () => testPolicyFixtures.writeGreenEvidence(project, evidence, git("write-tree"));
  git("add", formal);
  green();
  assert.match(String(run(project, guard, { expectFail: true }).stderr), /没有源代码改动/);
  git("add", source, reproduction);
  green();
  assert.match(String(run(project, guard, { expectFail: true }).stderr), /不能包含.*reproductions/);
  git("restore", "--staged", reproduction);
  green();
  run(project, guard);
  git("commit", "-qm", "fix with project-native tests");
  run(project, ["record-implementation", "--id", id, "--status", "fixed", "--commit", git("rev-parse", "HEAD"), "--test", formal]);
  run(project, ["advance", "--to", "verification"]);
  write(project, evidence + "/verification-result.md", "**Final Verdict**: pass\n");
  const paths = ["edge", "normal"].map(kind => root + "/verifications/r1_f001_" + kind + "_adjacent.check.mjs");
  for (const file of paths) write(project, file, 'import test from "node:test"; test("adjacent", () => {});\n');
  const original = fs.readFileSync(baseline, "utf8");
  fs.writeFileSync(baseline, original.replace("{test_paths}", "{test_stems}").replace("{name}.check.mjs", "{name}.check.mjs, {name}.check.js"));
  const duplicate = paths[0].replace(".mjs", ".js");
  write(project, duplicate, "// same selector\n");
  const collision = run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-test", paths[0], "--adjacent-test", duplicate], { expectFail: true });
  assert.match(String(collision.stderr), /选择器重复/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json"))).adjacent_registry, []);
  fs.unlinkSync(path.join(project, duplicate));
  fs.writeFileSync(baseline, original);
  write(project, root + "/reproductions/__pycache__/test_r1_f001_case.pyc", "cache");
  run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-test", paths[0], "--adjacent-test", paths[1]]);
  run(project, ["advance", "--to", "round_decision"]);
  const plan = JSON.parse(run(project, ["adjacent-plan", "--scope", "round"]));
  assert.deepEqual(plan.test_paths, paths);
  assert.equal(plan.command, "node --test " + paths.join(" "));
  const log = ".review-evidence/round-1/custom.log";
  run(project, ["run-logged", "--command", plan.command, "--log", log]);
  assert.match(fs.readFileSync(path.join(project, log), "utf8"), /^(?:# pass|ℹ pass) 2$/m);
  recordAdjacentPass(project, "round");
  run(project, ["validate"]);
  assert.deepEqual(JSON.parse(run(project, ["adjacent-plan", "--scope", "all"])).test_paths, paths);
});

test("test file naming supports final audit and multiple languages", () => {
  for (const name of ["test_login.py", "test_login.cpp", "LoginTests.cs", "LoginTest.java", "auth_test.go", "spec_login.rb"]) {
    assert.ok(isFormalTestFile(name), name);
  }
  assert.ok(isCandidateTestFile("test_r1_func_001.py"));
  assert.ok(isReproductionTestFile("test_r1_f001_login.py"));
  assert.ok(isAdjacentTestFile("test_r1_f001_login_adjacent.py"));
  assert.ok(!isFormalTestFile("src/../test_login.py"));
  const { hasRepairChange } = require("./lib/validate");
  const inline = file => hasRepairChange([file], null, false, [file]);
  assert.equal(inline("src/lib.rs"), true);
  assert.equal(inline("src/login.test.js"), false);
  assert.equal(inline("pkg/login_test.go"), false);
  assert.equal(hasRepairChange(["src/lib.zig"], null, false, ["src/lib.zig"], { root: "tests/review", patterns: ["{name}.zig"] }), true);
  assert.ok(isCandidateTestFile("r1_sec_001.test.js"));
  assert.ok(isCandidateTestFile("r1_finalaudit_fa-001.test.js"));
  assert.ok(isCandidateTestFile("r1_perf_001_test.py"));
  assert.ok(isCandidateTestFile("r1_sec_001_test.go"));
  assert.ok(isCandidateTestFile("r1_sec_001_spec.rb"));
  assert.ok(isCandidateTestFile("r1_sec_001Test.java"));
  assert.ok(isCandidateTestFile("r1_sec_001Test.cs"));
  assert.ok(isCandidateTestFile("r1_sec_001.rs"));
  assert.ok(!isCandidateTestFile("r1_performance_001.test.js"));
  assert.ok(isReproductionTestFile("r1_f001_auth_test.go"));
  assert.ok(isReproductionTestFile("r1_f001_auth.test.js"));
  assert.ok(isAdjacentTestFile("r1_f001_auth_adjacent_test.py"));
  assert.ok(isAdjacentTestFile("r1_f001_auth_adjacent.test.js"));
  assert.ok(isFormalTestFile("tests/app.test.js"));
  assert.ok(!isFormalTestFile("../outside-merged.txt"));
  assert.ok(!isFormalTestFile("tests/review/verifications/r1_f001_auth_adjacent.test.js"));
  assert.ok(!isFormalTestFile(".review-evidence/merged.test.js"));
  assert.ok(!isFormalTestFile("./.review-evidence/merged.test.js"));
  assert.ok(!isFormalTestFile("./tests/review/verifications/r1_f001_auth_adjacent.test.js"));
  for (const source of ["src/app.js", "src/contest.js", "src/latest.ts", "src/protests.py"]) {
    assert.ok(!isFormalTestFile(source), source);
  }
});

test("registration and validate reject missing RED/GREEN evidence", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1",
    slug: "r1_f001_auth",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-SEC\n");
  execFileSync("git", ["add", "src/fix.js", "tests/fix.test.js"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "fix(review): R1-F001-SEC"], { cwd: project });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const record = status => ["record-implementation", "--id", "R1-F001-SEC", "--status", status,
    "--commit", commit, "--test", "tests/fix.test.js"];
  const report = `${evidence}/implementation-result.md`;
  const before = run(project, ["status", "--json"]);
  write(project, report, "RED only\n");
  assert.match(run(project, record("already_fixed"), { expectFail: true }).stderr, /RED\/GREEN/);
  write(project, report, "Cases covered.\n");
  testPolicyFixtures.writeGreenEvidence(project, evidence, testPolicy.gitTree(project, commit));
  const missingRed = fs.readFileSync(path.join(project, report), "utf8");
  assert.match(run(project, record("fixed"), { expectFail: true }).stderr, /RED\/GREEN/);
  write(project, report, missingRed.replace("Cases covered.", "")
    .replace('"full_suite":', '"uncovered_semantics": "see red.log", "full_suite":'));
  assert.match(run(project, record("fixed"), { expectFail: true }).stderr, /RED\/GREEN/);
  assert.equal(run(project, ["status", "--json"]), before);
  write(project, report, "RED and GREEN checks\n");
  run(project, record("fixed"));
  run(project, ["validate"]);
  write(project, report, missingRed);
  assert.match(run(project, ["validate"], { expectFail: true }).stderr, /RED\/GREEN/);
});

test("record-implementation and validate accept full SHA-256 Git commit IDs", () => {
  const project = makeProject(["--object-format=sha256"]);
  const id = "R1-F001-FUNC";
  init(project);
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_func" });
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "RED then GREEN\n");
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  testPolicyFixtures.git(project, ["add", "src/fix.js", "tests/fix.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "fix(review): R1-F001-FUNC"]);
  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  assert.equal(commit.length, 64);
  run(project, ["record-implementation", "--id", id, "--status", "fixed", "--commit", commit, "--test", "tests/fix.test.js"]);
  assert.equal(JSON.parse(run(project, ["status", "--json"])).findings[0].commit, commit);
  run(project, ["validate"]);
});

test("already_fixed requires a tracked test file", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-FUNC", role: "FUNC", original: "FUNC-001", severity: "P2",
    slug: "r1_f001_func",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nr\n\n## GREEN Phase\ng\n");
  write(project, "tests/untracked.test.js", "// R1-F001-FUNC\n");
  run(project, [
    "record-implementation", "--id", "R1-F001-FUNC", "--status", "already_fixed",
    "--test", "tests/untracked.test.js",
  ], { expectFail: true });
});

test("already_fixed requires the formal test content to be committed in HEAD", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-FUNC", role: "FUNC", original: "FUNC-001", severity: "P2",
    slug: "r1_f001_func",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nr\n\n## GREEN Phase\ng\n");
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  execFileSync("git", ["add", "tests/fix.test.js"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "test(review): R1-F001-FUNC"], { cwd: project });
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n// uncommitted adjacent change\n");
  run(project, [
    "record-implementation", "--id", "R1-F001-FUNC", "--status", "already_fixed",
    "--test", "tests/fix.test.js",
  ], { expectFail: true });
});

test("already_fixed baseline exception cannot bypass mandatory verification full", () => {
  const cases = [
    { name: "P1", severity: "P1", risk: "normal" },
    { name: "high risk", severity: "P2", risk: "high" },
    { name: "full-everywhere", severity: "P2", risk: "normal", tiering: "full-everywhere" },
    { name: "ordinary default", severity: "P2", risk: "normal", expectExceptionPass: true },
  ];
  for (const scenario of cases) {
    const project = makeProject();
    init(project, 2);
    const evidence = ".review-evidence/round-1/R1-F001-SEC";
    const head = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
    const finding = {
      id: "R1-F001-SEC",
      severity: scenario.severity,
      implementation_status: "already_fixed",
      commit: head,
      evidence_dir: evidence,
    };
    testPolicyFixtures.writeVerificationEvidence(project, evidence, finding, scenario.risk);
    if (scenario.tiering) {
      const baselinePath = path.join(project, ".review-evidence/baseline.md");
      const baseline = fs.readFileSync(baselinePath, "utf8").replace(
        "- Tiering mode: default",
        "- Tiering mode: " + scenario.tiering
      );
      write(project, ".review-evidence/baseline.md", baseline);
    }
    const reportPath = path.join(project, evidence, "verification-result.md");
    const evidenceObject = testPolicy.parseJsonSection(
      fs.readFileSync(reportPath, "utf8"),
      "Reviewctl Verification Evidence",
      "Reviewctl Verification Evidence"
    ).value;
    delete evidenceObject.full_test_suite;
    evidenceObject.regression.scope = "impacted";
    evidenceObject.already_fixed_baseline_exception = {
      baseline_head_ancestor: true,
      baseline_full_pass: true,
    };
    const json = JSON.stringify(evidenceObject, null, 2);
    const fence = String.fromCharCode(96).repeat(3);
    write(
      project,
      evidence + "/verification-result.md",
      "# Verification Result\n\n**Final Verdict**: pass\n\n## Reviewctl Verification Evidence\n" +
        fence + "json\n" + json + "\n" + fence + "\n"
    );
    const errors = testPolicy.validateVerificationEvidence(
      project,
      finding,
      { baseline_head: head },
      reportPath
    );
    if (scenario.expectExceptionPass) {
      assert.deepEqual(errors, [], scenario.name + ": " + errors.join("; "));
    } else {
      assert.ok(
        errors.some((error) => /必须由验证阶段重跑 full/.test(error)),
        scenario.name + ": expected mandatory full rerun error, received: " + errors.join("; ")
      );
    }
  }
});

test("repair commits must be reachable from HEAD", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1",
    slug: "r1_f001_auth",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nreproduced\n\n## GREEN Phase\nfixed\n");
  write(project, "tests/fix.test.js", "// R1-F001-SEC baseline test\n");
  execFileSync("git", ["add", "tests/fix.test.js"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "test(review): baseline R1-F001-SEC"], { cwd: project });

  const worktree = path.join(os.tmpdir(), `reviewctl-external-${path.basename(project)}`);
  try {
  execFileSync("git", ["worktree", "add", "-q", "-b", "reviewctl-external-repair", worktree, "HEAD"], {
    cwd: project,
  });
  write(worktree, "src/fix.js", "module.exports = 1;\n");
  write(worktree, "tests/fix.test.js", "// R1-F001-SEC repair regression\n");
  execFileSync("git", ["add", "src/fix.js", "tests/fix.test.js"], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "fix(review): R1-F001-SEC external worktree"], { cwd: worktree });
  const externalCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: worktree,
    encoding: "utf8",
  }).trim();

  const fixed = run(project, [
    "record-implementation", "--id", "R1-F001-SEC", "--status", "fixed",
    "--commit", externalCommit, "--test", "tests/fix.test.js",
  ], { expectFail: true });
  assert.match(String(fixed.stderr), /HEAD|祖先/i);

  const alreadyFixed = run(project, [
    "record-implementation", "--id", "R1-F001-SEC", "--status", "already_fixed",
    "--commit", externalCommit, "--test", "tests/fix.test.js",
  ], { expectFail: true });
  assert.match(String(alreadyFixed.stderr), /HEAD|祖先/i);

  const findingsPath = path.join(project, ".review-evidence/findings.json");
  const findings = JSON.parse(fs.readFileSync(findingsPath, "utf8"));
  const finding = findings.findings.find((entry) => entry.id === "R1-F001-SEC");
  finding.implementation_status = "fixed";
  finding.test_files = ["tests/fix.test.js"];
  finding.commit = externalCommit;
  writeJson(project, ".review-evidence/findings.json", findings);
  run(project, ["render"]);
  const validation = run(project, ["validate"], { expectFail: true });
  assert.match(String(validation.stderr), /HEAD|祖先/i);
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: project });
    } catch {}
  }
});

test("verdict parsing requires an exact final pass", () => {
  assert.equal(verdictMatches("**Final Verdict**: pass\n"), true);
  assert.equal(verdictMatches("## Verdict\npass\n"), true);
  assert.equal(verdictMatches("**Final Verdict**: pass with caveats\n"), false);
  assert.equal(verdictMatches("**Final Verdict**: passable\n"), false);
  assert.equal(verdictMatches("**Final Verdict**: fail\n"), false);
  assert.equal(
    verdictMatches("**Final Verdict**: pass\n\n**Final Verdict**: fail\n"),
    false
  );
});

test("structured evidence parser accepts both Markdown JSON fence styles", () => {
  const fence = String.fromCharCode(96).repeat(3);
  const backtick = testPolicy.parseJsonSection(
    ["## Evidence", fence + "json", "{\"ok\":true}", fence].join("\n"),
    "Evidence",
    "Evidence"
  );
  const tilde = testPolicy.parseJsonSection(
    ["## Evidence", "~~~json", "{\"ok\":true}", "~~~"].join("\n"),
    "Evidence",
    "Evidence"
  );
  assert.deepEqual(backtick.value, { ok: true });
  assert.deepEqual(tilde.value, { ok: true });
  assert.deepEqual(backtick.errors, []);
  assert.deepEqual(tilde.errors, []);
});

test("record-verification requires the finding regression test to exist in HEAD", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1",
    slug: "r1_f001_auth",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nreproduced\n\n## GREEN Phase\nfixed\n");
  write(project, "src/app.js", "module.exports = 1;\n");
  write(project, "tests/app.test.js", "// existing formal repair test\n");
  execFileSync("git", ["add", "src/app.js", "tests/app.test.js"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "fix(review): R1-F001-SEC"], { cwd: project });
  const repairCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  run(project, [
    "record-implementation", "--id", "R1-F001-SEC", "--status", "fixed",
    "--commit", repairCommit, "--test", "tests/app.test.js",
  ]);
  run(project, ["advance", "--to", "verification"]);
  write(project, `${evidence}/verification-result.md`, "# Verification Result\n\n**Final Verdict**: pass\n");
  const adjacentTests = [
    "tests/review/verifications/r1_f001_auth_adjacent.test.js",
    "tests/review/verifications/r1_f001_auth_adjacent_edge.test.js",
  ];
  write(project, adjacentTests[0], "// adjacent regression\n");
  write(project, adjacentTests[1], "// adjacent edge regression\n");
  write(project, "tests/app.test.js", "// existing formal repair test\n// R1-F001-SEC merged adjacent assertion\n");

  const verificationArgs = [
    "record-verification", "--id", "R1-F001-SEC", "--status", "pass",
    "--adjacent-test", adjacentTests[0], "--adjacent-test", adjacentTests[1],
  ];
  run(project, verificationArgs);
  run(project, ["validate"]);
});

test("normalize repairs derived state fields", () => {
  const project = makeProject();
  init(project, 2);
  const statePath = path.join(project, ".review-evidence/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.can_trigger_new_round = false;
  state.current_round = 2;
  state.rounds_consumed = 99;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  run(project, ["normalize"]);
  const repaired = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(repaired.current_round, 1);
  assert.equal(repaired.rounds_consumed, 0);
  assert.equal(repaired.can_trigger_new_round, true);
  run(project, ["validate"]);
});

test("invalid rounds fail validation and normalize without changing state", () => {
  const project = makeProject();
  init(project, 2);
  const statePath = path.join(project, ".review-evidence/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.rounds = null;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  const originalState = fs.readFileSync(statePath, "utf8");

  const validation = run(project, ["validate"], { expectFail: true });
  assert.match(String(validation.stderr), /rounds 必须是数组/);
  assert.doesNotMatch(String(validation.stderr), /TypeError/);

  const normalization = run(project, ["normalize"], { expectFail: true });
  assert.match(String(normalization.stderr), /为避免丢失轮次历史，未修改文件/);
  assert.equal(fs.readFileSync(statePath, "utf8"), originalState);
});

test("normalize leaves malformed audit and registry history intact", () => {
  const project = makeProject();
  init(project);
  const filename = ".review-evidence/state.json";
  const state = JSON.parse(fs.readFileSync(path.join(project, filename), "utf8"));
  state.final_audit.attempts = null;
  delete state.adjacent_registry;
  writeJson(project, filename, state);
  const original = fs.readFileSync(path.join(project, filename));
  for (const command of ["validate", "normalize"]) assert.match(String(run(project, [command], { expectFail: true }).stderr), /final_audit.attempts/);
  assert.deepEqual(fs.readFileSync(path.join(project, filename)), original);
});

test("help lists the full advanced parameter set", () => {
  const output = run(makeProject(), ["help"]);
  assert.match(output, /--change-origin/);
  assert.doesNotMatch(output, /--merged-test/);
  assert.match(output, /normalize/);
  assert.match(output, /--audit-attempt/);
});

function prepareSubmoduleUpdate(project) {
  const dependency = makeProject();
  const git = (...args) => testPolicyFixtures.git(project, args);
  write(dependency, "README.md", "updated\n");
  testPolicyFixtures.git(dependency, ["commit", "-qam", "update dependency"]);
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor");
  const updated = git("-C", "vendor", "rev-parse", "HEAD");
  git("-C", "vendor", "checkout", "-q", "HEAD^");
  git("add", "vendor");
  git("commit", "-qm", "pin dependency");
  return () => {
    git("-C", "vendor", "checkout", "-q", updated);
    git("add", "vendor");
    return updated;
  };
}

test("diff.ignoreSubmodules=all cannot hide a user-staged submodule from guard-commit", () => {
  const project = makeProject();
  const stageUpdate = prepareSubmoduleUpdate(project);
  const git = (...args) => testPolicyFixtures.git(project, args);
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_fix" });
  git("config", "diff.ignoreSubmodules", "all");
  const updated = stageUpdate();
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation\n## RED\nreproduced\n## GREEN\npassed\n");
  write(project, "src/fix.js", "module.exports = 2;\n");
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  git("add", "src/fix.js", "tests/fix.test.js");
  const guard = ["guard-commit", "--finding", id, "--test", "tests/fix.test.js"];
  testPolicyFixtures.writeGreenEvidence(project, evidence, git("write-tree"));
  assert.match(String(run(project, guard, { expectFail: true }).stderr), /vendor/);
  assert.equal(git("rev-parse", ":vendor"), updated);
  git("restore", "--staged", "vendor");
  testPolicyFixtures.writeGreenEvidence(project, evidence, git("write-tree"));
  run(project, guard);
  assert.equal(git("-C", "vendor", "rev-parse", "HEAD"), updated);
});

test("diff.ignoreSubmodules=all cannot hide a submodule fix from record-implementation", () => {
  const project = makeProject();
  const stageUpdate = prepareSubmoduleUpdate(project);
  const git = (...args) => testPolicyFixtures.git(project, args);
  init(project);
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_fix" });
  git("config", "diff.ignoreSubmodules", "all");
  run(project, ["advance", "--to", "repair"]);
  stageUpdate();
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  git("add", "tests/fix.test.js");
  write(project, evidence + "/implementation-result.md", "RED before the dependency update, GREEN after.\n");
  testPolicyFixtures.writeGreenEvidence(project, evidence, git("write-tree"));
  run(project, ["guard-commit", "--finding", id, "--test", "tests/fix.test.js"]);
  git("commit", "-qm", "update dependency and add regression test");
  run(project, ["record-implementation", "--id", id, "--status", "fixed", "--commit", git("rev-parse", "HEAD"), "--test", "tests/fix.test.js"]);
});

test("diff.ignoreSubmodules=all cannot hide a submodule update after final audit", () => {
  const project = makeProject();
  const stageUpdate = prepareSubmoduleUpdate(project);
  setupTwoCleanRounds(project);
  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, audit + "/blind-scan.md", "review_status: complete\nChecked the contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "0", "--auditor", "audit"]);
  run(project, ["advance", "--to", "report"]);
  stageUpdate();
  testPolicyFixtures.git(project, ["commit", "-qm", "update dependency"]);
  testPolicyFixtures.git(project, ["config", "diff.ignoreSubmodules", "all"]);
  const result = run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"], { expectFail: true });
  assert.match(String(result.stderr), /最终审计后项目提交内容发生变化/);
});

test("guard-commit rejects user changes that were already staged", () => {
  const project = makeProject();
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1",
    slug: "r1_f001_auth",
  });
  write(project, "user.txt", "user change\n");
  execFileSync("git", ["add", "user.txt"], { cwd: project });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nr\n\n## GREEN Phase\ng\n");
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-SEC\n");
  execFileSync("git", ["add", "src/fix.js", "tests/fix.test.js"], { cwd: project });
  testPolicyFixtures.writeGreenEvidence(
    project,
    evidence,
    testPolicyFixtures.git(project, ["write-tree"])
  );
  run(project, ["guard-commit", "--finding", "R1-F001-SEC", "--test", "tests/fix.test.js"], { expectFail: true });
  execFileSync("git", ["restore", "--staged", "user.txt"], { cwd: project });
  testPolicyFixtures.writeGreenEvidence(
    project,
    evidence,
    testPolicyFixtures.git(project, ["write-tree"])
  );
  run(project, ["guard-commit", "--finding", "R1-F001-SEC", "--test", "tests/fix.test.js"]);
});

test("quoted non-ASCII evidence paths cannot bypass repair commit guards", () => {
  const project = makeProject();
  execFileSync("git", ["config", "core.quotePath", "true"], { cwd: project });
  init(project, 2);
  const evidence = setupAcceptedFinding(project, {
    id: "R1-F001-SEC", role: "SEC", original: "SEC-001", severity: "P1",
    slug: "r1_f001_auth",
  });
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nreproduced\n\n## GREEN Phase\nfixed\n");
  write(project, `${evidence}/截图.txt`, "evidence\n");
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-SEC\n");
  execFileSync("git", ["add", "src/fix.js", "tests/fix.test.js", `${evidence}/截图.txt`], { cwd: project });

  const guarded = run(project, [
    "guard-commit", "--finding", "R1-F001-SEC", "--test", "tests/fix.test.js",
  ], { expectFail: true });
  assert.match(String(guarded.stderr), /不能包含.*\.review-evidence/i);

  execFileSync("git", ["commit", "-qm", "fix(review): quoted evidence path"], { cwd: project });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const implementation = run(project, [
    "record-implementation", "--id", "R1-F001-SEC", "--status", "fixed",
    "--commit", commit, "--test", "tests/fix.test.js",
  ], { expectFail: true });
  assert.match(String(implementation.stderr), /不能包含.*\.review-evidence/i);
});

test("P3 unclear_claim and rejected final-audit findings do not block convergence", () => {
  const config = { max_rounds: 2 };
  const state = {
    current_phase: "report",
    rounds_consumed: 2,
    final_audit_attempt: 1,
    final_audit: { attempts: [{ attempt: 1, status: "complete", new_issues: 1 }], reentry_pending: false },
  };
  const data = {
    findings: [
      {
        id: "R1-F001-SEC", role: "SEC", severity: "P3", decision: "needs-evidence",
        verification: "pending", reproduced: false, reproduction_status: "blocked",
        needs_evidence_clarity: "unclear_claim", change_origin: "undetermined",
        original_ids: ["SEC-001"], evidence_dir: ".review-evidence/round-1/R1-F001-SEC",
        source: "review",
      },
      {
        id: "R2-F001-FUNC", role: "FUNC", severity: "P2", decision: "rejected",
        verification: "pending", reproduced: false, reproduction_status: "not-reproduced",
        change_origin: "pre-existing", original_ids: ["FA-001"],
        evidence_dir: ".review-evidence/round-2/R2-F001-FUNC",
        source: "final-audit", audit_attempt: 1,
      },
    ],
  };
  const reasons = convergenceReasons(state, config, data, "converged", { ackEmptyCoverage: true });
  assert.equal(reasons.length, 0);

  state.final_audit.attempts[0].full_evidence = { status: "fail" };
  assert.match(convergenceReasons(state, config, data, "converged").join(" "), /full 未通过/);
  state.final_audit.attempts[0].full_evidence.status = "pass";
  const acceptedAuditData = {
    findings: [
      {
        id: "R1-F001-SEC", role: "SEC", severity: "P1", decision: "accepted",
        verification: "pass", implementation_status: "fixed", commit: "abcdef1",
        test_files: ["tests/app.test.js"], adjacent_tests: [],
        reproduced: true, reproduction_status: "reproduced", change_origin: "pre-existing",
        original_ids: ["SEC-001"], evidence_dir: ".review-evidence/round-1/R1-F001-SEC",
        source: "final-audit", audit_attempt: 1, manual: false,
      },
    ],
  };
  const acceptedReasons = convergenceReasons(state, config, acceptedAuditData, "converged");
  assert.ok(acceptedReasons.some((reason) => /accepted finding/.test(reason)));
  const mismatchState = {
    ...state,
    final_audit: { attempts: [{ attempt: 1, status: "complete", new_issues: 2 }], reentry_pending: false },
  };
  const mismatchReasons = convergenceReasons(mismatchState, config, acceptedAuditData, "converged");
  assert.ok(mismatchReasons.some((reason) => /报告了 2 个新问题/.test(reason)));

  const emptyState = {
    current_phase: "report",
    rounds_consumed: 2,
    final_audit_attempt: 1,
    final_audit: { attempts: [{ attempt: 1, status: "complete", new_issues: 0 }], reentry_pending: false },
  };
  const emptyReasons = convergenceReasons(emptyState, config, { findings: [] }, "converged", {
    ackEmptyCoverage: true,
  });
  assert.equal(emptyReasons.length, 0);
});

test("deferred P0/P1 findings block both converged statuses", () => {
  const config = { max_rounds: 2 };
  const state = {
    current_phase: "report",
    rounds_consumed: 2,
    final_audit_attempt: 1,
    final_audit: { attempts: [{ attempt: 1, status: "complete", new_issues: 0 }], reentry_pending: false },
  };
  const data = {
    findings: [
      {
        id: "R1-F001-SEC", role: "SEC", severity: "P1", decision: "deferred",
        verification: "pending", reproduced: true, reproduction_status: "reproduced",
        deferred_reason: "needs architecture", disposition_plan: "next release",
        change_origin: "pre-existing", original_ids: ["SEC-001"],
        evidence_dir: ".review-evidence/round-1/R1-F001-SEC", source: "review",
      },
    ],
  };

  for (const target of ["converged", "converged_with_manual_merge"]) {
    const reasons = convergenceReasons(state, config, data, target, { ackEmptyCoverage: true });
    assert.ok(
      reasons.some((reason) => /deferred.*P1|P1.*deferred/.test(reason)),
      `${target} must be blocked by deferred P1`
    );
  }
});

test("incomplete scans and mismatched audit candidates cannot be recorded as a completed audit", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  testPolicyFixtures.writeAuditEvidence(project, dir);
  const record = ["record-audit", "--attempt", "1", "--status", "complete", "--auditor", "audit", "--new-issues"];
  const reject = (count, message) => assert.match(String(run(project, [...record, count], { expectFail: true }).stderr), message);
  for (const status of ["partial", "blocked", "complete\nreview_status: partial"]) {
    write(project, dir + "/blind-scan.md", "review_status: " + status + "\nReviewed the first file.\n");
    reject("0", /blind-scan/);
  }
  write(project, dir + "/blind-scan.md", "review_status: complete\nChecked the contract.\n");
  reject("1", /new_issues/);
  write(project, dir + "/inbox/FA-001/manual-steps.md", "Reproduce\n");
  reject("0", /FA-001/);
  write(project, dir + "/inbox/FA-001/counterexample.md", "Claim\n");
  run(project, [...record, "1"]);
  run(project, ["advance", "--to", "adjudication"]);
  const finding = ".review-evidence/round-2/R2-F001-FUNC";
  write(project, finding + "/counterexample.md", "Claim\n");
  write(project, finding + "/adjudication.md", "**Status**: needs-evidence\n");
  const args = ["record-finding", "--id", "R2-F001-FUNC", "--role", "FUNC", "--source", "final-audit",
    "--audit-attempt", "1", "--severity", "P2", "--decision", "needs-evidence", "--reproduction-status", "blocked",
    "--needs-evidence-clarity", "unclear_claim", "--original-id"];
  assert.match(String(run(project, [...args, "FA-002"], { expectFail: true }).stderr), /FA-002/);
  run(project, [...args, "FA-001"]);
  run(project, ["advance", "--to", "round_decision"]);
});

test("a failed final audit can report INCOMPLETE", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  // The scan started on the original HEAD. Passing tests on a later revision
  // cannot complete that scan, but we must still be able to report the failure.
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, dir + "/blind-scan.md", "review_status: complete\nChecked existing code.\n");
  write(project, "later.js", "module.exports = 42;\n");
  testPolicyFixtures.git(project, ["add", "later.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "edit during audit"]);
  testPolicyFixtures.writeAuditEvidence(project, dir);
  const complete = ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "0", "--auditor", "test-auditor"];
  assert.match(String(run(project, complete, { expectFail: true }).stderr), /HEAD/);
  run(project, [
    "record-audit", "--attempt", "1", "--status", "failed", "--new-issues", "0",
    "--auditor", "test-auditor",
  ]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
  const state = JSON.parse(
    fs.readFileSync(path.join(project, ".review-evidence/state.json"), "utf8")
  );
  assert.equal(state.overall_status, "incomplete");
});

for (const [mode, status] of [
  ["default", "failed"], ["progressive", "failed"],
  ["default", "complete"], ["progressive", "complete"],
]) test(`a ${status} final audit keeps its round gates and preflight after amend but still requires the repair in history (${mode})`, () => {
  const project = makeProject();
  const git = (...args) => testPolicyFixtures.git(project, args);
  init(project);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: " + mode));
  const id = "R1-F001-FUNC";
  const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_audit" });
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "## RED\nreproduced\n## GREEN\nfixed\n");
  write(project, "src/fix.js", "module.exports = 1;\n");
  write(project, "tests/fix.test.js", "// R1-F001-FUNC\n");
  git("add", "src/fix.js", "tests/fix.test.js");
  git("commit", "-qm", "fix(review): " + id);
  const fix = git("rev-parse", "HEAD");
  testPolicyFixtures.writeGreenEvidence(project, evidence, testPolicy.gitTree(project, fix));
  const implementation = path.join(project, evidence, "implementation-result.md");
  const green = testPolicy.parseJsonSection(fs.readFileSync(implementation, "utf8"), "Reviewctl GREEN Evidence", "GREEN").value;
  testPolicyFixtures.appendReport(project, evidence + "/implementation-result.md", "Reviewctl GREEN Evidence",
    { ...green, risk_assessment: "normal" });
  execFileSync(process.execPath, [CLI, "record-implementation", "--id", id, "--status", "fixed", "--commit", fix,
    "--test", "tests/fix.test.js"], { cwd: project });
  run(project, ["advance", "--to", "verification"]);
  write(project, evidence + "/verification-result.md", "**Final Verdict**: pass\n");
  const paths = ["normal", "edge"].map(kind => `tests/review/verifications/r1_f001_audit_adjacent_${kind}.test.js`);
  for (const file of paths) write(project, file, "// adjacent\n");
  run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-test", paths[0], "--adjacent-test", paths[1]]);
  write(project, "README.md", "release notes\n");
  git("commit", "-qm", "release notes", "--", "README.md");
  run(project, ["advance", "--to", "round_decision"]);
  if (mode === "progressive") {
    const fullSuite = testPolicyFixtures.fullSuite(project, ".review-evidence/round-1", testPolicy.gitTree(project, "HEAD"));
    fullSuite.tested_commit = git("rev-parse", "HEAD");
    writeJson(project, ".review-evidence/round-1/full-suite.json", { full_suite: fullSuite });
    run(project, ["record-round-regression", "--status", "pass", "--evidence", ".review-evidence/round-1/full-suite.json"]);
  }
  startAdjudication(project, 2);
  run(project, ["advance", "--to", "round_decision"]);
  if (mode === "progressive") run(project, ["record-round-regression", "--reuse"]);
  run(project, ["advance", "--to", "final_audit"]);
  const started = git("rev-parse", "HEAD");
  const tree = testPolicy.gitTree(project, started);
  const record = ["record-audit", "--attempt", "1", "--status", status, "--new-issues", "0", "--auditor", "audit"];
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  const blind = "review_status: complete\nChecked the release.\n";
  if (status === "complete") {
    write(project, dir + "/blind-scan.md", blind);
    testPolicyFixtures.writeAuditEvidence(project, dir);
    run(project, record);
  }
  git("commit", "--amend", "-qm", "corrected release notes");
  assert.equal(testPolicy.gitTree(project, "HEAD"), tree);
  if (status === "failed") {
    const invalid = String(run(project, ["validate"], { expectFail: true }).stderr);
    assert.match(invalid, /round 1: adjacent batch tested_commit/);
    if (mode === "progressive") {
      assert.match(invalid, /round 1: regression gate tested_commit/);
      assert.match(invalid, /round 2: regression gate tested_commit/);
    }
    assert.match(invalid, /final audit attempt 1.*HEAD/);
    run(project, record);
  } else {
    write(project, dir + "/blind-scan.md", blind + "Changed after registration.\n");
    assert.match(String(run(project, ["advance", "--to", "report"], { expectFail: true }).stderr), /摘要不一致/);
    write(project, dir + "/blind-scan.md", blind);
  }
  assert.match(run(project, ["advance", "--to", "report"]), /finalize --status incomplete/);
  run(project, ["validate"]);
  for (const target of ["converged", "converged_with_manual_merge"]) {
    const error = run(project, ["finalize", "--status", target], { expectFail: true });
    if (status === "complete") assert.match(String(error.stderr), /终审提交.*HEAD/);
  }
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
  if (status === "complete") {
    const audit = JSON.parse(run(project, ["status", "--json"])).state.final_audit.attempts[0];
    assert.equal(audit.status, "complete");
    assert.equal(audit.full_evidence.tested_commit, started);
    assert.match(fs.readFileSync(path.join(project, ".review-evidence/final-report.md"), "utf8"), /终审提交.*HEAD/);
  }

  const squashed = git("commit-tree", "HEAD^{tree}", "-p", fix + "^", "-m", "squash repair and checkpoint");
  git("checkout", "-q", "--detach", squashed);
  assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /commit 不在当前 HEAD 历史中/);
});

test("an amended audit with new issues can only close incomplete and preserves its inbox", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, dir + "/blind-scan.md", "review_status: complete\nFound a potential regression.\n");
  testPolicyFixtures.writeAuditEvidence(project, dir, "pass", 1);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "audit"]);
  run(project, ["advance", "--to", "report"], { expectFail: true });
  testPolicyFixtures.git(project, ["commit", "--amend", "-qm", "edit title"]);
  assert.match(String(run(project, ["advance", "--to", "adjudication"], { expectFail: true }).stderr), /advance --to report/);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged", "--ack-empty-coverage"], { expectFail: true });
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]);
  run(project, ["validate"]);
  assert.match(fs.readFileSync(path.join(project, ".review-evidence/final-report.md"), "utf8"), /只记录了 0 个 finding/);
  assert.ok(fs.existsSync(path.join(project, dir, "inbox/FA-001/counterexample.md")));
});

for (const phase of ["adjudication", "round_decision"]) test(`amend during audit reentry in ${phase} only permits incomplete`, () => {
  const project = makeProject();
  const git = (...args) => testPolicyFixtures.git(project, args);
  const started = git("rev-parse", "HEAD");
  const snapshot = () => JSON.parse(run(project, ["status", "--json"]));
  init(project, 3);
  const baseline = path.join(project, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const full = testPolicyFixtures.fullSuite(project, ".review-evidence", testPolicy.gitTree(project, started), ".review-evidence/baseline-full.log");
  writeJson(project, ".review-evidence/baseline-full.json", { full_suite: { ...full, tested_commit: started } });
  for (const round of [1, 2]) {
    startAdjudication(project, round);
    run(project, ["advance", "--to", "round_decision"]);
    run(project, ["record-round-regression", "--reuse"]);
  }
  run(project, ["advance", "--to", "final_audit"]);
  const dir = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, dir + "/blind-scan.md", "review_status: complete\nFound a potential regression.\n");
  testPolicyFixtures.writeAuditEvidence(project, dir, "pass", 1);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "audit"]);
  run(project, ["advance", "--to", "adjudication"]);
  if (phase === "round_decision") {
    const evidence = ".review-evidence/round-2/R2-F001-FUNC";
    write(project, evidence + "/counterexample.md", "Contract mismatch.\n");
    write(project, evidence + "/adjudication.md", "**Status**: needs-evidence\nMissing environment.\n");
    run(project, ["record-finding", "--id", "R2-F001-FUNC", "--role", "FUNC", "--original-id", "FA-001",
      "--source", "final-audit", "--audit-attempt", "1", "--severity", "P3", "--decision", "needs-evidence",
      "--reproduction-status", "blocked", "--needs-evidence-clarity", "clear_claim_lacking_env"]);
    run(project, ["advance", "--to", "round_decision"]);
  } else {
    assertCommandFails(project, ["advance", "--to", "report"]);
  }
  const before = snapshot();
  git("commit", "--amend", "-qm", "edit title");
  const next = phase === "adjudication" ? "round_decision" : "review";
  assert.match(String(run(project, ["advance", "--to", next], { expectFail: true }).stderr), /advance --to report/);
  assert.match(run(project, ["advance", "--to", "report"]), /finalize --status incomplete/);
  run(project, ["validate"]);
  git("checkout", "-q", "--detach", started);
  run(project, ["validate"]);
  for (const status of ["converged", "converged_with_manual_merge"]) {
    const error = run(project, ["finalize", "--status", status, "--ack-empty-coverage"], { expectFail: true });
    assert.match(String(error.stderr), /终审提交.*HEAD/);
  }
  assert.match(run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]), /终审提交.*HEAD/);
  const after = snapshot();
  assert.equal(after.state.overall_status, "incomplete");
  assert.equal(after.state.final_audit.reentry_pending, false);
  assert.deepEqual(after.state.rounds, before.state.rounds);
  assert.equal(after.state.rounds_consumed, before.state.rounds_consumed);
  assert.deepEqual(after.state.final_audit.attempts, before.state.final_audit.attempts);
  assert.deepEqual(after.findings, before.findings);
  assert.ok(fs.existsSync(path.join(project, dir, "inbox/FA-001/counterexample.md")));
});

test("re-entered final audit requires its own recorded result", () => {
  const project = makeProject();
  init(project, 3);
  for (const round of [1, 2]) {
    run(project, ["advance", "--to", "review"]);
    addRoundHandoffs(project, round);
    run(project, ["advance", "--to", "adjudication"]);
    run(project, ["advance", "--to", "round_decision"]);
  }
  run(project, ["advance", "--to", "final_audit"]);
  const audit1 = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit1}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit1, "pass", 1);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "test-auditor"]);
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-2/R2-F001-FUNC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: rejected\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: not-reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  run(project, [
    "record-finding", "--id", "R2-F001-FUNC", "--role", "FUNC", "--original-id", "FA-001",
    "--severity", "P2", "--decision", "rejected", "--reproduced", "false",
    "--reproduction-status", "not-reproduced", "--evidence-dir", evidence,
    "--change-origin", "pre-existing", "--source", "final-audit", "--audit-attempt", "1",
  ]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 3);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "final_audit"]);

  const statePath = path.join(project, ".review-evidence/state.json");
  const state = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(state().final_audit_attempt, 2);
  assert.equal(state().final_audit.reentry_pending, true);
  assertCommandFails(project, ["advance", "--to", "adjudication"]);
  assertCommandFails(project, ["advance", "--to", "report"]);
  assert.equal(state().current_phase, "final_audit");
  const unrecordedAttempt2 = state();
  unrecordedAttempt2.current_phase = "report";
  writeJson(project, ".review-evidence/state.json", unrecordedAttempt2);
  assertCommandFails(project, ["finalize", "--status", "converged"]);
  unrecordedAttempt2.current_phase = "final_audit";
  writeJson(project, ".review-evidence/state.json", unrecordedAttempt2);

  const audit2 = ".review-evidence/round-3/final-audit/attempt-2";
  write(project, `${audit2}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit2);
  run(project, ["record-audit", "--attempt", "2", "--status", "complete", "--new-issues", "0", "--auditor", "second-auditor"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"]);

  const initialAudit = makeProject();
  setupTwoCleanRounds(initialAudit);
  assertCommandFails(initialAudit, ["advance", "--to", "report"]);
  const initialState = JSON.parse(fs.readFileSync(path.join(initialAudit, ".review-evidence/state.json"), "utf8"));
  assert.equal(initialState.final_audit.reentry_pending, false);
  assert.equal(initialState.current_phase, "final_audit");
});

for (const scope of ["round", "all"]) {
  test(`blocked adjacent lifecycle (${scope}) preserves evidence and only permits incomplete`, () => {
    const project = makeProject();
    try {
      const cli = (...args) => run(project, args);
      const state = () => JSON.parse(cli("status", "--json")).state;
      const id = "R1-F001-FUNC";
      const formal = "tests/trim.test.js";
      const normal = "tests/review/verifications/r1_f001_func_adjacent_normal.test.js";
      const file = "tests/review/verifications/r1_f001_func_adjacent_edge.test.js";
      const source = "require('node:test')('edge', () => require('node:assert/strict').equal(''.trim(), ''));\n";
      write(project, formal, "require('node:test')('normal', () => require('node:assert/strict').equal(' x '.trim(), 'x'));\n");
      testPolicyFixtures.git(project, ["add", formal]);
      testPolicyFixtures.git(project, ["commit", "-qm", "Existing trim regression"]);
      init(project);
      if (scope === "round") {
        const baseline = path.join(project, ".review-evidence/baseline.md");
        fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
      }
      const evidence = setupAcceptedFinding(project, { id, role: "FUNC", original: "FUNC-001", severity: "P2", slug: "r1_f001_func" });
      cli("advance", "--to", "repair");
      write(project, evidence + "/implementation-result.md", "RED and GREEN checks\n");
      cli("record-implementation", "--id", id, "--status", "already_fixed", "--test", formal);
      cli("advance", "--to", "verification");
      write(project, evidence + "/verification-result.md", "**Final Verdict**: pass\n");
      write(project, normal, fs.readFileSync(path.join(project, formal)));
      write(project, file, source);
      cli("record-verification", "--id", id, "--status", "pass", "--adjacent-test", file, "--adjacent-test", normal);
      cli("advance", "--to", "round_decision");
      assertCommandFails(project, ["advance", "--to", "report"]);
      const blocked = ["record-adjacent-batch", "--status", "blocked"];
      assertCommandFails(project, blocked);
      cli(...blocked, "--reason", "Round runner unavailable (```log and ~~~json)");
      assert.equal(state().rounds[0].adjacent_batch.log, undefined);
      if (scope === "all") {
        const receipt = recordAdjacentPass(project, "round");
        const log = receipt.manifest.runs[0].log;
        assert.match(fs.readFileSync(path.join(project, ".review-evidence/round-1/adjacent-batch-attempt-1.md"), "utf8"), /Round runner unavailable/);
        const original = fs.readFileSync(path.join(project, log));
        write(project, log, "altered\n");
        assert.match(String(run(project, ["validate"], { expectFail: true }).stderr), /日志哈希/);
        write(project, log, original);
        cli("promote-adjacent-test", "--test", normal, "--finding", id, "--formal-test", formal, "--reason", "Identical normal case");
        // Bypass the helper's auto-batching so the successful retry stays in place.
        execFileSync(process.execPath, [CLI, "advance", "--to", "review"], { cwd: project });
        addRoundHandoffs(project, 2);
        cli("advance", "--to", "adjudication");
        cli("advance", "--to", "round_decision");
        cli("record-final-adjacent-batch", "--attempt", "1", "--status", "blocked", "--reason", "Aggregate runner unavailable");
        assert.deepStrictEqual(state().final_audit.preflight_batches[0].test_paths, [file]);
      }
      const reason = scope === "round" ? /Round runner unavailable/ : /Aggregate runner unavailable/;
      assert.match(state().next_action, /advance --to report.*incomplete/);
      for (const target of ["review", "final_audit"]) {
        assert.match(String(run(project, ["advance", "--to", target], { expectFail: true }).stderr), /blocked/);
      }
      if (scope === "all") fs.unlinkSync(path.join(project, file));
      else write(project, file, "// modified\n");
      if (scope === "all") {
        const preTransitionDrift = run(project, ["validate", "--json"], { expectFail: true });
        const preTransitionErrors = JSON.parse(String(preTransitionDrift.stdout)).errors.join("\n");
        assert.match(preTransitionErrors, /adjacent test 不存在|相邻测试不存在/);
      }
      assert.match(cli("advance", "--to", "report"), /finalize --status incomplete/);
      assert.equal(state().final_audit_attempt, 0);
      if (scope === "all") {
        const driftValidation = run(project, ["validate", "--json"], { expectFail: true });
        assert.match(JSON.parse(String(driftValidation.stdout)).errors.join("\n"), /adjacent test 不存在|相邻测试不存在/);
      } else {
        const driftValidation = run(project, ["validate", "--json"], { expectFail: true });
        assert.match(JSON.parse(String(driftValidation.stdout)).errors.join("\n"), /adjacent test hash 不匹配/);
      }
      for (const status of ["converged", "converged_with_manual_merge"]) {
        assert.match(String(run(project, ["finalize", "--status", status], { expectFail: true }).stderr), /adjacent test|相邻测试|Round runner unavailable|Aggregate runner unavailable/);
      }
      const incompleteReason = scope === "round" ? "Round runner unavailable" : "Aggregate runner unavailable";
      assert.match(cli("finalize", "--status", "incomplete", "--reason", incompleteReason), reason);
      const reportPath = path.join(project, ".review-evidence/final-report.md");
      const reportText = fs.readFileSync(reportPath, "utf8");
      assert.match(reportText, reason);
      if (scope === "all") assert.match(reportText, /adjacent test|相邻测试/);
      assert.match(reportText, new RegExp(incompleteReason));
      assert.equal(state().final_report_sha256, generatedReportFingerprint(fs.readFileSync(reportPath, "utf8")));
      if (fs.existsSync(path.join(project, file))) fs.unlinkSync(path.join(project, file));
      fs.unlinkSync(path.join(project, normal));
      fs.appendFileSync(path.join(project, formal), "// Changed after cleanup\n");
      cli("validate");
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
}

test("audit reentry with an inconclusive adjacent batch can only report incomplete", () => {
  const project = makeProject();
  init(project, 2);
  startAdjudication(project, 1);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "review"]);
  addRoundHandoffs(project, 2);
  addCandidate(project, 2, "FUNC-003");
  run(project, ["advance", "--to", "adjudication"]);
  const id = "R2-F001-FUNC";
  const evidence = ".review-evidence/round-2/" + id;
  write(project, evidence + "/counterexample.md", "Manual example\n");
  write(project, evidence + "/manual-steps.md", "Exercise the example.\n");
  write(project, evidence + "/replay-review.md", "**Status**: reproduced\n");
  write(project, evidence + "/adjudication.md", "**Status**: accepted\n");
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FUNC-003",
    "--severity", "P2", "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced",
    "--change-origin", "pre-existing"]);
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "Manual RED and GREEN checks\n");
  run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
  run(project, ["advance", "--to", "verification"]);
  write(project, evidence + "/verification-result.md", "Manual verification\n**Final Verdict**: pass\n");
  const paths = ["normal", "edge"].map(kind => `tests/review/verifications/r2_f001_func_adjacent_${kind}.test.js`);
  for (const file of paths) write(project, file, 'require("node:test")("adjacent fixture", () => {});\n');
  run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-test", paths[0], "--adjacent-test", paths[1]]);
  run(project, ["advance", "--to", "round_decision"]);

  const { command } = JSON.parse(run(project, ["adjacent-plan", "--scope", "round"]));
  const batch = ["--command", command, "--tree-hash", testPolicy.gitTree(project, "HEAD"),
    "--tested-commit", testPolicyFixtures.git(project, ["rev-parse", "HEAD"]), "--failed-count", "0"];
  const log = ".review-evidence/round-2/blocked.log";
  write(project, log, `COMMAND=${command}\nRunner unavailable\n`);
  run(project, ["record-adjacent-batch", ...batch, "--status", "inconclusive", "--reason", "Runner unavailable",
    "--log", log, "--exit-status", "1", "--test-count", "0"]);
  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  recordAdjacentPass(project, "all", 1);
  // run() would automatically replace the blocked round batch with a pass.
  execFileSync(process.execPath, [CLI, "advance", "--to", "final_audit"], { cwd: project });
  write(project, audit + "/blind-scan.md", "review_status: complete\nPossible issue.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit, "pass", 1);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "auditor"]);
  run(project, ["advance", "--to", "adjudication"]);
  const issue = ".review-evidence/round-2/R2-F002-FUNC";
  write(project, issue + "/counterexample.md", "Missing environment.\n");
  write(project, issue + "/adjudication.md", "**Status**: needs-evidence\n");
  run(project, ["record-finding", "--id", "R2-F002-FUNC", "--role", "FUNC", "--original-id", "FA-001",
    "--source", "final-audit", "--audit-attempt", "1", "--severity", "P3", "--decision", "needs-evidence",
    "--reproduction-status", "blocked", "--needs-evidence-clarity", "clear_claim_lacking_env"]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["validate"]);
  for (const status of ["converged", "converged_with_manual_merge"]) {
    const error = run(project, ["finalize", "--status", status], { expectFail: true });
    assert.match(String(error.stderr), /round 2.*相邻测试.*inconclusive/);
  }
  assert.match(run(project, ["finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"]), /round 2.*相邻测试.*inconclusive/);
});

for (const gate of ["blocked full", "failed full", "blocked adjacent", "failed adjacent"]) {
  test(`exhausted audit reentry preserves ${gate} and only permits incomplete`, () => {
    const project = makeProject();
    const cli = (...args) => run(project, args);
    const head = () => testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
    const state = () => JSON.parse(cli("status", "--json")).state;
    const dir = ".review-evidence/round-2";
    init(project, 2);
    const baseline = path.join(project, ".review-evidence/baseline.md");
    fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
    const suite = testPolicyFixtures.fullSuite(project, ".review-evidence", testPolicy.gitTree(project, "HEAD"), ".review-evidence/baseline-full.log");
    writeJson(project, ".review-evidence/baseline-full.json", { full_suite: { ...suite, tested_commit: head() } });
    for (const round of [1, 2]) {
      startAdjudication(project, round);
      cli("advance", "--to", "round_decision");
      cli("record-round-regression", "--reuse");
    }
    cli("advance", "--to", "final_audit");
    const audit = dir + "/final-audit/attempt-1";
    write(project, audit + "/blind-scan.md", "review_status: complete\nOne issue.\n");
    testPolicyFixtures.writeAuditEvidence(project, audit, "pass", 1);
    cli("record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "auditor");
    cli("advance", "--to", "adjudication");
    const id = "R2-F001-FUNC";
    const evidence = dir + "/" + id;
    write(project, evidence + "/counterexample.md", "Manual example\n");
    write(project, evidence + "/manual-steps.md", "Exercise the example.\n");
    write(project, evidence + "/replay-review.md", "**Status**: reproduced\n");
    write(project, evidence + "/adjudication.md", "**Status**: accepted\n");
    cli("record-finding", "--id", id, "--role", "FUNC", "--original-id", "FA-001", "--source", "final-audit",
      "--audit-attempt", "1", "--severity", "P2", "--decision", "accepted", "--reproduced", "true",
      "--reproduction-status", "reproduced", "--change-origin", "pre-existing");
    cli("advance", "--to", "repair");
    write(project, evidence + "/implementation-result.md", "Manual RED and GREEN checks\n");
    const log = dir + "/failed.log";
    if (gate.endsWith("adjacent")) {
      cli("record-implementation", "--id", id, "--status", "already_fixed", "--manual");
      cli("advance", "--to", "verification");
      write(project, evidence + "/verification-result.md", "Manual verification\n**Final Verdict**: pass\n");
      const file = "tests/review/verifications/r2_f001_func_adjacent_edge.test.js";
      write(project, file, "// adjacent fixture\n");
      cli("record-verification", "--id", id, "--status", "pass", "--adjacent-test", file, "--adjacent-reason", "One edge case");
      cli("advance", "--to", "round_decision");
      cli("record-round-regression", "--reuse");
      assertCommandFails(project, ["advance", "--to", "report"]);
      const { command } = JSON.parse(cli("adjacent-plan", "--scope", "round"));
      write(project, log, `COMMAND=${command}\nEXIT_CODE=1\n`);
      const result = gate === "failed adjacent"
        ? ["--status", "fail", "--test-count", "1", "--failed-count", "1", "--failed-finding", id]
        : ["--status", "inconclusive", "--test-count", "0", "--failed-count", "0", "--reason", "Runner unavailable"];
      cli("record-adjacent-batch", "--command", command, "--log", log, "--tested-commit", head(),
        "--tree-hash", testPolicy.gitTree(project, "HEAD"), "--exit-status", "1", ...result);
    } else {
      cli("record-implementation", "--id", id, "--status", "cannot_fix", "--reason", "Service unavailable");
      cli("advance", "--to", "round_decision");
      assertCommandFails(project, ["advance", "--to", "report"]);
      if (gate === "blocked full") {
        cli("record-round-regression", "--status", "inconclusive", "--reason", "Service unavailable");
      } else {
        const tree = testPolicy.gitTree(project, "HEAD");
        write(project, log, "COMMAND=node --test\nEXIT_CODE=1\n");
        writeJson(project, dir + "/failed.json", { full_suite: { ...suite, status: "fail", exit_status: 1, log,
          tree_hash_before: tree, tree_hash_after: tree, tested_commit: head(), test_counts: { total: 1, passed: 0, failed: 1, skipped: 0 } } });
        cli("record-round-regression", "--status", "fail", "--evidence", dir + "/failed.json");
      }
    }
    if (gate.startsWith("failed")) {
      assertCommandFails(project, ["advance", "--to", "report"]);
      if (gate === "failed adjacent") {
        assert.match(String(run(project, ["record-adjacent-batch", "--status", "blocked", "--reason", "Runner unavailable"],
          { expectFail: true }).stderr), /adjudication/);
      }
      cli("advance", "--to", "adjudication");
      cli("new-inbox", "--round", "2", "--role", "FUNC", "--temp-id", "FUNC-003");
      addCandidate(project, 2, "FUNC-003");
      writeJson(project, dir + "/screening.json", [{ original_id: "FUNC-003", disposition: "duplicate", canonical_id: id, reason: "Same issue on replay" }]);
      cli("advance", "--to", "round_decision");
    }
    const before = state();
    assert.match(before.next_action, /advance --to report.*incomplete/);
    assert.match(cli("advance", "--to", "report"), /finalize --status incomplete/);
    cli("validate");
    for (const status of ["converged", "converged_with_manual_merge"]) assertCommandFails(project, ["finalize", "--status", status]);
    assert.match(cli("finalize", "--status", "incomplete", "--reason", "fixture is intentionally incomplete"), /accepted finding.*预算/);
    assert.deepStrictEqual(state().rounds, before.rounds);
  });
}

test("final audit reopens the same round for two repairs before adjacent batching", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  const audit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit}/blind-scan.md`, "review_status: complete\nChecked both cases.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit, "pass", 2);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "2", "--auditor", "auditor"]);
  run(project, ["advance", "--to", "adjudication"]);
  const state = () => JSON.parse(fs.readFileSync(path.join(project, ".review-evidence/state.json")));
  const reopened = state();
  const cases = ["001", "002"].map((number) => {
    const id = `R2-F${number}-FUNC`;
    const evidence = `.review-evidence/round-2/${id}`;
    write(project, `${evidence}/counterexample.md`, "Manual example\n");
    write(project, `${evidence}/adjudication.md`, "**Status**: accepted\n");
    write(project, `${evidence}/manual-steps.md`, "Exercise the example.\n");
    write(project, `${evidence}/replay-review.md`, "**Status**: reproduced\n");
    run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", `FA-${number}`,
      "--severity", "P2", "--decision", "accepted", "--reproduced", "true", "--reproduction-status", "reproduced",
      "--change-origin", "pre-existing", "--source", "final-audit", "--audit-attempt", "1"]);
    return { id, evidence, number };
  });
  for (const { id, evidence, number } of cases) {
    run(project, ["advance", "--to", "repair", "--finding", id]);
    write(project, `${evidence}/implementation-result.md`, "Manual RED and GREEN checks\n");
    run(project, ["record-implementation", "--id", id, "--status", "already_fixed", "--manual"]);
    run(project, ["advance", "--to", "verification"]);
    write(project, `${evidence}/verification-result.md`, "Manual verification\n**Final Verdict**: pass\n");
    const paths = ["normal", "edge"].map((kind) => `tests/review/verifications/r2_f${number}_audit_adjacent_${kind}.test.js`);
    for (const file of paths) write(project, file, "// adjacent fixture\n");
    run(project, ["record-verification", "--id", id, "--status", "pass", "--adjacent-test", paths[0], "--adjacent-test", paths[1]]);
  }
  assert.equal(reopened.rounds[1].status, "in_progress");
  assert.equal(reopened.rounds[1].completed_at, null);
  assert.equal(reopened.rounds_consumed, 1);
  run(project, ["advance", "--to", "round_decision"]);
  const closed = state();
  assert.equal(closed.rounds_consumed, 2);
  assert.equal(closed.rounds.length, 2);
  assert.equal(closed.rounds[1].new_in_scope_p0p1p2, 0);
  assert.equal(closed.final_audit_attempt, 1);
  assert.match(String(run(project, ["advance", "--to", "report"], { expectFail: true }).stderr), /相邻测试/);
  const plan = JSON.parse(run(project, ["adjacent-plan", "--scope", "round"]));
  assert.equal(plan.test_paths.length, 4);
  recordAdjacentPass(project, "round");
  assert.match(state().next_action, /advance --to final_audit/);
  run(project, ["advance", "--to", "final_audit"]);
  const attempt2 = ".review-evidence/round-2/final-audit/attempt-2";
  write(project, `${attempt2}/blind-scan.md`, "review_status: complete\nChecked both cases again.\n");
  testPolicyFixtures.writeAuditEvidence(project, attempt2, "pass", 0);
  run(project, ["record-audit", "--attempt", "2", "--status", "complete", "--new-issues", "0", "--auditor", "auditor-2"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"]);
  assert.equal(state().overall_status, "converged");
});

test("accepted final-audit finding can trigger a new round and re-audit", () => {
  const project = makeProject();
  init(project, 3);
  for (const round of [1, 2]) {
    run(project, ["advance", "--to", "review"]);
    addRoundHandoffs(project, round);
    run(project, ["advance", "--to", "adjudication"]);
    run(project, ["advance", "--to", "round_decision"]);
  }
  run(project, ["advance", "--to", "final_audit"]);
  const audit1 = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, `${audit1}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit1, "fail", 1);
  assertCommandFails(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "0", "--auditor", "test-auditor"]);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "test-auditor"]);
  run(project, ["advance", "--to", "adjudication"]);

  const evidence = ".review-evidence/round-2/R2-F001-FUNC";
  write(project, `${evidence}/counterexample.md`, "# Counterexample\n");
  write(project, `${evidence}/adjudication.md`, "# Adjudication\n\n## Decision\n**Status**: accepted\n");
  write(project, `${evidence}/replay-review.md`, "# Replay Review\n\n**Status**: reproduced\n");
  write(project, `${evidence}/reproduce.test.js`, "// repro\n");
  write(project, "tests/review/reproductions/r2_f001_audit.test.js", "// formal repro\n");
  run(project, [
    "record-finding", "--id", "R2-F001-FUNC", "--role", "FUNC", "--original-id", "FA-001",
    "--severity", "P2", "--decision", "accepted", "--reproduced", "true",
    "--reproduction-status", "reproduced", "--evidence-dir", evidence,
    "--change-origin", "pre-existing", "--source", "final-audit", "--audit-attempt", "1",
  ]);
  run(project, ["advance", "--to", "repair"]);
  write(project, `${evidence}/implementation-result.md`, "# Implementation Result\n\n## RED Phase\nr\n\n## GREEN Phase\ng\n");
  write(project, "src/audit-fix.js", "module.exports = 1;\n");
  write(project, "tests/audit-fix.test.js", "// R2-F001-FUNC\n");
  execFileSync("git", ["add", "src/audit-fix.js", "tests/audit-fix.test.js"], { cwd: project });
  execFileSync("git", ["commit", "-qm", "fix(review): R2-F001-FUNC"], { cwd: project });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  run(project, [
    "record-implementation", "--id", "R2-F001-FUNC", "--status", "fixed",
    "--commit", commit, "--test", "tests/audit-fix.test.js",
  ]);
  run(project, ["advance", "--to", "verification"]);
  write(project, `${evidence}/verification-result.md`, "# Verification Result\n\n**Final Verdict**: pass\n");
  write(project, "tests/review/verifications/r2_f001_audit_adjacent.test.js", "// adjacent\n");
  write(project, "tests/review/verifications/r2_f001_audit_adjacent_edge.test.js", "// adjacent edge\n");
  run(project, [
    "record-verification", "--id", "R2-F001-FUNC", "--status", "pass",
    "--adjacent-test", "tests/review/verifications/r2_f001_audit_adjacent.test.js",
    "--adjacent-test", "tests/review/verifications/r2_f001_audit_adjacent_edge.test.js",
  ]);
  run(project, ["advance", "--to", "round_decision"]);
  run(project, ["advance", "--to", "review"]);

  addRoundHandoffs(project, 3);
  run(project, ["advance", "--to", "adjudication"]);
  run(project, ["advance", "--to", "round_decision"]);
  const { state } = JSON.parse(run(project, ["status", "--json"]));
  assert.equal(state.rounds_consumed, 3);
  assert.equal(state.can_trigger_new_round, false);
  assert.match(state.next_action, /advance --to final_audit/);
  const prematureReport = run(project, ["advance", "--to", "report"], { expectFail: true });
  assert.match(String(prematureReport.stderr), /final_audit/);
  const missingReentryBatch = run(project, ["advance", "--to", "final_audit"], { expectFail: true });
  assert.match(String(missingReentryBatch.stderr), /全历史相邻测试/);
  run(project, ["advance", "--to", "final_audit"]);

  const audit2 = ".review-evidence/round-3/final-audit/attempt-2";
  write(project, `${audit2}/blind-scan.md`, "# Blind Scan\n\nreview_status: complete\nChecked the fixture contract.\n");
  testPolicyFixtures.writeAuditEvidence(project, audit2);
  run(project, ["record-audit", "--attempt", "2", "--status", "complete", "--new-issues", "0", "--auditor", "second-auditor"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "converged"]);
});

test("accepted final-audit finding at max_rounds can re-audit without another broad round", () => {
  const project = makeProject();
  setupTwoCleanRounds(project);
  const firstAudit = ".review-evidence/round-2/final-audit/attempt-1";
  write(project, firstAudit + "/blind-scan.md", "review_status: complete\nFound one repairable issue.\n");
  testPolicyFixtures.writeAuditEvidence(project, firstAudit, "pass", 1);
  run(project, ["record-audit", "--attempt", "1", "--status", "complete", "--new-issues", "1", "--auditor", "auditor-1"]);
  run(project, ["advance", "--to", "adjudication"]);

  const id = "R2-F001-FUNC";
  const evidence = ".review-evidence/round-2/" + id;
  write(project, evidence + "/counterexample.md", "# Counterexample\n");
  write(project, evidence + "/adjudication.md", "## Decision\n**Status**: accepted\n");
  write(project, evidence + "/replay-review.md", "# Replay Review\n\n**Status**: reproduced\n");
  write(project, evidence + "/reproduce.test.js", "// replay fixture\n");
  write(project, "tests/review/reproductions/r2_f001_audit_limit.test.js", "// formal reproduction\n");
  run(project, ["record-finding", "--id", id, "--role", "FUNC", "--original-id", "FA-001",
    "--source", "final-audit", "--audit-attempt", "1", "--severity", "P2", "--decision", "accepted",
    "--reproduced", "true", "--reproduction-status", "reproduced", "--change-origin", "pre-existing"]);
  run(project, ["advance", "--to", "repair"]);
  write(project, evidence + "/implementation-result.md", "# Implementation Result\n\n## RED Phase\nreproduced\n\n## GREEN Phase\nfixed\n");
  write(project, "src/audit-limit.js", "module.exports = value => value.trim();\n");
  write(project, "tests/audit-limit.test.js", "// R2-F001-FUNC\n");
  testPolicyFixtures.git(project, ["add", "src/audit-limit.js", "tests/audit-limit.test.js"]);
  testPolicyFixtures.git(project, ["commit", "-qm", "fix(review): R2-F001-FUNC"]);
  const commit = testPolicyFixtures.git(project, ["rev-parse", "HEAD"]);
  run(project, ["record-implementation", "--id", id, "--status", "fixed", "--commit", commit, "--test", "tests/audit-limit.test.js"]);
  run(project, ["advance", "--to", "verification"]);
  write(project, evidence + "/verification-result.md", "# Verification Result\n\n**Final Verdict**: pass\n");
  const adjacent = [
    "tests/review/verifications/r2_f001_func_adjacent_normal.test.js",
    "tests/review/verifications/r2_f001_func_adjacent_edge.test.js",
  ];
  for (const file of adjacent) write(project, file, 'require("node:test")("adjacent", () => {});\n');
  run(project, ["record-verification", "--id", id, "--status", "pass", ...adjacent.flatMap(file => ["--adjacent-test", file])]);
  run(project, ["advance", "--to", "round_decision"]);
  const beforeAudit = JSON.parse(run(project, ["status", "--json"])).state;
  assert.equal(beforeAudit.rounds_consumed, 2);
  assert.equal(beforeAudit.can_trigger_new_round, false);
  const missingPreflight = run(project, ["advance", "--to", "final_audit"], { expectFail: true });
  assert.match(String(missingPreflight.stderr), /相邻测试.*未通过/);
  run(project, ["advance", "--to", "final_audit"]);
  const afterAudit = JSON.parse(run(project, ["status", "--json"])).state;
  assert.equal(afterAudit.final_audit_attempt, 2);
  assert.equal(afterAudit.rounds_consumed, 2);
  assert.equal(afterAudit.rounds.length, 2);

  const secondAudit = ".review-evidence/round-2/final-audit/attempt-2";
  write(project, secondAudit + "/blind-scan.md", "review_status: complete\nNo new issues.\n");
  testPolicyFixtures.writeAuditEvidence(project, secondAudit);
  run(project, ["record-audit", "--attempt", "2", "--status", "complete", "--new-issues", "0", "--auditor", "auditor-2"]);
  run(project, ["advance", "--to", "report"]);
  run(project, ["finalize", "--status", "incomplete", "--reason", "fixture completed max-rounds re-audit"]);
  run(project, ["validate"]);
});

test("audit reentry at the round limit ignores retired failures and respects current gates", () => {
  const state = {
    final_audit_attempt: 1,
    final_audit: { reentry_after_round: 2, attempts: [{ attempt: 1, round: 2 }] },
    current_round: 2,
    rounds_consumed: 2,
    rounds: [{ round: 2, regression_gate_attempts: [{ status: "fail" }],
      regression_gate: { status: "pass" }, adjacent_batch: { status: "pass" } }],
  };
  const config = { max_rounds: 2 };
  const findings = [{ decision: "accepted" }];
  assert.equal(auditReentryTarget(state, config, findings), "final_audit");
  state.rounds[0].regression_gate = { status: "fail" };
  assert.equal(auditReentryTarget(state, config, findings), "report");
  state.rounds[0].regression_gate = { status: "pass" };
  state.rounds[0].adjacent_batch = { status: "blocked" };
  assert.equal(auditReentryTarget(state, config, findings), "report");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
