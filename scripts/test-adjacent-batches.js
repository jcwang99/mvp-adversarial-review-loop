const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { test } = require("node:test");
const policy = require("./lib/test-policy");
const fixtures = require("./test-policy-fixtures");
const CLI = path.join(__dirname, "reviewctl.js");

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adjacent-batches-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args, "--project", root], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Adjacent Tests");
  write("src.js", "module.exports = n => n;\n");
  git("add", "src.js"); git("commit", "-qm", "baseline");
  cli("init", "--max-rounds", "3", "--user-confirmed");
  fixtures.writeBaseline(root);
  const readState = () => JSON.parse(fs.readFileSync(path.join(root, ".review-evidence/state.json")));
  const readData = () => JSON.parse(fs.readFileSync(path.join(root, ".review-evidence/findings.json")));
  const save = (state, data) => {
    write(".review-evidence/state.json", JSON.stringify(state));
    write(".review-evidence/findings.json", JSON.stringify(data));
    cli("render");
  };
  const state = readState();
  state.current_phase = "round_decision";
  state.current_round = 2;
  state.rounds_consumed = 2;
  state.rounds = [1, 2].map((round) => ({ round, status: "completed", roles: [], regression_gate_attempts: [], raw_candidates: 0, duplicates: 0, screened_out: 0, replay_eligible: 0, new_in_scope_p0p1p2: 0 }));
  const findings = [1, 2].map((round) => {
    const tests = ["normal", "edge"].map((suffix) => `tests/review/verifications/r${round}_f001_func_adjacent_${suffix}.test.js`);
    for (const file of tests) write(file, `const { test } = require('node:test'); const assert = require('node:assert/strict'); test('round ${round}', () => assert.equal(require('../../../src.js')(${round}), ${round}));\n`);
    return { id: `R${round}-F001-FUNC`, decision: "accepted", verification: "pass", adjacent_round: round, adjacent_status: "pass", adjacent_tests: tests, test_files: [] };
  });
  state.adjacent_registry = findings.flatMap((finding) => finding.adjacent_tests.map((file) => ({
    test_path: file, finding_id: finding.id, round: finding.adjacent_round,
  })));
  save(state, { schema_version: 1, findings });
  const plan = (scope) => JSON.parse(cli("adjacent-plan", "--scope", scope));
  let runNumber = 0;
  const execute = (scope) => {
    const selected = plan(scope);
    const out = `.review-evidence/test-run-${++runNumber}`;
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [CLI, "run-adjacent", "--scope", scope, "--out", out], { cwd: root, encoding: "utf8", env });
    assert.ifError(run.error);
    assert.ok(fs.existsSync(path.join(root, out, "runs.json")),
      `run-adjacent did not create a manifest (exit ${run.status})\n${run.stdout}\n${run.stderr}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, out, "runs.json"), "utf8"));
    let testCount = 0, failedCount = 0;
    for (const item of manifest.runs) {
      const output = fs.readFileSync(path.join(root, item.log), "utf8");
      const count = output.match(/^(?:# tests|ℹ tests) (\d+)$/m);
      const failed = output.match(/^(?:# fail|ℹ fail) (\d+)$/m);
      assert.ok(count && failed, `test runner did not report actual test counts: ${output}`);
      testCount += Number(count[1]);
      failedCount += Number(failed[1]);
    }
    return { ...selected, manifest: out + "/runs.json", log: manifest.runs[0]?.log, exit: run.status, testCount, failedCount };
  };
  const record = (run, attempt = 1) => cli("record-final-adjacent-batch", "--attempt", String(attempt), "--status", run.exit ? "fail" : "pass",
    ...(run.manifest ? ["--runs", run.manifest, "--counts", manifestCounts(run.manifest)] : legacyFlags(run)),
    ...(run.exit ? ["--failed-finding", "R1-F001-FUNC"] : []));
  const recordRound = (run) => cli("record-adjacent-batch", "--status", run.exit ? "fail" : "pass",
    ...(run.manifest ? ["--runs", run.manifest, "--counts", manifestCounts(run.manifest)] : legacyFlags(run)),
    ...(run.exit ? ["--failed-finding", "R2-F001-FUNC"] : []));
  const legacyFlags = (run) => ["--command", run.command, "--exit-status", String(run.exit ?? 0),
    "--tree-hash", policy.gitTree(root, "HEAD"), "--tested-commit", git("rev-parse", "HEAD"), "--log", run.log,
    "--test-count", String(run.testCount ?? 1), "--failed-count", String(run.failedCount ?? 0)];
  const manifestCounts = (filename) => JSON.parse(fs.readFileSync(path.join(root, filename), "utf8")).runs.map(item => {
    const output = fs.readFileSync(path.join(root, item.log), "utf8");
    const total = output.match(/^(?:# tests|ℹ tests) (\d+)$/m)?.[1];
    const failed = output.match(/^(?:# fail|ℹ fail) (\d+)$/m)?.[1];
    assert.ok(total !== undefined && failed !== undefined, `test runner did not report actual test counts: ${output}`);
    return `${total}/${failed}`;
  }).join(",");
  const roundErrors = (number) => {
    const state = readState();
    const result = [];
    policy.validateAdjacentBatch(root, state.rounds.find((round) => round.round === number), state, readData(), result);
    return result.join("; ");
  };
  const errors = (attempt = 1) => {
    const result = [];
    policy.validateFinalAdjacentBatch(root, readState(), readData(), result, attempt);
    return result.join("; ");
  };
  // These synthetic batch fixtures have no inbox. The CLI lifecycle suite
  // exercises actual adjudication and accounting before a retry.
  const adjudicate = () => {
    const state = readState();
    const round = state.rounds.at(-1);
    assert.equal(round.gate_failure_pending, true);
    delete round.gate_failure_pending;
    save(state, readData());
  };
  return { root, cli, git, write, readState, readData, save, plan, execute, record, recordRound, errors, roundErrors, adjudicate };
}

test("round plan runs only that round; aggregate detects a regression in an earlier round", (t) => {
  const p = project(t);
  p.write("src.js", "module.exports = n => n === 1 ? 0 : n;\n");
  p.git("add", "src.js"); p.git("commit", "-qm", "round two regression");
  const round = p.execute("round");
  assert.equal(round.exit, 0);
  const aggregate = p.execute("all");
  assert.notEqual(aggregate.exit, 0, `${aggregate.command}\n${fs.readFileSync(path.join(p.root, aggregate.log), "utf8")}`);
  assert.equal(aggregate.test_paths.length, 4);
  p.record(aggregate);
  assert.match(p.errors(), /尚未通过/);
  p.adjudicate();
  p.write("src.js", "module.exports = n => n;\n");
  p.git("add", "src.js"); p.git("commit", "-qm", "repair regression");
  const repaired = p.execute("all");
  assert.equal(repaired.exit, 0);
  p.record(repaired);
  assert.equal(p.errors(), "");
  const archived = fs.readFileSync(path.join(p.root, ".review-evidence/round-2/final-audit/attempt-1/adjacent-batch-attempt-1.md"), "utf8");
  assert.match(archived, /"status": "fail"/);
  assert.equal(fs.existsSync(path.join(p.root, aggregate.log)), true);
  fs.unlinkSync(path.join(p.root, aggregate.log));
  assert.match(p.errors(), /日志.*缺失/);
});

test("legacy inconclusive runs cannot hide a known failure or failure owner", t => {
  const p = project(t);
  const { command } = p.plan("round");
  const log = ".review-evidence/unavailable.log";
  p.write(log, "COMMAND=" + command + "\nEXIT_CODE=1\n");
  const record = (failed, ...extra) => p.cli("record-adjacent-batch", "--status", "inconclusive", "--reason", "runner unavailable",
    "--command", command, "--exit-status", "1", "--tree-hash", policy.gitTree(p.root, "HEAD"),
    "--tested-commit", p.git("rev-parse", "HEAD"), "--log", log, "--test-count", "1", "--failed-count", failed, ...extra);
  assert.throws(() => record("1"), /--status fail/);
  assert.throws(() => record("0", "--failed-finding", "R2-F001-FUNC"), /--status fail/);
  assert.ok(!p.readState().rounds[1].adjacent_batch);
  record("0");
  assert.equal(p.roundErrors(2), "");
});

test("an exhausted audit validates the preflight against its own commit and selection", t => {
  const p = project(t);
  const run = p.execute("all");
  p.record(run);
  const state = p.readState();
  const data = p.readData();
  state.current_phase = "report";
  state.final_audit_attempt = 1;
  state.final_audit.started_paths = run.test_paths;
  state.final_audit.started_head = p.git("rev-parse", "HEAD");
  const audit = { attempt: 1, round: 2, full_evidence: { tested_commit: state.final_audit.started_head } };
  state.final_audit.attempts = [audit];
  data.findings.push({ source: "final-audit", audit_attempt: 1, decision: "accepted" });
  state.adjacent_registry.push({ test_path: "tests/review/verifications/r2_f002_new_adjacent.test.js", round: 2, finding_id: "R2-F002-FUNC" });
  p.git("commit", "--allow-empty", "-qm", "post-audit fix");
  const errors = [];
  policy.validateFinalAdjacentBatch(p.root, state, data, errors, 1);
  assert.deepEqual(errors, []);
  state.final_audit.started_head = p.git("rev-parse", "HEAD");
  policy.validateFinalAdjacentBatch(p.root, state, data, errors, 1);
  assert.match(errors.join(" "), /审计提交/);
});

test("aggregate evidence rejects stale HEAD, changed tests, mismatched command and missing audit attempt", (t) => {
  const p = project(t);
  const run = p.execute("all");
  const oldHead = p.git("rev-parse", "HEAD");
  p.record(run);
  assert.equal(p.errors(), "");
  assert.match(p.errors(2), /缺少终审前/);
  p.write(run.test_paths[0], "// changed after execution\n");
  assert.match(p.errors(), /hash 不匹配/);
  p.git("commit", "--allow-empty", "-qm", "new HEAD with same tree");
  assert.match(p.errors(), /已过期/);
  assert.throws(() => p.record(run, 1, oldHead), /范围、轮次、attempt、HEAD/);
  const forged = ".review-evidence/forged-runs.json";
  const manifest = JSON.parse(fs.readFileSync(path.join(p.root, run.manifest), "utf8"));
  manifest.runs[0].command += " unrelated.test.js";
  p.write(forged, JSON.stringify(manifest));
  assert.throws(() => p.record({ ...run, manifest: forged }), /运行回执/);
});

for (const scope of ["round", "all"]) {
  test("a retry interrupted after replacing the " + scope + " report may resume only with the same evidence", t => {
    const p = project(t);
    const record = scope === "all" ? p.record : p.recordRound;
    const errors = scope === "all" ? p.errors : () => p.roundErrors(2);
    const first = p.execute(scope);
    record(first);
    const before = p.readState(), data = p.readData();
    const second = p.execute(scope);
    record(second);
    p.save(before, data); // Report replaced, state not yet persisted.
    assert.throws(() => record(first), /独立运行|不一致/);
    assert.throws(() => record(p.execute(scope)), /独立运行|不一致/);
    record(second);
    assert.equal(errors(), "");
    assert.throws(() => record(first), /独立运行/);
    assert.throws(() => record(second), /独立运行/);
  });

  test("interrupted " + scope + " archive resumes once without reusing any run", t => {
    const p = project(t);
    const final = scope === "all";
    const record = final ? p.record : p.recordRound;
    const errors = final ? p.errors : () => p.roundErrors(2);
    const block = () => p.cli(...(final ? ["record-final-adjacent-batch", "--attempt", "1"] : ["record-adjacent-batch"]),
      "--status", "blocked", "--reason", "offline");
    const dir = ".review-evidence/round-2/" + (final ? "final-audit/attempt-1/" : "");
    const report = () => fs.readFileSync(path.join(p.root, dir, "adjacent-batch.md"));
    const archive = n => dir + "adjacent-batch-attempt-" + n + ".md";
    block();
    const other = report();
    const first = p.execute(scope);
    record(first);
    const original = report();
    // The previous round may still have a report for the same audit attempt.
    const old = archive(1).replace("round-2/", "round-1/");
    p.write(old, original);
    p.write(old.replace("-attempt-1.md", ".md"), original);
    assert.match(errors(), /独立运行/);
    fs.unlinkSync(path.join(p.root, old));
    // Order by numeric suffix even when previously archived numbers have gaps.
    p.write(archive(9), original);
    p.write(archive(10), other);
    assert.match(errors(), /独立运行/);
    p.write(archive(9), other);
    p.write(archive(10), Buffer.concat([original, Buffer.from("changed\n")]));
    assert.match(errors(), /独立运行/);
    // Simulate interruption just after the archive copy, before report replacement.
    p.write(archive(10), original);
    assert.equal(errors(), "");
    assert.throws(() => record(first), /独立运行/);
    record(p.execute(scope));
    assert.equal(errors(), "");
    assert.deepEqual(fs.readFileSync(path.join(p.root, archive(10))), original);
    assert.equal(fs.existsSync(path.join(p.root, archive(11))), false);
    assert.throws(() => record(first), /独立运行/);
    const next = report();
    block();
    assert.deepEqual(fs.readFileSync(path.join(p.root, archive(11))), next);
  });

  test("archived " + scope + " pass cannot replace a failure by path or copied run ID", t => {
    const p = project(t);
    const record = scope === "all" ? p.record : p.recordRound;
    const plan = p.plan(scope);
    const first = p.execute(scope);
    record(first);
    const copy = ".review-evidence/copy.log";
    fs.copyFileSync(path.join(p.root, first.log), path.join(p.root, copy));
    const copiedManifest = ".review-evidence/copied-runs.json";
    const copiedValue = JSON.parse(fs.readFileSync(path.join(p.root, first.manifest), "utf8"));
    copiedValue.runs[0].log = copy;
    p.write(copiedManifest, JSON.stringify(copiedValue));
    const file = plan.test_paths[0];
    const original = fs.readFileSync(path.join(p.root, file), "utf8");
    p.write(file, "require('node:test')('changed', () => require('node:assert').fail());\n");
    const failed = p.execute(scope);
    assert.equal(failed.failedCount, 1);
    record(failed);
    const before = p.readState();
    assert.throws(() => record(first), /测试哈希|范围.*tree 或测试哈希/);
    assert.throws(() => record({ ...first, manifest: copiedManifest }), /运行回执/);
    assert.deepEqual(p.readState(), before);
    p.write(file, original);
    p.adjudicate();
    const retry = p.execute(scope);
    record(retry);
    assert.equal(scope === "all" ? p.errors() : p.roundErrors(2), "");
  });

  test("adjacent " + scope + " pass cannot use a hand-written report or log", (t) => {
    const p = project(t);
    const plan = p.plan(scope);
    const report = ".review-evidence/round-2/" + (scope === "all" ? "final-audit/attempt-1/" : "") + "adjacent-batch.md";
    const record = scope === "all" ? p.record : p.recordRound;
    const run = { ...plan, log: report, exit: 0, testCount: plan.test_paths.length, failedCount: 0 };
    assert.throws(() => p.cli("run-logged", "--log", report, "--command", "node --version"), /--log.*adjacent-batch/);
    assert.equal(fs.existsSync(path.join(p.root, report)), false);
    const raw = "COMMAND=" + plan.command + "\nEXIT_CODE=0\n";
    p.write(report, raw);
    const before = p.readState();
    assert.throws(() => record(run), /通过的相邻批测必须使用 run-adjacent/);
    assert.deepEqual(p.readState(), before);
    assert.equal(fs.readFileSync(path.join(p.root, report), "utf8"), raw);
    assert.equal(scope === "all" ? p.readState().final_audit.preflight_batches.length : p.readState().rounds[1].adjacent_batch, scope === "all" ? 0 : undefined);
  });
}

test("the history index distinguishes independent files, hard links and copied run IDs", t => {
  const p = project(t);
  const left = ".review-evidence/left.log";
  const right = ".review-evidence/right.log";
  const check = () => {
    const errors = [];
    policy.validateAdjacentHistory(p.root, {
      rounds: [{ round: 1, adjacent_batch: { log: left, log_sha256: policy.sha256File(path.join(p.root, left)) } }],
      final_audit: { preflight_batches: [{ attempt: 1, log: right, log_sha256: policy.sha256File(path.join(p.root, right)) }] },
    }, errors);
    return errors.join("\n");
  };
  p.write(left, "COMMAND=node --test\nEXIT_CODE=0\n");
  const src = path.join(p.root, left);
  const dst = path.join(p.root, right);
  fs.linkSync(src, dst);
  assert.match(check(), /独立运行/);
  fs.unlinkSync(dst);
  fs.copyFileSync(src, dst);
  assert.equal(check(), "");
  const id = "1".repeat(32);
  p.write(left, `COMMAND=node --test\nREVIEWCTL_BEGIN=${id}\nEXIT_CODE=0\nREVIEWCTL_END=${id}\n`);
  fs.copyFileSync(src, dst);
  assert.match(check(), /独立运行/);
});

test("aggregate retries remember earlier rounds and allow identical independent unmarked logs", t => {
  const p = project(t);
  const plan = p.plan("all");
  p.record(p.execute("all"));
  const state = p.readState();
  state.current_round = state.rounds_consumed = 3;
  state.rounds.push({ ...state.rounds[1], round: 3 });
  p.save(state, p.readData());
  const testPath = plan.test_paths[0];
  const original = fs.readFileSync(path.join(p.root, testPath), "utf8");
  p.write(testPath, "require('node:test')('failure', () => require('node:assert').fail());\n");
  const failed = p.execute("all");
  assert.equal(failed.exit, 1);
  p.record(failed);
  assert.throws(() => p.record(failed), /清单早于上次未通过的门禁/);
  p.write(testPath, original);
  p.adjudicate();
  p.record(p.execute("all"));
  assert.equal(p.errors(), "");
});

test("log command matching is exact and replays preserve the prior log", (t) => {
  const p = project(t);
  const run = p.execute("all");
  const original = fs.readFileSync(path.join(p.root, run.log), "utf8");
  p.write(run.log, original.replace(`COMMAND=${run.command}\n`, `COMMAND=${run.command} extra.test.js\n`));
  assert.throws(() => p.record(run), /COMMAND/);
  p.write(run.log, original);
  p.record(run);
  assert.throws(() => p.record(run), /新的 --log/);
  p.write(run.log, original + "changed\n");
  assert.match(p.errors(), /日志哈希/);
});

test("verified promotion excludes only its original test from aggregate, retaining historical evidence", (t) => {
  const p = project(t);
  const testPath = p.plan("all").test_paths[0];
  const state = p.readState();
  state.current_round = 1;
  p.save(state, p.readData());
  const round = p.execute("round");
  p.recordRound(round);
  const updatedState = p.readState();
  updatedState.current_round = 2;
  p.save(updatedState, p.readData());
  p.write("tests/formal.test.js", "const {test}=require('node:test'); const assert=require('node:assert/strict'); test('regression',()=>assert.equal(require('../src.js')(1),1));\n");
  p.git("add", "tests/formal.test.js"); p.git("commit", "-qm", "formal regression");
  const data = p.readData();
  data.findings[1].test_files = ["tests/formal.test.js"];
  p.save(p.readState(), data);
  p.cli("promote-adjacent-test", "--test", testPath, "--finding", "R2-F001-FUNC", "--formal-test", "tests/formal.test.js", "--reason", "The formal test retains the n=1 regression assertion");
  const planned = p.plan("all");
  assert.equal(planned.test_paths.length, 3);
  assert.equal(planned.test_paths.includes(testPath), false);
  assert.equal(fs.existsSync(path.join(p.root, testPath)), true);
  const promotionErrors = [];
  policy.validateAdjacentPromotions(p.root, p.readState(), p.readData(), promotionErrors);
  assert.deepEqual(promotionErrors, []);
  p.record(p.execute("all"));
  assert.equal(p.errors(), "");
  assert.throws(() => p.cli("promote-adjacent-test", "--test", testPath, "--finding", "R2-F001-FUNC", "--formal-test", "tests/formal.test.js", "--reason", "again"), /已经升级/);
  const originalFormal = fs.readFileSync(path.join(p.root, "tests/formal.test.js"), "utf8");
  p.write("tests/formal.test.js", "require('node:test')('regression', () => {});\n");
  assert.ok(p.plan("all").test_paths.includes(testPath));
  p.git("add", "tests/formal.test.js"); p.git("commit", "-qm", "drop formal assertion");
  assert.ok(p.plan("all").test_paths.includes(testPath));
  assert.match(p.errors(), /test_paths/);
  // An already started audit must still check its original selection, even on failure.
  const archived = p.readState();
  archived.current_phase = "final_audit";
  archived.final_audit_attempt = 1;
  archived.final_audit.started_head = archived.final_audit.preflight_batches[0].tested_commit;
  archived.final_audit.started_paths = planned.test_paths;
  archived.final_audit.attempts = [{ attempt: 1, round: 2, status: "failed" }];
  const errors = [];
  policy.validateFinalAdjacentBatch(p.root, archived, data, errors, 1);
  assert.deepEqual(errors, []);
  archived.final_audit.preflight_batches = [];
  policy.validateFinalAdjacentBatch(p.root, archived, data, errors, 1);
  assert.match(errors.join(" "), /缺少终审前/);
  archived.final_audit.started_paths = [];
  const empty = [];
  policy.validateFinalAdjacentBatch(p.root, archived, data, empty, 1);
  assert.deepEqual(empty, []);
  p.record(p.execute("all"));
  assert.equal(p.errors(), "");
  assert.equal(p.readState().adjacent_promotions.length, 1);
  p.write("tests/formal.test.js", originalFormal);
  assert.ok(p.plan("all").test_paths.includes(testPath));
  p.git("add", "tests/formal.test.js"); p.git("commit", "-qm", "restore formal assertion");
  assert.equal(p.plan("all").test_paths.includes(testPath), false);
});

test("a prior deferred finding is batched in its verification round", (t) => {
  const p = project(t);
  const data = p.readData();
  const state = p.readState();
  data.findings[0].adjacent_round = 2;
  for (const entry of state.adjacent_registry) if (entry.finding_id === data.findings[0].id) entry.round = 2;
  p.save(state, data);
  assert.equal(p.plan("round").test_paths.length, 4);
});

test("re-adjudication cannot erase previously registered adjacent tests", (t) => {
  const p = project(t);
  const state = p.readState();
  const data = p.readData();
  data.findings[0].verification = "pending";
  data.findings[0].adjacent_tests = [];
  p.save(state, data);
  assert.equal(p.plan("all").test_paths.length, 4);
  assert.equal(p.plan("round").test_paths.length, 2);
});

test("planning and both batch records reject a replaced test before hashing", t => {
  const p = project(t);
  const round = p.execute("round");
  const aggregate = p.execute("all");
  const file = path.join(p.root, round.test_paths[0]);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => p.plan("round"), /普通文件/);
  assert.throws(() => p.recordRound(round), /普通文件/);
  assert.throws(() => p.record(aggregate), /普通文件/);
});

test("baseline rejects a directory-only command without exact path substitution", (t) => {
  const p = project(t);
  const file = path.join(p.root, ".review-evidence/baseline.md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("node --test {test_paths}", "node --test tests/review/verifications"));
  assert.throws(() => p.cli("adjacent-plan", "--scope", "all"), /test_paths/);
});

test("pytest parameterized node IDs are commands while template placeholders are rejected", t => {
  const p = project(t);
  const file = ".review-evidence/baseline.md";
  const baseline = fs.readFileSync(path.join(p.root, file), "utf8").replace("Tiering mode: default", "Tiering mode: progressive");
  const command = "python -m pytest -q test_calc.py::test_calc[1]";
  const selected = baseline.replace("Focused test command: node --test", "Focused test command: " + command)
    .replace("Impacted test command: node --test", "Impacted test command: " + command)
    .replace("Fast test command: node --test --test-name-pattern=fast", "Fast test command: " + command)
    .replace("Full test command: node --test", "Full test command: " + command + " test_more.py");
  p.write(file, selected);
  p.write(".review-evidence/baseline-full.log", "COMMAND=" + command + " test_more.py\nEXIT_CODE=0\n");
  assert.deepEqual(policy.parseBaselinePolicy(p.root).errors, []);
  for (const placeholder of ["[反例/单模块]", "pytest [path]", "pytest --rootdir=[path]", "pytest <path>", "TODO"]) {
    p.write(file, selected.replace(command, placeholder));
    assert.match(policy.parseBaselinePolicy(p.root).errors.join(), /Focused test command/);
  }
});

test("Cargo requires explicit target selectors or a path-aware runner", (t) => {
  const p = project(t);
  const file = path.join(p.root, ".review-evidence/baseline.md");
  const baseline = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, baseline.replace("node --test {test_paths}", "cargo test --features review --test {test_paths}"));
  assert.throws(() => p.plan("all"), /cargo.*--test.*目标名/i);
  fs.writeFileSync(file, baseline.replace("node --test {test_paths}", "cargo test {test_stems}") + "- Adjacent selector flag: --test\n");
  const parsed = policy.parseBaselinePolicy(p.root);
  assert.deepEqual(parsed.errors, []);
  const targets = ["r2_f001_case_adjacent_a", "r2_f001_case_adjacent_b"];
  assert.equal(policy.expandAdjacentCommand(parsed.policy, targets.map(name => "tests/review/verifications/" + name + ".rs")),
    "cargo test --test " + targets.join(" --test "));
  fs.writeFileSync(file, baseline.replace("node --test {test_paths}", "node run-adjacent.js {test_paths}"));
  const plan = p.plan("all");
  assert.equal(plan.command, "node run-adjacent.js " + plan.test_paths.join(" "));
});

function mixedProject(t) {
  const p = project(t);
  const state = p.readState();
  const data = p.readData();
  const tests = ["a_adjacent.rs", "b_adjacent.spec.ts", "c_adjacent_test.java"].map(
    name => "tests/review/verifications/r2_f001_" + name);
  for (const file of tests) p.write(file, "fixture\n");
  data.findings[1].adjacent_tests = tests;
  state.adjacent_registry = state.adjacent_registry.filter(entry => entry.round === 1);
  for (const file of tests) state.adjacent_registry.push({ test_path: file, finding_id: data.findings[1].id, round: 2 });
  p.save(state, data);
  const file = ".review-evidence/baseline.md";
  const baseline = fs.readFileSync(path.join(p.root, file), "utf8");
  const config = [
    "- Adjacent test command .rs: node .review-evidence/adapter.js rust {test_stems}",
    "- Adjacent selector flag .rs: --test",
    "- Adjacent test command .ts: node .review-evidence/adapter.js unexpected {test_paths}",
    "- Adjacent test command .spec.ts: node .review-evidence/adapter.js ts {test_paths}",
    "- Adjacent test command .java: node .review-evidence/adapter.js java {test_paths}",
  ];
  p.write(file, baseline + config.join("\r\n") + "\r\n");
  p.write(".review-evidence/adapter.js", `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const [kind, ...args] = process.argv.slice(2);
    const expected = ${JSON.stringify(tests)}[["rust", "ts", "java"].indexOf(kind)];
    assert.deepEqual(args, kind === "rust" ? ["--test", require("node:path").parse(expected).name] : [expected]);
    assert.equal(fs.readFileSync(expected, "utf8").trim(), "fixture");
    console.log("checked", expected);
  `);
  return { ...p, tests, file, baseline, config };
}

test("mixed plans route every path exactly once, prefer longest suffix and reject missing or duplicate routes", t => {
  const p = mixedProject(t);
  const only = p.baseline.replace("- Adjacent test command: node --test {test_paths}", "");
  p.write(p.file, only + p.config.join("\n"));
  assert.throws(() => p.plan("all"), /未配置匹配/);
  const plan = p.plan("round");
  assert.equal(plan.command, null);
  assert.deepEqual(plan.groups.flatMap(group => group.test_paths), p.tests);
  assert.match(plan.groups[1].command, /adapter\.js ts /);
  p.write(p.file, only + p.config.concat(p.config[0]).join("\n"));
  assert.throws(() => p.plan("round"), /重复定义/);
  const cargo = only + "- Adjacent test command: cargo test {test_stems}\n- Adjacent selector flag: --test\n";
  p.write(p.file, cargo);
  assert.throws(() => p.plan("round"), /Rust/);
  p.write(p.file, cargo + p.config.slice(2).join("\n"));
  assert.equal(p.plan("round").groups[0].command, "cargo test --test r2_f001_a_adjacent");
});

test("grouped round and audit runs bind selectors, per-run counts, original logs and snapshot", t => {
  const p = mixedProject(t);
  const out = ".review-evidence/round-2/mixed";
  const manifest = out + "/runs.json";
  const record = (counts, file = manifest) => p.cli("record-adjacent-batch", "--status", "pass", "--runs", file, "--counts", counts);
  assert.throws(() => p.cli("run-adjacent", "--out", "../outside"), /--out/);
  p.cli("run-adjacent", "--scope", "round", "--out", out);
  const result = JSON.parse(fs.readFileSync(path.join(p.root, manifest)));
  assert.deepEqual(result.runs.map(run => run.exit_status), [0, 0, 0]);
  assert.throws(() => p.cli("run-adjacent", "--out", out), /EEXIST/);
  assert.throws(() => record("3/0"), /--counts/);
  assert.throws(() => record("2/0,0/0,1/0"), /覆盖全部/);
  const partial = out + "/partial.json";
  p.write(partial, JSON.stringify({ ...result, runs: result.runs.slice(0, 2) }));
  assert.throws(() => record("1/0,1/0", partial), /运行回执/);
  const errors = [];
  policy.validateBatchPlan(policy.parseBaselinePolicy(p.root).policy, p.tests, { runs: result.runs.slice(0, 2) }, "mixed", errors);
  assert.match(errors.join(), /精确运行/);
  p.write(p.tests[0], "edited\n");
  assert.throws(() => record("1/0,1/0,1/0"), /测试哈希/);
  p.write(p.tests[0], "fixture\n");
  record("1/0,1/0,1/0");
  assert.equal(p.roundErrors(2), "");
  assert.throws(() => record("1/0,1/0,1/0"), /独立运行/);
  const final = (file) => p.cli("record-final-adjacent-batch", "--attempt", "1", "--status", "pass",
    "--runs", file, "--counts", "2/0,1/0,1/0,1/0");
  assert.throws(() => final(manifest), /范围/);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  execFileSync(process.execPath, [CLI, "run-adjacent", "--scope", "all", "--out", out + "-all"], { cwd: p.root, env });
  final(out + "-all/runs.json");
  assert.equal(p.errors(), "");
  const report = ".review-evidence/round-2/adjacent-batch.md";
  const original = fs.readFileSync(path.join(p.root, report), "utf8");
  const blocked = () => p.cli("record-adjacent-batch", "--status", "blocked", "--reason", "offline");
  p.write(report, original.replace('"status": "pass"', '"status": "fail"'));
  assert.throws(blocked, /state.json.*不一致/);
  p.write(report, original);
  const pristine = fs.readFileSync(path.join(p.root, result.runs[1].log));
  p.write(result.runs[1].log, "changed\n");
  assert.match(p.roundErrors(2), /日志哈希/);
  assert.throws(blocked, /保留上次/);
  p.write(result.runs[1].log, pristine);
  p.write(".review-evidence/round-2/adjacent-batch-attempt-1.md", original);
  assert.throws(() => record("1/0,1/0,1/0"), /独立运行/);
  blocked();
  assert.equal(fs.existsSync(path.join(p.root, ".review-evidence/round-2/adjacent-batch-attempt-2.md")), false);
  assert.equal(p.roundErrors(2), "");
  p.write(result.runs[1].log, "damaged archive\n");
  assert.match(p.errors(), /日志哈希/);
});

test("a passing receipt is rejected while tracked source changed after its run", t => {
  const p = project(t);
  const run = p.execute("round");
  assert.equal(run.exit, 0);
  const original = fs.readFileSync(path.join(p.root, "src.js"));
  p.write("src.js", "module.exports = n => n + 1;\n");
  assert.throws(() => p.recordRound(run), error => /工作区必须保持干净/.test(String(error.stderr)));
  assert.equal(p.readState().rounds[1].adjacent_batch, undefined);
  fs.writeFileSync(path.join(p.root, "src.js"), original);
  p.recordRound(run);
  assert.equal(p.roundErrors(2), "");
});

test("executed batches reject forged manual logs for both round and audit scopes", t => {
  const p = mixedProject(t);
  const plan = p.plan("round");
  const log = ".review-evidence/forged.log";
  p.write(log, `COMMAND=${plan.groups[0].command}\nEXIT_CODE=0\n`);
  const flags = ["--status", "pass", "--command", plan.groups[0].command, "--exit-status", "0", "--tree-hash", p.git("rev-parse", "HEAD^{tree}"),
    "--tested-commit", p.git("rev-parse", "HEAD"), "--log", log, "--test-count", "1", "--failed-count", "0"];
  assert.throws(() => p.cli("record-adjacent-batch", ...flags), /必须使用 run-adjacent.*runs\.json/);
  assert.throws(() => p.cli("record-final-adjacent-batch", "--attempt", "1", ...flags), /必须使用 run-adjacent.*runs\.json/);
  assert.equal(p.readState().rounds[1].adjacent_batch, undefined);
  assert.deepEqual(p.readState().final_audit.preflight_batches, []);
});

test("an unregistered old manifest cannot replace a later failure after adjudication", t => {
  const p = mixedProject(t);
  const early = ".review-evidence/early";
  const late = ".review-evidence/late";
  const adapter = path.join(p.root, ".review-evidence/adapter.js");
  fs.appendFileSync(adapter, "\nif (kind === 'ts' && fs.existsSync('.review-evidence/fail')) process.exit(1);\n");
  const record = (dir, status, counts, ...more) => p.cli("record-adjacent-batch", "--runs", dir + "/runs.json",
    "--status", status, "--counts", counts, ...more);
  p.cli("run-adjacent", "--out", early);
  p.write(".review-evidence/fail", "1");
  assert.throws(() => p.cli("run-adjacent", "--out", late), error => error.status === 1);
  record(late, "fail", "1/0,1/1,1/0", "--failed-finding", "R2-F001-FUNC");
  p.adjudicate();
  assert.throws(() => record(early, "pass", "1/0,1/0,1/0"), /门禁/);
  fs.unlinkSync(path.join(p.root, ".review-evidence/fail"));
  p.cli("run-adjacent", "--out", late + "-retry");
  record(late + "-retry", "pass", "1/0,1/0,1/0");
  assert.equal(p.roundErrors(2), "");
});

test("an interrupted single group cannot be submitted as a standalone legacy command", t => {
  const p = project(t);
  const file = ".review-evidence/baseline.md";
  p.write(file, fs.readFileSync(path.join(p.root, file), "utf8").replace("node --test {test_paths}", "node .review-evidence/runner.js {test_paths}"));
  p.write(".review-evidence/runner.js", "require('node:fs').writeFileSync('generated.txt','generated');\n");
  const out = ".review-evidence/single";
  assert.throws(() => p.cli("run-adjacent", "--out", out), /干净的工作区/);
  fs.unlinkSync(path.join(p.root, "generated.txt"));
  const log = ".review-evidence/copied.log";
  fs.copyFileSync(path.join(p.root, out, "group-1.log"), path.join(p.root, log));
  assert.throws(() => p.recordRound({ ...p.plan("round"), log, testCount: 2 }), /--runs/);
  assert.ok(!p.readState().rounds[1].adjacent_batch);
});

test("a dirty checkout interrupts a plan but preserves completed failures for adjudication only", t => {
  const p = mixedProject(t);
  p.write(p.tests[0], "bad fixture\n");
  fs.appendFileSync(path.join(p.root, ".review-evidence/adapter.js"), "\nif (kind === 'ts') fs.writeFileSync('generated.txt', 'build output');\n");
  const out = ".review-evidence/interrupted";
  assert.throws(() => p.cli("run-adjacent", "--out", out), /干净的工作区/);
  const manifest = out + "/runs.json";
  const partial = JSON.parse(fs.readFileSync(path.join(p.root, manifest)));
  assert.match(partial.interruption, /干净的工作区/);
  assert.deepEqual(partial.runs.map(run => run.exit_status), [1, 0]);
  fs.unlinkSync(path.join(p.root, "generated.txt"));
  const record = (status, ...extra) => p.cli("record-adjacent-batch", "--runs", manifest, "--counts", "1/1,1/0",
    "--status", status, "--failed-finding", "R2-F001-FUNC", ...extra);
  for (const status of ["pass", "inconclusive"]) assert.throws(() => record(status, "--reason", "dirty"), /中断/);
  assert.throws(() => record("fail"), /--reason/);
  record("fail", "--reason", "TS wrote a generated file");
  const round = p.readState().rounds[1];
  assert.equal(round.gate_failure_pending, true);
  assert.equal(round.adjacent_batch.interruption, partial.interruption);
  assert.deepEqual(round.adjacent_batch.test_paths, p.tests);
  assert.equal(p.roundErrors(2), "");
});

test("an interrupted plan cannot be registered as passing even when every runner exited zero", t => {
  const p = mixedProject(t);
  fs.appendFileSync(path.join(p.root, ".review-evidence/adapter.js"), "\nif (kind === 'java') fs.writeFileSync('generated.txt', 'build output');\n");
  const out = ".review-evidence/interrupted";
  assert.throws(() => p.cli("run-adjacent", "--out", out), /干净的工作区/);
  fs.unlinkSync(path.join(p.root, "generated.txt"));
  assert.throws(() => p.cli("record-adjacent-batch", "--runs", out + "/runs.json", "--counts", "1/0,1/0,1/0",
    "--status", "pass"), /中断/);
  assert.ok(!p.readState().rounds[1].adjacent_batch);
});

test("a failing first runner cannot be masked by later passes, and pending failures cannot become blocked", t => {
  const p = mixedProject(t);
  p.write(p.tests[0], "bad fixture\n");
  const out = ".review-evidence/mixed-fail";
  assert.throws(() => p.cli("run-adjacent", "--out", out), error => error.status === 1 && /EXIT_CODE=1/.test(error.stdout));
  const runs = out + "/runs.json";
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.root, runs))).runs.map(r => r.exit_status), [1, 0, 0]);
  const record = (...args) => p.cli("record-adjacent-batch", "--runs", runs, ...args);
  assert.throws(() => record("--status", "pass", "--counts", "1/0,1/0,1/0"), /退出码/);
  assert.throws(() => record("--status", "fail", "--counts", "1/1,1/0,1/0", "--failed-finding", "R1-F001-FUNC"), /failed-finding/);
  record("--status", "fail", "--counts", "1/1,1/0,1/0", "--failed-finding", "R2-F001-FUNC");
  assert.equal(p.roundErrors(2), "");
  assert.throws(() => p.cli("record-adjacent-batch", "--status", "blocked", "--reason", "offline"), /adjudication/);
});

for (const scope of ["round", "all"]) {
  test("a real failure and a runner outage in the same " + scope + " batch must go to adjudication", t => {
    const p = mixedProject(t);
    p.write(p.tests[0], "bad fixture\n");
    fs.appendFileSync(path.join(p.root, ".review-evidence/adapter.js"), "\nif (kind === 'java') process.exit(2);\n");
    const out = ".review-evidence/combined";
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [CLI, "run-adjacent", "--scope", scope, "--out", out], { cwd: p.root, env });
    assert.equal(result.status, 1);
    const final = scope === "all";
    const runs = out + "/runs.json";
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.root, runs))).runs.slice(-3).map(r => r.exit_status), [1, 0, 2]);
    const record = (...flags) => p.cli(...(final ? ["record-final-adjacent-batch", "--attempt", "1"] : ["record-adjacent-batch"]),
      "--runs", runs, "--counts", (final ? "2/0," : "") + "1/1,1/0,0/0", "--failed-finding", "R2-F001-FUNC", ...flags);
    assert.throws(() => record("--status", "fail"), /--reason/);
    assert.throws(() => record("--status", "inconclusive", "--reason", "offline"), /status/);
    record("--status", "fail", "--reason", "JVM unavailable");
    assert.equal(p.readState().rounds[1].gate_failure_pending, true);
    if (final) assert.match(p.errors(), /尚未通过（fail）/);
    else assert.equal(p.roundErrors(2), "");
  });
}

test("project selectors use one flag per stem and reject collisions and unsafe layouts", (t) => {
  const p = project(t);
  const file = path.join(p.root, ".review-evidence/baseline.md");
  const baseline = fs.readFileSync(file, "utf8");
  const set = value => fs.writeFileSync(file, baseline + value + "\n");
  for (const dir of ["../other", ".", "/", "src/./x", "a//b", "a & b", ".git/internal", ".review-evidence", "--list"]) {
    set("- Review test root: " + dir);
    assert.throws(() => p.plan("all"), /Review test root/);
  }
  for (const pattern of ["", "*", "{name}", "{name}.py, ", "../{name}.py", "{name}{name}.py"]) {
    set("- Test file patterns: " + pattern);
    assert.throws(() => p.plan("all"), /Test file patterns/);
  }
  set("- Adjacent selector flag: --test --extra");
  assert.throws(() => p.plan("all"), /Adjacent selector flag/);
  fs.writeFileSync(file, baseline.replace("node --test {test_paths}", "node runner.js {test_stems}") +
    "- Adjacent selector flag: --select\n");
  p.write("runner.js", "const assert = require('node:assert/strict');\n" +
    "const { spawnSync } = require('node:child_process');\n" +
    "const expected = " + JSON.stringify(["--select", "r2_f001_func_adjacent_edge.test", "--select", "r2_f001_func_adjacent_normal.test"]) + ";\n" +
    "assert.deepEqual(process.argv.slice(2), expected);\n" +
    "const files = process.argv.slice(3).map(stem => 'tests/review/verifications/' + stem + '.js');\n" +
    "const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });\n" +
    "process.exit(result.status ?? 1);\n");
  p.git("add", "runner.js"); p.git("commit", "-qm", "configure fixture runner");
  const plan = p.plan("round");
  const run = p.execute("round");
  assert.equal(run.exit, 0);
  p.recordRound(run);
    assert.equal(p.roundErrors(2), "");
  const parsed = policy.parseBaselinePolicy(p.root).policy;
  const first = plan.test_paths[0];
  assert.throws(() => policy.expandAdjacentCommand(parsed, [first, first.replace(".js", ".ts")]), /重复/);
});

test("baseline rejects extra paths and shell failure suppression after the placeholder", (t) => {
  const p = project(t);
  const file = path.join(p.root, ".review-evidence/baseline.md");
  const baseline = fs.readFileSync(file, "utf8");
  for (const command of ["node --test {test_paths} tests/extra.test.js", "node --test {test_paths} || true", "node --test tests/review/verifications {test_paths}", "node --test # {test_paths}", "node --test{test_paths}"]) {
    fs.writeFileSync(file, baseline.replace("node --test {test_paths}", command));
    assert.throws(() => p.cli("adjacent-plan", "--scope", "all"), /Adjacent test command/);
  }
});

test("round count follows the registered paths when a finding supplies one test and a reason", (t) => {
  const p = project(t);
  const state = p.readState();
  const data = p.readData();
  const finding = data.findings[1];
  const file = finding.adjacent_tests[0];
  const dir = ".review-evidence/round-2/" + finding.id;
  const formal = "tests/formal.test.js";
  p.write(formal, "require('node:test')('regression', () => {});\n");
  p.git("add", formal); p.git("commit", "-qm", "formal regression");
  Object.assign(finding, { severity: "P2", evidence_dir: dir, verification: "pending", implementation_status: "already_fixed",
    commit: p.git("rev-parse", "HEAD"), test_files: [formal], adjacent_tests: [] });
  state.current_phase = "verification";
  state.active_finding = finding.id;
  state.adjacent_registry = state.adjacent_registry.filter((entry) => entry.finding_id !== finding.id);
  p.save(state, data);
  p.write(dir + "/verification-result.md", "# Verification\n\n**Final Verdict**: pass\n");
  fixtures.writeVerificationEvidence(p.root, dir, finding);
  p.cli("record-verification", "--id", finding.id, "--status", "pass", "--adjacent-test", file,
    "--adjacent-reason", "Only one independently executable boundary case is available");
  const decision = p.readState();
  decision.current_phase = "round_decision";
  p.save(decision, p.readData());
  const run = p.execute("round");
  assert.equal(run.exit, 0);
  assert.equal(run.testCount, 1);
  p.recordRound(run);
  assert.equal(p.roundErrors(2), "");
  p.git("commit", "--allow-empty", "-qm", "next HEAD");
  assert.match(p.roundErrors(2), /HEAD/);
  const next = p.readState();
  next.current_round = 3;
  next.current_phase = "review";
  p.save(next, p.readData());
  assert.equal(p.roundErrors(2), "");
});

test("a batch log describes one command and its actual exit status", (t) => {
  const p = project(t);
  const run = p.execute("all");
  const original = fs.readFileSync(path.join(p.root, run.log), "utf8");
  for (const marker of ["EXIT_CODE=1", "COMMAND=node --test unrelated.test.js"]) {
    p.write(run.log, original + marker + "\n");
    assert.throws(() => p.record(run), /COMMAND|EXIT_CODE|日志哈希/);
  }
  p.write(run.log, original.replace("EXIT_CODE=0", "EXIT_CODE=2"));
  assert.throws(() => p.record(run), /日志哈希|EXIT_CODE/);
});

test("round full evidence rejects a fast command log before the result can be reused", (t) => {
  const p = project(t);
  const baselinePath = path.join(p.root, ".review-evidence/baseline.md");
  fs.writeFileSync(baselinePath, fs.readFileSync(baselinePath, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const suite = fixtures.fullSuite(p.root, ".review-evidence/round-2", policy.gitTree(p.root, "HEAD"));
  suite.tested_commit = p.git("rev-parse", "HEAD");
  const file = ".review-evidence/round-2/full-suite.json";
  p.write(file, JSON.stringify({ full_suite: suite }));
  const record = () => p.cli("record-round-regression", "--status", "pass", "--evidence", file);
  p.write(suite.log, "COMMAND=node --test --test-name-pattern=fast\nEXIT_CODE=0\n");
  assert.throws(record, /COMMAND/);
  p.write(suite.log, "EXIT_CODE=0\n");
  assert.throws(record, /COMMAND/);
  p.write(suite.log, "COMMAND=node --test\nEXIT_CODE=0\n");
  p.write(file, JSON.stringify({ full_suite: { ...suite, tested_commit: "" } }));
  assert.throws(record, /tested_commit/);
  p.write(file, JSON.stringify({ full_suite: { ...suite, log: ".review-evidence/baseline-full.log" } }));
  assert.throws(record, /独立.*日志/);
  p.write(file, JSON.stringify({ full_suite: suite }));
  record();
  p.cli("record-round-regression", "--reuse");
  assert.equal(p.readState().rounds[1].regression_gate.reused_from, "round-2");
});

test("a failed adjacent preflight retires a prior full pass even after a green retry", t => {
  const p = project(t);
  const baseline = path.join(p.root, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const dir = ".review-evidence/round-2";
  const suite = fixtures.fullSuite(p.root, dir, policy.gitTree(p.root, "HEAD"));
  suite.tested_commit = p.git("rev-parse", "HEAD");
  p.write(dir + "/full.json", JSON.stringify({ full_suite: suite }));
  p.cli("record-round-regression", "--status", "pass", "--evidence", dir + "/full.json");
  const testPath = p.plan("all").test_paths[0];
  const originalTest = fs.readFileSync(path.join(p.root, testPath), "utf8");
  p.write(testPath, "require('node:test')('intentional adjacent failure', () => require('node:assert').fail());\n");
  const failedRun = p.execute("all");
  assert.equal(failedRun.exit, 1);
  p.record(failedRun);
  p.write(testPath, originalTest);
  p.adjudicate();
  p.record(p.execute("all"));
  const state = p.readState();
  assert.equal(state.rounds[1].regression_gate, null);
  assert.equal(state.rounds[1].regression_gate_attempts.at(-1).status, "pass");
  assert.match(state.next_action, /登记本轮 full/);
  assert.throws(() => p.cli("record-round-regression", "--reuse"), /没有可复用/);
});

test("a failed full cannot be overwritten with an earlier successful run", t => {
  const p = project(t);
  const baseline = path.join(p.root, ".review-evidence/baseline.md");
  fs.writeFileSync(baseline, fs.readFileSync(baseline, "utf8").replace("Tiering mode: default", "Tiering mode: progressive"));
  const dir = ".review-evidence/round-2/";
  const suite = fixtures.fullSuite(p.root, dir, policy.gitTree(p.root, "HEAD"), dir + "first.log");
  suite.tested_commit = p.git("rev-parse", "HEAD");
  const token = "1234".repeat(8);
  p.write(suite.log, "COMMAND=node --test\nREVIEWCTL_BEGIN=" + token + "\nEXIT_CODE=0\nREVIEWCTL_END=" + token + "\n");
  p.write(dir + "first.json", JSON.stringify({ full_suite: suite }));
  const record = name => p.cli("record-round-regression", "--status", "pass", "--evidence", dir + name);
  record("first.json");
  p.write(dir + "fail.log", "COMMAND=node --test\nEXIT_CODE=1\n");
  p.write(dir + "fail.json", JSON.stringify({ full_suite: { ...suite, status: "fail", exit_status: 1, log: dir + "fail.log" } }));
  p.cli("record-round-regression", "--status", "fail", "--evidence", dir + "fail.json");
  assert.throws(() => p.cli("record-round-regression", "--reuse"), /没有可复用/);
  assert.throws(() => record("first.json"), /独立日志/);
  p.write(dir + "second.json", JSON.stringify({ full_suite: suite }));
  assert.throws(() => record("second.json"), /独立日志/);
  fs.copyFileSync(path.join(p.root, suite.log), path.join(p.root, dir, "copied.log"));
  p.write(dir + "copied.json", JSON.stringify({ full_suite: { ...suite, log: dir + "copied.log" } }));
  assert.throws(() => record("copied.json"), /独立日志/);
  assert.equal(p.readState().rounds[1].regression_gate.status, "fail");
  p.write(dir + "new.log", "COMMAND=node --test\nEXIT_CODE=0\n");
  p.write(dir + "new.json", JSON.stringify({ full_suite: { ...suite, log: dir + "new.log" } }));
  assert.throws(() => record("new.json"), /adjudication/);
  p.adjudicate();
  record("new.json");
});

test("baseline requires one full command and one successful exit", (t) => {
  const p = project(t);
  const log = ".review-evidence/baseline-full.log";
  for (const text of ["COMMAND=node --test --test-name-pattern=fast\nEXIT_CODE=0\n", "EXIT_CODE=0\nEXIT_CODE=1\n"]) {
    p.write(log, text);
    assert.throws(() => p.plan("round"), /COMMAND|EXIT_CODE/);
  }
  p.write(log, "EXIT_CODE=0\n");
  assert.throws(() => p.plan("round"), /COMMAND/);
});

test("fast and impacted evidence require at least one test to pass", (t) => {
  const p = project(t);
  const tree = policy.gitTree(p.root, "HEAD");
  const dir = ".review-evidence/round-2/R2-F001-FUNC";
  const suite = fixtures.fullSuite(p.root, dir, tree);
  const baseline = policy.parseBaselinePolicy(p.root).policy;
  suite.command = baseline.fastCommand;
  suite.fast_profile = baseline.fastProfile;
  suite.test_counts = { total: 1, passed: 0, failed: 0, skipped: 1 };
  p.write(suite.log, `COMMAND=${suite.command}\nEXIT_CODE=0\n`);
  assert.match(policy.validateFastRun(p.root, suite, baseline, "fast", tree).join("; "), /test_counts/);

  const finding = { severity: "P2", implementation_status: "fixed", commit: p.git("rev-parse", "HEAD") };
  fixtures.writeGreenEvidence(p.root, dir, tree);
  fixtures.writeVerificationEvidence(p.root, dir, finding);
  const report = path.join(p.root, dir, "verification-result.md");
  const original = fs.readFileSync(report, "utf8");
  const evidence = policy.parseJsonSection(original, "Reviewctl Verification Evidence", "verification").value;
  evidence.regression.test_counts = suite.test_counts;
  fixtures.appendReport(p.root, path.relative(p.root, report), "Reviewctl Verification Evidence", evidence);
  assert.match(policy.validateVerificationEvidence(p.root, finding, {}, report, tree).join("; "), /impacted test_counts/);
});

test("verification and command expansion share the canonical adjacent path check", () => {
  const file = "tests/review/verifications/round-1/normal.test.js";
  policy.validateAdjacentPaths([]);
  assert.equal(policy.expandAdjacentCommand({ adjacentCommand: "runner {test_paths}" }, [file]), `runner ${file}`);
  for (const paths of [[file, file], [file.replace("round-1", "..")], [file.replace("/normal", "//normal")], [null], null]) {
    assert.throws(() => policy.validateAdjacentPaths(paths), /相邻测试/);
    assert.throws(() => policy.expandAdjacentCommand({ adjacentCommand: "runner {test_paths}" }, paths), /相邻测试/);
  }
});

test("quality logs bind a single quality command to a single successful exit", (t) => {
  const p = project(t);
  const rel = ".review-evidence/quality.log";
  const log = path.join(p.root, rel);
  const command = "node --check src.js";
  const valid = `QUALITY_COMMAND=${command}\r\nEXIT_CODE=0\r\n`;
  p.write(rel, valid);
  assert.equal(policy.hasRunMarkers(log, command, 0, "QUALITY_COMMAND"), true);
  for (const extra of ["EXIT_CODE=1", `QUALITY_COMMAND=${command}`, " QUALITY_COMMAND = other"]) {
    p.write(rel, valid + extra + "\r\n");
    assert.equal(policy.hasRunMarkers(log, command, 0, "QUALITY_COMMAND"), false);
  }
});

test("a final aggregate needs its own run even if the round had the same paths and HEAD", (t) => {
  const p = project(t);
  const state = p.readState();
  const data = p.readData();
  for (const entry of state.adjacent_registry) entry.round = 2;
  for (const finding of data.findings) finding.adjacent_round = 2;
  p.save(state, data);
  const round = p.execute("round");
  p.recordRound(round);
  assert.throws(() => p.record(round), /范围、轮次、attempt/);
  const copy = ".review-evidence/copied-runs.json";
  fs.copyFileSync(path.join(p.root, round.manifest), path.join(p.root, copy));
  assert.throws(() => p.record({ ...round, manifest: copy }), /范围、轮次、attempt|运行回执/);
  assert.throws(() => p.recordRound({ ...round, manifest: copy }), /独立运行|新的 --log|回执/);
  assert.equal(p.readState().final_audit.preflight_batches.length, 0);
  const final = p.execute("all");
  p.record(final);
  assert.equal(p.errors(), "");
  // Replay validation of persisted evidence that cites the earlier round run.
  const recorded = p.readState();
  const batch = recorded.final_audit.preflight_batches[0];
  batch.runs[0].log = round.log;
  batch.runs[0].log_sha256 = policy.sha256File(path.join(p.root, round.log));
  fixtures.appendReport(p.root, ".review-evidence/round-2/final-audit/attempt-1/adjacent-batch.md", "Reviewctl Final Adjacent Batch Evidence", batch);
  p.save(recorded, p.readData());
  assert.match(p.errors(), /独立.*日志/);
});

test("independent full verification cannot use its baseline or GREEN log", (t) => {
  const p = project(t);
  const tree = policy.gitTree(p.root, "HEAD");
  const dir = ".review-evidence/round-2/R2-F001-FUNC";
  const finding = { severity: "P1", implementation_status: "fixed", commit: p.git("rev-parse", "HEAD") };
  fixtures.writeGreenEvidence(p.root, dir, tree);
  fixtures.writeVerificationEvidence(p.root, dir, finding);
  const report = path.join(p.root, dir, "verification-result.md");
  const check = () => policy.validateVerificationEvidence(p.root, finding, {}, report, tree);
  assert.deepEqual(check(), []);
  const evidence = policy.parseJsonSection(fs.readFileSync(report, "utf8"), "Reviewctl Verification Evidence", "verification").value;
  for (const log of [".review-evidence/baseline-full.log", dir + "/output-full-suite.log"]) {
    evidence.regression.log = evidence.full_test_suite.log = log;
    fixtures.appendReport(p.root, path.relative(p.root, report), "Reviewctl Verification Evidence", evidence);
    assert.match(check().join("; "), /独立.*日志/);
  }
});

test("evidence consistency: full regression describes the same run as full_test_suite", (t) => {
  const p = project(t);
  const dir = ".review-evidence/round-2/R2-F001-FUNC";
  const tree = policy.gitTree(p.root, "HEAD");
  const finding = { severity: "P1", implementation_status: "fixed", commit: p.git("rev-parse", "HEAD") };
  fixtures.writeGreenEvidence(p.root, dir, tree);
  fixtures.writeVerificationEvidence(p.root, dir, finding);
  const file = dir + "/verification-result.md";
  const report = path.join(p.root, file);
  const heading = "Reviewctl Verification Evidence";
  const evidence = policy.parseJsonSection(fs.readFileSync(report, "utf8"), heading, heading).value;
  const check = (fields) => {
    const regression = { ...evidence.regression, ...fields };
    fixtures.appendReport(p.root, file, heading, { ...evidence, regression });
    return policy.validateVerificationEvidence(p.root, finding, {}, report, tree);
  };
  assert.deepEqual(check({}), []);
  assert.match(check({ exit_status: 1 }).join(), /exit_status/);
  assert.match(check({ command: "node --test tests/unit.js" }).join(), /command/);
  const test_counts = { total: 2, passed: 1, failed: 0, skipped: 1 };
  assert.match(check({ test_counts }).join(), /test_counts/);
  assert.match(check({ tested_commit: "a".repeat(40) }).join(), /tested_commit/);
  for (const key of ["tree_hash_before", "tree_hash_after"]) {
    assert.match(check({ [key]: "b".repeat(40) }).join(), new RegExp(key));
  }
  assert.match(check({ command: 1 }).join(), /command/);
  p.git("commit", "--allow-empty", "-qm", "new HEAD, same tree");
  assert.match(check({}).join(), /tested_commit.*HEAD/);
  assert.deepEqual(policy.validateVerificationEvidence(p.root, finding, {}, report, null, { historical: true }), []);
});

test("evidence consistency: impacted verification needs an independent run even for identical commands", (t) => {
  const p = project(t);
  const dir = ".review-evidence/round-2/R2-F001-FUNC";
  const tree = policy.gitTree(p.root, "HEAD");
  const finding = { severity: "P2", implementation_status: "fixed", commit: p.git("rev-parse", "HEAD") };
  fixtures.writeGreenEvidence(p.root, dir, tree);
  fixtures.writeVerificationEvidence(p.root, dir, finding);
  const file = dir + "/verification-result.md";
  const report = path.join(p.root, file);
  const heading = "Reviewctl Verification Evidence";
  const evidence = policy.parseJsonSection(fs.readFileSync(report, "utf8"), heading, heading).value;
  const check = () => policy.validateVerificationEvidence(p.root, finding, {}, report, tree);
  assert.deepEqual(check(), []);
  const independentLog = evidence.regression.log;
  fixtures.appendReport(p.root, file, heading, { ...evidence, regression: { ...evidence.regression, changed_paths: 42 } });
  assert.match(check().join(), /changed_paths/);
  for (const log of [".review-evidence/baseline-full.log", dir + "/output-full-suite.log"]) {
    evidence.regression.log = log;
    fixtures.appendReport(p.root, file, heading, evidence);
    assert.match(check().join(), /独立.*日志/);
  }
  const baseline = ".review-evidence/baseline.md";
  const command = "node --test ||  true";
  p.write(baseline, fs.readFileSync(path.join(p.root, baseline), "utf8")
    .replace("Impacted test command: node --test", "Impacted test command: " + command));
  evidence.regression.log = independentLog;
  evidence.regression.command = command;
  p.write(independentLog, `COMMAND=${command}\nEXIT_CODE=0\n`);
  fixtures.appendReport(p.root, file, heading, evidence);
  assert.match(check().join(), /不得吞掉失败/);
});

test("evidence consistency: not_applicable quality checks cannot report a process exit", (t) => {
  const p = project(t);
  const baseline = policy.parseBaselinePolicy(p.root).policy;
  const run = { status: "not_applicable", command: baseline.qualityCommand, reason: "no linter" };
  const check = (fields) => policy.validateQualityRun(p.root, { ...run, ...fields }, baseline, "quality");
  assert.deepEqual(check({}), []);
  assert.deepEqual(check({ exit_status: null }), []);
  for (const exit_status of [1, 0]) assert.match(check({ exit_status }).join(), /exit_status/);
});

test("evidence consistency: fast evidence uses the exact baseline command in its log", (t) => {
  const p = project(t);
  const baseline = policy.parseBaselinePolicy(p.root).policy;
  const tree = policy.gitTree(p.root, "HEAD");
  const run = fixtures.fullSuite(p.root, ".review-evidence", tree);
  const full = (fields) => policy.validateFullRun(p.root, { ...run, ...fields }, baseline, "full", tree);
  assert.deepEqual(full({}), []);
  assert.match(full({ command: run.command + " " }).join(), /command/);
  assert.match(full({ exit_status: 1 }).join(), /exit_status/);
  assert.match(full({ test_counts: { total: 2, passed: 2, failed: 0, skipped: 0 } }).join(), /expected_test_count_delta/);
  run.fast_profile = baseline.fastProfile;
  run.command = baseline.fastCommand;
  const check = () => policy.validateFastRun(p.root, run, baseline, "fast", tree);
  p.write(run.log, `COMMAND=${run.command}\nEXIT_CODE=0\n`);
  assert.deepEqual(check(), []);
  run.command += " ";
  p.write(run.log, `COMMAND=${run.command}\nEXIT_CODE=0\n`);
  assert.match(check().join(), /command|log/);
});
