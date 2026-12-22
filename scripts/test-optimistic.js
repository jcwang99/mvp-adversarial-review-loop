const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const CLI = path.join(__dirname, "reviewctl.js");
const run = (project, args) => execFileSync(process.execPath, [CLI, ...args, "--project", project], { cwd: project, encoding: "utf8" });
const write = (project, file, text) => { const target = path.join(project, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); };
const git = (project, args) => execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();

const project = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-optimistic-"));
execFileSync("git", ["init", "-q"], { cwd: project });
execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: project });
execFileSync("git", ["config", "user.name", "Review Test"], { cwd: project });
// Candidate isolation must not depend on the user's ignore rules.
write(project, ".gitignore", ".env\n");
write(project, "src.js", "module.exports = 1;\n");
execFileSync("git", ["add", "."], { cwd: project });
execFileSync("git", ["commit", "-qm", "init"], { cwd: project });
run(project, ["init", "--max-rounds", "2", "--user-confirmed"]);

const baseline = [
  "# Review Baseline", "", "## Test Scope / Regression Policy",
  "- Tiering mode: default", "- Full-suite duration: short", "- Baseline full result: pass",
  "- Baseline full log: .review-evidence/baseline-full.log", "- Expected test count: 1 / 1 / 0 / 0",
  "- Full suite composition: unit", "- Focused test command: node test.js", "- Impacted test command: node test.js --impacted",
  "- Fast test command: node test.js", "- Fast test profile: none", "- Fast profile semantics: not_applicable",
  "- Long-running test policy: none", "- Long-running test inventory: none", "- Full runtime scale: not_applicable",
  "- Time/volume scaling evidence: not_applicable", "- Code quality command: node --check src.js",
  "- Optimistic repair policy: bounded", "- Optimistic max active worktrees: 2", "- Optimistic eligible severities: P2,P3",
  "- Code quality policy: run before each repair commit", "- Baseline code quality result: pass",
  "- Baseline code quality log: .review-evidence/baseline-quality.log", "- Full test command: node test.js",
  "- Adjacent test command: node --test {test_paths}", "- High-risk paths: none", "- Verification default: impacted",
].join("\n") + "\n";
write(project, ".review-evidence/baseline.md", baseline);
write(project, ".review-evidence/baseline-full.log", "COMMAND=node test.js\nEXIT_CODE=0\n");
write(project, ".review-evidence/baseline-quality.log", "QUALITY_COMMAND=node --check src.js\nEXIT_CODE=0\n");
write(project, "test.js", "process.exit(0);\n");
execFileSync("git", ["add", "test.js"], { cwd: project });
git(project, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", project, "deps/local vendor"]);
execFileSync("git", ["commit", "-qm", "test: add fixture"], { cwd: project });

const statePath = path.join(project, ".review-evidence/state.json");
const findingsPath = path.join(project, ".review-evidence/findings.json");
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
state.current_phase = "repair";
require("./lib/staged-baseline").captureStagedBaseline(project, state);
state.active_finding = "R1-F001-FUNC";
state.optimistic_repairs = [];
fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
const findings = { schema_version: 1, findings: [{
  id: "R1-F001-FUNC", original_ids: ["FUNC-001"], source: "review", audit_attempt: null,
  role: "FUNC", severity: "P2", decision: "accepted", reproduced: true, reproduction_status: "reproduced",
  change_origin: "pre-existing", evidence_dir: ".review-evidence/round-1/R1-F001-FUNC", verification: "pending",
  implementation_status: "none", adjacent_tests: [], test_files: [], commit: null,
}] };
const first = findings.findings[0].id;
const second = "R1-F002-FUNC";
findings.findings.push({ ...findings.findings[0], id: second, original_ids: ["FUNC-002"], evidence_dir: ".review-evidence/round-1/" + second });
fs.writeFileSync(findingsPath, JSON.stringify(findings, null, 2) + "\n");
run(project, ["render"]);

const worktree = path.join(path.dirname(project), `${path.basename(project)}-candidate`);
const otherWorktree = worktree + "-2";
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
function seedRepairBaseline() {
  const current = readState();
  require("./lib/staged-baseline").captureStagedBaseline(project, current);
  fs.writeFileSync(statePath, JSON.stringify(current));
}
const entry = id => readState().optimistic_repairs.find(item => item.finding_id === id);
const start = (id, dir) => run(project, ["optimistic-start", "--id", id, "--worktree", dir, "--risk-assessment", "normal"]);
const promote = id => run(project, ["optimistic-promote", "--id", id]);
const discard = id => run(project, ["optimistic-discard", "--id", id]);
write(project, "tests/review/reproductions/r1_f002_fix.test.js", "test\n");
write(project, ".review-evidence/round-1/" + second + "/replay-review.md", "replayed\n");
write(project, "tests/review/reproductions/r1_f001_fix.test.js", "test\n");
write(project, ".review-evidence/round-1/R1-F001-FUNC/replay-review.md", "replayed\n");
// A junction/symlink outside the project can still point back into it.
const linkedProject = worktree + "-link";
fs.symlinkSync(project, linkedProject, "junction");
try {
  assert.throws(() => start(first, path.join(linkedProject, "nested", "candidate")), /项目目录之外/);
  assert.equal(fs.existsSync(path.join(project, "nested")), false);
} finally {
  fs.unlinkSync(linkedProject);
}
const mainUntracked = () => git(project, ["ls-files", "-o", "--exclude-standard", "--", ".review-evidence/state.json"]);
const beforeStart = mainUntracked();
const started = start(first, worktree);
assert.throws(() => start(second, path.join(worktree, "nested")), /其他候选/);
start(second, otherWorktree);
assert.ok(started.includes(CLI));
const check = dir => execFileSync(process.execPath, [CLI, "optimistic-check", "--project", project, "--id", first],
  { cwd: dir, encoding: "utf8", stdio: "pipe" });
assert.match(check(worktree), /R1-F001-FUNC/);
assert.throws(() => check(otherWorktree), /候选根目录/);
assert.throws(() => check(project), /候选根目录/);
const wrongLog = ".review-evidence/wrong-worktree.log";
if (process.platform === "win32") {
  for (const shell of ["bash", "BASH.EXE"]) {
    assert.throws(() => run(project, ["run-logged", "--shell", shell, "--command", "node test.js", "--log", wrongLog]), /Git Bash.*绝对路径/);
  }
}
assert.throws(() => run(project, ["run-logged", "--candidate", "--command", "node test.js", "--log", wrongLog]), /主工作树/);
assert.equal(fs.existsSync(path.join(project, wrongLog)), false);
assert.equal(git(worktree, ["check-ignore", ".review-evidence/output.log"]), ".review-evidence/output.log");
assert.equal(mainUntracked(), beforeStart);
const localIgnore = path.join(worktree, ".review-evidence/.gitignore");
const ignoreText = fs.readFileSync(localIgnore);
fs.appendFileSync(localIgnore, "# user edits\n");
assert.throws(() => discard(first), /ignored/);
fs.writeFileSync(localIgnore, ignoreText);
// Refuse ignored data even when ordinary git status is empty.
for (const file of [".env", ".review-evidence/local.txt"]) {
  write(worktree, file, "private fixture\n");
  assert.throws(() => discard(first), /ignored/);
  assert.equal(entry(first).status, "started");
  assert.equal(fs.readFileSync(path.join(worktree, file), "utf8"), "private fixture\n");
  fs.unlinkSync(path.join(worktree, file));
}
const probe = (name, command = "node test.js --impacted", expected = /候选预检/) => {
  const log = path.join(project, ".review-evidence", name + ".log");
  assert.throws(() => run(worktree, ["run-logged", "--candidate", "--command", command, "--log", log]), expected);
  if (fs.existsSync(log)) {
    const text = fs.readFileSync(log, "utf8");
    assert.match(text, /RUN_ERROR=/);
    assert.doesNotMatch(text, /REVIEWCTL_END=/);
  }
};
write(worktree, "src.js", "module.exports = 999;\n");
probe("unstaged");
git(worktree, ["add", "src.js"]);
probe("staged");
git(worktree, ["restore", "--source=HEAD", "--staged", "--worktree", "src.js"]);
write(worktree, "extra.js", "user work\n");
probe("untracked");
fs.unlinkSync(path.join(worktree, "extra.js"));
probe("writes-source", "node -e \"require('fs').appendFileSync('src.js','// generated')\"");
git(worktree, ["restore", "src.js"]);
probe("moves-head", "git commit --allow-empty -qm move");
probe("moves-branch", "git checkout -qb switched");
assert.throws(() => discard(first), /候选分支/);
git(worktree, ["checkout", "-q", entry(first).branch]);
// Promotion applies the entire base-to-candidate diff, including earlier commits.
const transientFile = "tests/review/candidates/temporary.test.js";
write(worktree, transientFile, "// transient review artifact\n");
git(worktree, ["add", transientFile]);
git(worktree, ["commit", "-qm", "add earlier candidate file"]);
write(worktree, "src.js", "module.exports = 2;\n");
execFileSync("git", ["add", "src.js"], { cwd: worktree });
execFileSync("git", ["commit", "-qm", "fix(review): candidate"], { cwd: worktree });
function precheck(dir) {
  const candidate = git(dir, ["rev-parse", "HEAD"]);
  const testLog = ".review-evidence/" + candidate + "-test.log";
  const qualityLog = ".review-evidence/" + candidate + "-quality.log";
  run(dir, ["run-logged", "--candidate", "--command", "node test.js --impacted", "--log", testLog]);
  run(dir, ["run-logged", "--candidate", "--quality", "--command", "node --check src.js", "--log", qualityLog]);
  return { candidate, testLog, qualityLog };
}
function record(id, { candidate, testLog, qualityLog }) {
  return run(project, ["optimistic-record", "--id", id, "--candidate-commit", candidate,
    "--test-status", "pass", "--quality-status", "pass", "--test-log", testLog, "--quality-log", qualityLog]);
}
function recordCandidate(id, dir) {
  record(id, precheck(dir));
}
const forbidden = precheck(worktree);
assert.throws(() => record(first, forbidden), /禁止文件/);
// Unarchived logs from rejected attempts must be preserved outside the worktree.
for (const log of [forbidden.testLog, forbidden.qualityLog]) {
  fs.renameSync(path.join(worktree, log), path.join(project, log));
}
git(worktree, ["rm", "--", transientFile]);
git(worktree, ["commit", "-qm", "remove temporary artifact"]);
const original = precheck(worktree);
// Well-formed hand-built markers and an edited log with the original run ID
// must both fail, even though branch, candidate hash and exit code still match.
const originalLog = path.join(worktree, original.testLog);
const authentic = fs.readFileSync(originalLog, "utf8");
const runId = authentic.match(/^REVIEWCTL_BEGIN=([a-f0-9]{32})$/m)[1];
for (const text of [authentic.replaceAll(runId, "f".repeat(32)), authentic.replace("EXIT_CODE=0", "invented\nEXIT_CODE=0")]) {
  fs.writeFileSync(originalLog, text);
  assert.throws(() => record(first, original), /回执/);
  assert.equal(entry(first).status, "started");
}
fs.writeFileSync(originalLog, authentic);
git(worktree, ["checkout", "-qb", "other-branch"]);
assert.throws(() => check(worktree), /候选分支/);
assert.throws(() => record(first, original), /候选分支/);
git(worktree, ["checkout", "-q", entry(first).branch]);
git(worktree, ["update-index", "--assume-unchanged", "src.js"]);
write(worktree, "src.js", "module.exports = 999;\n");
assert.throws(() => record(first, original), /assume-unchanged/);
assert.equal(entry(first).status, "started");
git(worktree, ["update-index", "--no-assume-unchanged", "src.js"]);
assert.throws(() => record(first, original), /未提交/);
git(worktree, ["restore", "src.js"]);
git(worktree, ["commit", "--allow-empty", "-qm", "same tree different commit"]);
assert.throws(() => record(first, { ...original, candidate: git(worktree, ["rev-parse", "HEAD"]) }), /候选 HEAD/);
for (const log of [original.testLog, original.qualityLog]) {
  fs.renameSync(path.join(worktree, log), path.join(project, log));
}
recordCandidate(first, worktree);
const firstArchive = path.join(project, entry(first).test_log);
const validLog = fs.readFileSync(firstArchive);
fs.appendFileSync(firstArchive, "unexpected edits\n");
assert.throws(() => run(project, ["validate", "--json"]), error => /候选预检归档/.test(error.stdout));
assert.throws(() => promote(first), /归档/);
assert.throws(() => discard(first), /归档/);
assert.equal(entry(first).status, "candidate_green");
fs.writeFileSync(firstArchive, validLog);
// A fresh worktree has an empty gitlink. Git status misses files placed inside it.
const localFile = "deps/local vendor/local.txt";
write(worktree, localFile, "local notes\n");
probe("uninitialized-submodule", "node test.js --impacted", /gitlink/);
assert.throws(() => promote(first), /gitlink/);
assert.throws(() => discard(first), /gitlink/);
assert.equal(entry(first).status, "candidate_green");
assert.equal(fs.readFileSync(path.join(worktree, localFile), "utf8"), "local notes\n");
fs.unlinkSync(path.join(worktree, localFile));
// Only the disposable fixture changes index flags. The CLI must leave them intact.
const indexPath = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
for (const flag of ["assume-unchanged", "skip-worktree"]) {
  const expected = new RegExp(flag);
  probe("sets-" + flag, "git update-index --" + flag + " src.js", expected);
  const index = fs.readFileSync(indexPath);
  write(worktree, "src.js", "module.exports = 999;\n");
  assert.equal(git(worktree, ["--no-optional-locks", "status", "--porcelain"]), "");
  probe("hidden-" + flag, "node test.js --impacted", expected);
  assert.throws(() => promote(first), expected);
  assert.throws(() => discard(first), expected);
  assert.equal(entry(first).status, "candidate_green");
  assert.equal(fs.readFileSync(path.join(worktree, "src.js"), "utf8"), "module.exports = 999;\n");
  assert.deepEqual(fs.readFileSync(indexPath), index);
  git(worktree, ["update-index", "--no-" + flag, "src.js"]);
  git(worktree, ["restore", "src.js"]);
}
function commitFile(dir, file, contents) {
  write(dir, file, contents);
  git(dir, ["add", "--", file]);
  git(dir, ["commit", "-qm", "change " + file]);
}
commitFile(otherWorktree, "other.js", "module.exports = 3;\n");
recordCandidate(second, otherWorktree);
// Retry the identical commit, so only the attempt can distinguish the two runs.
const old = entry(second);
const testArchive = path.join(project, old.test_log);
const qualityArchive = path.join(project, old.quality_log);
const firstTest = fs.readFileSync(testArchive);
const firstQuality = fs.readFileSync(qualityArchive);
const { archivedAttempts, archiveErrors } = require("./lib/optimistic-evidence");
const legacy = { ...old };
delete legacy.archived_attempts;
delete legacy.log_sha256;
assert.deepEqual(archivedAttempts(legacy), []);
assert.deepEqual(archiveErrors(project, legacy), []);
const savedTest = old.log_sources[0];
fs.appendFileSync(savedTest, "local notes\n");
assert.throws(() => discard(second), /ignored/);
assert.match(fs.readFileSync(savedTest, "utf8"), /local notes/);
fs.writeFileSync(savedTest, firstTest);
discard(second);
assert.equal(fs.existsSync(otherWorktree), false);
fs.appendFileSync(testArchive, "damaged before retry\n");
assert.throws(() => start(second, otherWorktree), /候选预检归档/);
assert.equal(fs.existsSync(otherWorktree), false);
assert.equal(entry(second).status, "discarded");
fs.writeFileSync(testArchive, firstTest);
start(second, otherWorktree);
const pending = entry(second);
assert.equal(pending.status, "started");
assert.equal(pending.test_status, "not_run");
assert.equal(pending.quality_status, "not_run");
assert.equal(pending.test_log, null);
assert.equal(pending.quality_log, null);
assert.equal(pending.attempt, old.attempt + 1);
const archived = ({ attempt, quality_status, log_sha256 }) => ({ attempt, quality_status, log_sha256 });
assert.deepEqual(pending.archived_attempts, [archived(old)]);
assert.ok(archiveErrors(project, { ...pending, archived_attempts: [null] }).length);
assert.ok(archiveErrors(project, { ...pending, archived_attempts: [archived(old), archived(old)] }).length);
// Reopening must preserve validation of the old logs even before new prechecks.
const missingArchive = log => assert.throws(() => run(project, ["validate", "--json"]),
  error => error.stdout.includes("候选预检归档") && error.stdout.includes(log));
fs.unlinkSync(qualityArchive);
missingArchive(old.quality_log);
fs.writeFileSync(qualityArchive, firstQuality);
git(otherWorktree, ["merge", "--ff-only", old.candidate_commit]);
const fresh = precheck(otherWorktree);
assert.equal(fresh.candidate, old.candidate_commit);
assert.throws(() => record(second, { ...fresh, testLog: testArchive }), /候选分支/);
assert.throws(() => record(second, { ...fresh, qualityLog: qualityArchive }), /候选分支/);
assert.equal(entry(second).status, "started");
// Resume after the first copy, without overwriting a different archive on retry.
const archiveDir = path.join(project, ".review-evidence", "optimistic", second, "attempt-" + pending.attempt);
fs.mkdirSync(archiveDir, { recursive: true });
fs.copyFileSync(path.join(otherWorktree, fresh.testLog), path.join(archiveDir, "test.log"));
const conflictingLog = path.join(archiveDir, "quality.log");
fs.writeFileSync(conflictingLog, "existing evidence");
assert.throws(() => record(second, fresh), /不同的归档.*quality\.log/);
assert.equal(fs.readFileSync(conflictingLog, "utf8"), "existing evidence");
assert.equal(entry(second).test_log, null);
fs.unlinkSync(conflictingLog);
record(second, fresh);
const retry = entry(second);
fs.appendFileSync(testArchive, "damaged after retry\n");
missingArchive(old.test_log);
fs.writeFileSync(testArchive, firstTest);
for (const [key, source] of [["test_log", fresh.testLog], ["quality_log", fresh.qualityLog]]) {
  assert.notEqual(entry(second)[key], old[key]);
  assert.deepEqual(fs.readFileSync(path.join(project, entry(second)[key])), fs.readFileSync(path.join(otherWorktree, source)));
}
assert.deepEqual(fs.readFileSync(testArchive), firstTest);
assert.deepEqual(fs.readFileSync(qualityArchive), firstQuality);
assert.equal(entry(first).base_commit, entry(second).base_commit);
assert.deepEqual(entry(first).touched_files, ["src.js"]);
assert.throws(() => promote(second), /active_finding/);
git(worktree, ["checkout", "-q", "other-branch"]);
assert.throws(() => promote(first), /候选分支/);
assert.equal(entry(first).status, "candidate_green");
git(worktree, ["checkout", "-q", entry(first).branch]);
promote(first);
assert.equal(git(project, ["show", ":src.js"]), "module.exports = 2;");
git(project, ["commit", "-qm", "land first candidate"]);
discard(first);
assert.equal(entry(first).status, "discarded");
// Seed the completed verification, then use the ordinary transition to the next repair.
findings.findings[0].verification = "pass";
fs.writeFileSync(findingsPath, JSON.stringify(findings));
write(project, "user-work.txt", "in progress\n");
git(project, ["add", "user-work.txt"]);
run(project, ["next-finding"]);
assert.equal(readState().active_finding, second);
const repairBaseline = readState().repair_baseline_index;
assert.ok(repairBaseline.files["user-work.txt"]);
const dirtyIndex = git(project, ["write-tree"]);
assert.throws(() => promote(second), /主工作树/);
assert.equal(entry(second).status, "candidate_green");
assert.equal(git(project, ["write-tree"]), dirtyIndex);
git(project, ["rm", "-qf", "user-work.txt"]);
findings.findings[1].severity = "P1";
fs.writeFileSync(findingsPath, JSON.stringify(findings));
assert.throws(() => promote(second), /severity/);
assert.equal(entry(second).status, "candidate_green");
assert.equal(git(project, ["diff", "--cached", "--name-only"]), "");
findings.findings[1].severity = "P2";
fs.writeFileSync(findingsPath, JSON.stringify(findings));
// An unrelated commit after repair entry must not leave a staged candidate.
commitFile(project, "README.md", "unrelated change\n");
const advanced = git(project, ["rev-parse", "HEAD"]);
const pendingCandidate = entry(second);
assert.throws(() => promote(second), /HEAD.*advance --to adjudication.*advance --to repair --finding R1-F002-FUNC/);
assert.deepEqual(entry(second), pendingCandidate);
assert.deepEqual(readState().repair_baseline_index, repairBaseline);
assert.equal(git(project, ["write-tree"]), git(project, ["rev-parse", "HEAD^{tree}"]));
assert.equal(fs.existsSync(path.join(project, "other.js")), false);
// After re-entering repair, an older candidate can still be promoted.
seedRepairBaseline();
assert.notEqual(entry(second).base_commit, advanced);
promote(second);
assert.equal(entry(second).promotion_head, advanced);
assert.equal(entry(second).status, "promote_pending_commit");
assert.equal(git(project, ["diff", "--cached", "--name-only"]), "other.js");
assert.equal(git(project, ["rev-parse", ":other.js"]), git(otherWorktree, ["rev-parse", "HEAD:other.js"]));
git(project, ["commit", "-qm", "land second candidate"]);
discard(second);

// Reusing a discarded path must not give the old finding authority over it.
start(second, worktree);
discard(first);
assert.equal(git(worktree, ["branch", "--show-current"]), entry(second).branch);
assert.equal(entry(second).status, "started");
discard(second);

// A clean textual merge in the same file would still change the prechecked patch.
const lines = Array.from({ length: 15 }, (_, index) => "// line " + index + "\n").join("");
commitFile(project, "other.js", lines);
start(second, otherWorktree);
// The discarded, untested attempt between these retries adds no archive.
assert.deepEqual(entry(second).archived_attempts, [archived(old), archived(retry)]);
commitFile(otherWorktree, "other.js", lines.replace("line 0", "candidate"));
recordCandidate(second, otherWorktree);
commitFile(project, "other.js", lines.replace("line 14", "main"));
function assertRejected(status) {
  seedRepairBaseline();
  const index = git(project, ["write-tree"]);
  assert.throws(() => promote(second), new RegExp(status));
  assert.equal(entry(second).status, status);
  assert.equal(git(project, ["write-tree"]), index);
  assert.equal(git(project, ["diff", "--name-only"]), "");
  const rejected = entry(second);
  assert.throws(() => start(second, worktree), /optimistic-discard --id R1-F002-FUNC/);
  assert.deepEqual(entry(second), rejected);
  assert.equal(fs.existsSync(worktree), false);
  discard(second);
  assert.equal(fs.existsSync(rejected.worktree), false);
}
assertRejected("stale");

start(second, otherWorktree);
commitFile(otherWorktree, "other.js", "candidate version\n");
recordCandidate(second, otherWorktree);
commitFile(project, "other.js", "main version\n");
assertRejected("conflict");

start(second, otherWorktree);
commitFile(otherWorktree, "independent.js", "module.exports = 4;\n");
recordCandidate(second, otherWorktree);
git(project, ["checkout", "--detach", "-q", "HEAD~1"]);
assertRejected("stale");

// Only a baseline without an applicable quality check permits a test-only candidate.
start(second, otherWorktree);
commitFile(otherWorktree, "no-quality.js", "module.exports = 5;\n");
const testOnlyLog = ".review-evidence/test-only.log";
run(otherWorktree, ["run-logged", "--candidate", "--command", "node test.js --impacted", "--log", testOnlyLog]);
const testOnlyCommit = git(otherWorktree, ["rev-parse", "HEAD"]);
const recordTestOnly = (quality, test = "pass", ...args) => run(project, ["optimistic-record", "--id", second,
  "--candidate-commit", testOnlyCommit, "--test-status", test, "--test-log", testOnlyLog, "--quality-status", quality, ...args]);
assert.throws(() => recordTestOnly("pass"), /缺少 --quality-log/);
assert.throws(() => recordTestOnly("not_applicable"), /--quality-status pass/);
write(project, ".review-evidence/baseline.md", baseline
  .replace("Code quality command: node --check src.js", "Code quality command: not_applicable: no applicable tool")
  .replace("Baseline code quality result: pass", "Baseline code quality result: not_applicable")
  .replace("Baseline code quality log: .review-evidence/baseline-quality.log", "Baseline code quality log: not_applicable"));
assert.throws(() => recordTestOnly("pass"), /--quality-status not_applicable/);
assert.throws(() => recordTestOnly("not_applicable", "pass", "--quality-log", testOnlyLog), /不能传 --quality-log/);
assert.throws(() => recordTestOnly("not_applicable", "fail"), /必须通过测试/);
recordTestOnly("not_applicable");
const testOnlyEntry = entry(second);
assert.equal(testOnlyEntry.status, "candidate_green");
assert.equal(testOnlyEntry.quality_status, "not_applicable");
assert.equal(testOnlyEntry.quality_log, null);
assert.deepEqual(testOnlyEntry.log_sources, [path.resolve(otherWorktree, testOnlyLog)]);
assert.deepEqual(fs.readFileSync(path.join(project, testOnlyEntry.test_log)), fs.readFileSync(path.join(otherWorktree, testOnlyLog)));
discard(second);
write(project, ".review-evidence/baseline.md", baseline);

// A different repository can occupy the same path with the same ref and SHA.
start(second, otherWorktree);
const replacement = entry(second);
assert.deepEqual(replacement.archived_attempts.at(-1), archived(testOnlyEntry));
git(project, ["worktree", "remove", otherWorktree]);
git(project, ["clone", "-q", "--branch", replacement.branch, project, otherWorktree]);
assert.equal(git(otherWorktree, ["rev-parse", "HEAD"]), replacement.base_commit);
assert.throws(() => discard(second), /不属于本仓库/);
assert.equal(git(otherWorktree, ["branch", "--show-current"]), replacement.branch);
assert.equal(entry(second).status, "started");
console.log("optimistic repair lifecycle passed");
