#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { appendReport, git, writeBaseline } = require("./test-policy-fixtures");
const { defaultConfig, defaultState, defaultFindings, saveConfig, saveState, saveFindings } = require("./lib/state");

const project = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-diagnostics-"));
const id = "R1-F001-FUNC";
const dir = ".review-evidence/round-1/" + id;
const file = name => path.join(project, dir, name);
const snapshot = () => ["state.json", "findings.json"].map(name =>
  fs.readFileSync(path.join(project, ".review-evidence", name), "utf8"));

function rejected(args, expected) {
  const before = snapshot();
  const result = spawnSync(process.execPath, [path.join(__dirname, "reviewctl.js"), ...args], {
    cwd: project, encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stdout);
  for (const field of expected) assert.ok(result.stderr.includes(field), field + " missing from " + result.stderr);
  assert.deepEqual(snapshot(), before);
}

try {
  git(project, ["init", "-q"]);
  git(project, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "init"]);
  const config = defaultConfig(project, 2, "agent_declared");
  const state = defaultState(config);
  const data = defaultFindings();
  saveConfig(project, config);
  state.current_phase = "adjudication";
  saveState(project, state);
  saveFindings(project, data);
  writeBaseline(project);
  rejected(["record-finding"], ["--id", "--role", "--severity", "--decision", "--reproduction-status", "--original-id"]);
  fs.mkdirSync(file(""), { recursive: true });
  appendReport(project, dir + "/replay-review.md", "Reviewctl Replay Evidence", {});
  rejected(["record-finding", "--id", id, "--role", "FUNC", "--severity", "P1", "--decision", "accepted",
    "--reproduced", "true", "--reproduction-status", "reproduced", "--original-id", "INVALID"],
    ["--change-origin", "--challenge-result", "original-id", "adjudication.md", "counterexample.md",
      "tested_commit", "tested_tree_hash", "test_path", "test_sha256", "exit_status", "references/agent-prompts.md"]);
  fs.writeFileSync(file("counterexample.md"), "fixture");
  const candidate = ["record-finding", "--id", id, "--role", "FUNC", "--severity", "P1",
    "--decision", "needs-evidence", "--original-id", "FUNC-001"];
  fs.writeFileSync(file("adjudication.md"), "Missing environment");
  rejected([...candidate, "--reproduction-status", "blocked"], ["adjudication.md 缺少 Decision/Status"]);
  fs.writeFileSync(file("adjudication.md"), "## Decision\n**Status**: accepted");
  rejected([...candidate, "--reproduction-status", "blocked"], ["Status (accepted)", "needs-evidence"]);
  fs.writeFileSync(file("adjudication.md"), "**Status**: needs-evidence");
  rejected([...candidate, "--reproduction-status", "blocked", "--challenge-result", "unsure"], ["--challenge-result"]);
  rejected([...candidate, "--reproduction-status", "observed", "--challenge-result", "unsure"],
    ["--reproduction-status", "--challenge-result", "not_run"]);
  const inbox = path.join(project, ".review-evidence", "round-1", "inbox", "functionality", "FUNC-001");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, "handoff.json"), JSON.stringify({
    findings: [{ finding_id: "F-1", confidence: "maybe", evidence_dir: {}, reproduction_file: "missing.test.js" }],
  }));
  rejected(["validate"], ["scope_checked", "FUNC-001", "high|medium|low", "evidence_dir", "references/agent-prompts.md"]);

  const finding = { id, evidence_dir: dir, severity: "P1", decision: "accepted", verification: "pending" };
  data.findings.push(finding);
  state.current_phase = "repair";
  state.active_finding = id;
  saveState(project, state);
  saveFindings(project, data);
  fs.writeFileSync(file("implementation-result.md"), "Cases covered.\n## Manual Merge Guidance\nResolve conflict");
  rejected(["record-implementation", "--id", id, "--status", "prepared", "--reason", "conflict"], ["RED"]);
  finding.implementation_status = "prepared";
  saveFindings(project, data);
  rejected(["record-verification", "--id", id, "--status", "blocked_by_user_changes"], ["RED"]);
  appendReport(project, dir + "/implementation-result.md", "Reviewctl GREEN Evidence", {
    full_suite: {}, quality_checks: {},
  });
  const fullFields = ["run_location", "test_counts", "expected_test_count_delta", "expected_skipped_count_delta",
    "references/evidence-structure.md"];
  rejected(["record-implementation", "--id", id, "--status", "fixed"], ["--test", "--commit", "quality", ...fullFields]);

  state.current_phase = "verification";
  finding.implementation_status = "already_fixed";
  finding.test_files = ["example.test.js"];
  saveState(project, state);
  saveFindings(project, data);
  appendReport(project, dir + "/verification-result.md", "Reviewctl Verification Evidence", {
    regression: { scope: "full" }, full_test_suite: { expected_test_count_delta: 2, expected_skipped_count_delta: 1 },
  });
  rejected(["record-verification", "--id", id, "--status", "pass", "--adjacent-test", "../outside",
    "--verified-by", "invalid"], ["Final Verdict", "verified-by", "verifications/", "--adjacent-reason",
    "schema_version", "regression.status", "risk_assessment", "expected_test_count_delta_reason",
    "expected_skipped_count_delta_reason", ...fullFields]);
  rejected(["record-verification", "--id", id, "--status", "fail", "--verified-by", "invalid"],
    ["Final Verdict", "verified-by"]);
  assert.ok(!fs.existsSync(file("verification-attempt-1.md")));
  console.log("registration diagnostics tests passed");
} finally {
  fs.rmSync(project, { recursive: true, force: true });
}
