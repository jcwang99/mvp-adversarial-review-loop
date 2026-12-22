const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { adjacentGroups, expandAdjacentCommand } = require("./lib/adjacent-plan");
const { loadState, saveState, ensureRound } = require("./lib/state");
const { git, writeBaseline } = require("./test-policy-fixtures");

const dir = "tests/review/verifications/";

test("the 7600 character budget includes separators and repeated selector flags", () => {
  const files = ["a", "b", "c"].map(name => dir + "r1_f001_" + name + "_adjacent.rs");
  const policy = { adjacentCommand: "cargo test {test_stems}", selectorFlag: "--test" };
  const size = expandAdjacentCommand(policy, files.slice(0, 2)).length;
  policy.adjacentCommand = "cargo test " + "x".repeat(7600 - size - 1) + " {test_stems}";
  const groups = adjacentGroups(policy, files);
  assert.equal(groups[0].command.length, 7600);
  assert.deepEqual(groups.map(g => g.test_paths), [files.slice(0, 2), files.slice(2)]);
  for (const group of groups) assert.equal(group.command, expandAdjacentCommand(policy, group.test_paths));
  const legacy = adjacentGroups(policy, files, { chunk: false });
  assert.deepEqual(legacy, [{ command: expandAdjacentCommand(policy, files), test_paths: files }]);
  policy.adjacentCommand = "cargo test " + "x".repeat(7600) + " {test_stems}";
  assert.throws(() => adjacentGroups(policy, files), /7600/);
  assert.equal(adjacentGroups(policy, files, { chunk: false }).length, 1);
});

test("runners retain first-seen order and reject colliding stems across chunks", () => {
  const runner = { adjacentCommand: "node run.js {test_stems}" };
  const policy = { adjacentRunners: new Map([
    [".java", runner], [".kt", runner], [".ts", { adjacentCommand: "node ts.js {test_paths}" }],
  ]) };
  const jvm = Array.from({ length: 180 }, (_, i) => dir + "r1_f001_api_validation_adjacent_case_" + i + "_test.java");
  const ts = dir + "r1_f001_api_adjacent_edge.spec.ts";
  const files = [jvm[0], ts, ...jvm.slice(1)];
  const groups = adjacentGroups(policy, files);
  assert.ok(groups.length > 2);
  assert.deepEqual(groups.flatMap(g => g.test_paths), [...jvm, ts]);
  assert.deepEqual(adjacentGroups(policy, files, { chunk: false }).map(g => g.test_paths), [jvm, [ts]]);
  files.push(jvm[0].replace(/\.java$/, ".kt"));
  assert.throws(() => adjacentGroups(policy, files), /选择器重复/);
  assert.throws(() => adjacentGroups(policy, files, { chunk: false }), /选择器重复/);
});

test("a multi-round aggregate runs every file once through the default shell", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adj-length-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, "reviewctl.js"), ...args],
    { cwd: root, encoding: "utf8" });
  git(root, ["init", "-q"]);
  git(root, ["-c", "user.name=Length Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "baseline"]);
  cli("init", "--max-rounds", "2", "--user-confirmed");
  writeBaseline(root);
  const baseline = path.join(root, ".review-evidence/baseline.md");
  fs.appendFileSync(baseline, "- Adjacent test command .spec.ts: node .review-evidence/check.js {test_paths}\n");
  fs.writeFileSync(path.join(root, ".review-evidence/check.js"), `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    for (const file of process.argv.slice(2)) {
      assert.equal(fs.readFileSync(file, "utf8"), file);
      console.log(file);
    }
  `);
  const state = loadState(root);
  state.current_phase = "round_decision";
  state.current_round = state.rounds_consumed = 2;
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const round of [1, 2]) {
    ensureRound(state, round).status = "completed";
    for (let i = 0; i < 60; i++) {
      const file = dir + `r${round}_f001_sync_api_lock_review_status_${i}_adjacent_normal.spec.ts`;
      fs.writeFileSync(path.join(root, file), file);
      state.adjacent_registry.push({ test_path: file, round, finding_id: `R${round}-F001-FUNC` });
    }
  }
  saveState(root, state);
  const files = state.adjacent_registry.map(entry => entry.test_path).sort();
  assert.ok(files.join(" ").length > 8191);
  assert.equal(JSON.parse(cli("adjacent-plan", "--scope", "round")).groups.length, 1);
  const plan = JSON.parse(cli("adjacent-plan", "--scope", "all"));
  assert.equal(plan.command, null);
  assert.equal(plan.groups.length, 2);
  assert.ok(plan.groups.every(g => g.command.length <= 7600));
  const out = ".review-evidence/aggregate";
  cli("run-adjacent", "--scope", "all", "--out", out);
  const manifest = out + "/runs.json";
  const { runs } = JSON.parse(fs.readFileSync(path.join(root, manifest)));
  assert.deepEqual(runs.map(({ command, test_paths }) => ({ command, test_paths })), plan.groups);
  const observed = runs.flatMap(run => fs.readFileSync(path.join(root, run.log), "utf8")
    .split(/\r?\n/).filter(line => line.startsWith(dir)));
  assert.deepEqual(observed, files);
  cli("record-final-adjacent-batch", "--attempt", "1", "--status", "pass", "--runs", manifest,
    "--counts", runs.map(run => run.test_paths.length + "/0").join(","));
  assert.equal(loadState(root).final_audit.preflight_batches[0].runs.length, 2);
});
