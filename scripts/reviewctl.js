#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { execFileSync, spawnSync } = require("node:child_process");
const testPolicy = require("./lib/test-policy");
const adjacentRuns = require("./lib/adjacent-runs");
const optimisticEvidence = require("./lib/optimistic-evidence");
const { issueReceipt, verifiedDigest } = require("./lib/run-receipts");
const { DEFAULT_ROOT, checkLayout, checkAdjacentFiles, checkIndex, projectClean, isReviewArtifact, findUntrackedDirectoryLinks } = require("./lib/test-layout");

const {
  EVIDENCE,
  PHASES,
  MODEL_ROLES,
  modelRole,
  validateRoleModels,
  TRANSITIONS,
  DECISIONS,
  DEFERRED_REVIEW_ACTIONS,
  VERIFICATIONS,
  SEVERITIES,
  CHANGE_ORIGINS,
  needsEvidenceError,
  SOURCES,
  ROLES,
  FINDING_ID,
  TEMP_ID,
  AUDIT_TEMP_ID,
  now,
  ensureDir,
  writeTextAtomic,
  readText,
  gitHead,
  roleSlug,
  isRole,
  defaultConfig,
  defaultState,
  defaultFindings,
  loadConfig,
  loadState,
  loadFindings,
  saveConfig,
  saveState,
  saveFindings,
  canTriggerNewRound,
  roundEntry,
  ensureRound,
  completedRounds,
  reopenCurrentRound,
  lastAudit,
  auditReentryTarget,
  validateConfig,
  validateState,
  validateFindings,
  originalScope,
  isTerminal,
  coverage,
  convergenceReasons,
} = require("./lib/state");
const { writeViews, generatedReportFingerprint } = require("./lib/render");
const { hasAuthorization, authorizationReceipt, isFindingAction, wasAuthorized } = require("./lib/authorization");
const { gitFileMatchesHead, captureStagedBaseline, clearStagedBaseline } = require("./lib/staged-baseline");
const {
  validateProject,
  countRoundCandidates,
  validateRounds,
  auditEvidence,
  validateReplayEvidence,
  validateAdjudicationNotes,
  hasRedEvidence,
  validateImplementationNotes,
  validateMainAgentNotes,
  hasRepairChange,
  guardCommit,
  isAdjacentTestFile,
  hasFormalReproduction,
  isFormalTestFile,
  gitTracks,
  gitCommitIsAncestor,
  gitNameOnlyPaths,
  inside,
  verdictMatches,
  extractSection,
} = require("./lib/validate");

const REPEATABLE = new Set(["role-model", "test", "original-id", "adjacent-test", "failed-finding", "touched-file"]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let value = true;
    const equal = key.indexOf("=");
    if (equal >= 0) {
      value = key.slice(equal + 1);
      key = key.slice(0, equal);
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
      value = argv[index + 1];
      index += 1;
    }
    if (REPEATABLE.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else {
      flags[key] = value;
    }
  }
  return { flags, positionals };
}

function fail(message) {
  const error = new Error(message);
  error.userFacing = true;
  throw error;
}

function boolFlag(value, name, defaultValue = false) {
  if (value === undefined) return defaultValue;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  fail(`${name} 必须是 true 或 false`);
}

function intFlag(value, name) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    fail(`${name} 必须是非负整数`);
  }
  return Number(value);
}

function stringFlag(flags, name, { required = false, fallback = null } = {}) {
  const value = flags[name];
  if (value === undefined || value === true || String(value).trim() === "") {
    if (required) fail(`缺少 --${name}`);
    return fallback;
  }
  return String(value);
}

function projectRoot(flags) {
  return path.resolve(stringFlag(flags, "project", { fallback: process.cwd() }));
}

function loadAll(project) {
  const config = loadConfig(project);
  const state = loadState(project);
  const data = loadFindings(project);
  return { config, state, data };
}

function persist(project, config, state, data) {
  state.can_trigger_new_round = state.rounds_consumed < config.max_rounds;
  state.current_head = gitHead(project);
  if (state.current_phase === "round_decision") state.next_action = roundDecisionHint(project, config, state, data);
  saveState(project, state);
  saveFindings(project, data);
  writeViews(project, state, config, data);
}

function event(state, phase, nextAction) {
  state.current_phase = phase;
  state.last_completed_event = `entered ${phase}`;
  state.next_action = nextAction;
}

function initTemplates(project) {
  const baseline = path.join(project, EVIDENCE, "baseline.md");
  if (!fs.existsSync(baseline)) {
    writeTextAtomic(
      baseline,
      [
        "# Review Baseline",
        "",
        "## MVP Scope",
        "- Included: [TODO]",
        "- Explicitly excluded: [TODO]",
        "- Acceptance criteria and source: [TODO]",
        "- Design load or compatibility promises: [TODO]",
        "",
        "## System",
        "- Language/runtime and key dependencies: [TODO]",
        "- Entry points and critical data flows: [TODO]",
        "- External services and auth boundaries: [TODO]",
        "- Deployment model: [TODO]",
        "",
        "## Repository",
        "- Repository path: [TODO]",
        "- Branch: [TODO]",
        "- Baseline HEAD: [TODO]",
        "- Initial git status: [TODO]",
        "- Existing user changes: [TODO]",
        "",
        "## Test Scope / Regression Policy",
        "- Tiering mode: [TODO]",
        "- Full-suite duration: [TODO]",
        "- Baseline full result: [TODO]",
        "- Baseline full log: [TODO]",
        "- Expected test count: [TODO]",
        "- Full suite composition: [TODO]",
        "- Additional build/security checks and environment limits: none",
        "- Feature matrix: [TODO]",
        "- Focused test command: not_applicable: only required for batched mode",
        "- Impacted test command: [TODO]",
        "- Fast test command: [TODO; required only for progressive mode]",
        "- Fast test profile: [none | reduced-data | accelerated-time | virtual-clock | tmpfs | mixed; progressive required]",
        "- Fast profile semantics: [retained contracts; uncovered semantics; required when profile is scaled]",
        "- Long-running test policy: [TODO]",
        "- Long-running test inventory: [none | stable test IDs separated by commas; required for all modes]",
        "- Full runtime scale: [original time/data scale and critical resource conditions; not_applicable only when no long-running tests]",
        "- Time/volume scaling evidence: [TODO; use not_applicable when no scaling]",
        "- Code quality command: [project formatter/linter/type-check command or not_applicable: reason]",
        "- Code quality policy: [required before each repair commit; scope and any documented waiver]",
        "- Baseline code quality result: [pass | not_applicable]",
        "- Baseline code quality log: [path under .review-evidence/ or not_applicable]",
        "- Optimistic repair policy: off",
        "- Optimistic max active worktrees: 1",
        "- Optimistic eligible severities: P2,P3",
        "- Full test command: [TODO]",
        `- Review test root: ${DEFAULT_ROOT}`,
        "- Test file patterns: default",
        "<!-- 混合项目可按后缀分行配置 Adjacent test command .rs 等，见 references/evidence-structure.md。 -->",
        "- Adjacent test command: [TODO]",
        "- Adjacent selector flag:",
        "- High-risk paths: [TODO]",
        "- Verification default: batched 普通风险 P2/P3 逐项重放反例并登记专属相邻测试，不运行逐项回归；轮末对同一 HEAD 聚合相邻测试和 full，双门禁通过后升级 pass；progressive 普通 P2/P3 优先 focused，无法可靠选择时 impacted；P0/P1/high-risk/manual/main-agent/full-everywhere 逐项 full",
        "- Notes: [TODO]",
        "",
        "## Review",
        "- Started at: [TODO]",
        "- Assumptions: [TODO]",
        "- max_rounds: [见 review-config.json]",
        "",
        "## Recovery Guide Deployment",
        "- Target file: [TODO]",
        "- Mode: [TODO]",
        "- Marker: mvp-adversarial-review-loop-recovery-guide",
        "- Backup: [TODO]",
        "- Notes: [TODO]",
        "",
      ].join("\n")
    );
  }
  const screening = path.join(project, EVIDENCE, "screening-log.md");
  if (!fs.existsSync(screening)) {
    writeTextAtomic(
      screening,
      "# Screening Log\n\n按轮次记录候选去向、理由和独立的 Awareness 观察。轮末计数由 CLI 从 handoff、screening.json 和标准 finding 生成。\n"
    );
  }
}

async function commandInit(flags) {
  const project = projectRoot(flags);
  const evidence = path.join(project, EVIDENCE);
  for (const name of ["review-config.json", "state.json", "findings.json", "run-state.md", "render.json"]) {
    if (fs.existsSync(path.join(evidence, name))) {
      fail(`${name} 已存在；不能重复 init，请先归档或手动清理 .review-evidence/`);
    }
  }

  const assignments = [...(flags["role-model"] || [])];
  let maxRounds;
  let mode;
  if (boolFlag(flags.interactive, "interactive")) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("轮数与可选角色模型（例如 5 review=model-a repair=model-b，回车使用默认）: ");
    rl.close();
    const tokens = answer.trim().split(/\s+/).filter(Boolean);
    maxRounds = tokens.length && !tokens[0].includes("=") ? intFlag(tokens.shift(), "max-rounds") : 5;
    assignments.push(...tokens);
    mode = "interactive";
  } else {
    if (flags["max-rounds"] === undefined) fail("缺少 --max-rounds（或使用 --interactive）");
    if (!boolFlag(flags["user-confirmed"], "user-confirmed")) {
      fail("缺少 --user-confirmed=true：必须先向用户确认 max_rounds");
    }
    maxRounds = intFlag(flags["max-rounds"], "max-rounds");
    mode = "agent_declared";
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 2) fail("max_rounds 必须是 >= 2 的整数");

  const models = {};
  for (const assignment of assignments) {
    const cut = typeof assignment === "string" ? assignment.indexOf("=") : -1;
    if (cut < 1) fail("--role-model 使用 ROLE=MODEL 格式");
    const role = modelRole(assignment.slice(0, cut));
    if (!role) fail("未知模型角色，可选：" + MODEL_ROLES.join(", "));
    if (Object.hasOwn(models, role)) fail(`重复设置模型角色：${role}`);
    models[role] = assignment.slice(cut + 1).trim();
  }
  const cleanRounds = flags["clean-rounds"] === undefined ? 2 : intFlag(flags["clean-rounds"], "clean-rounds");
  const config = defaultConfig(project, maxRounds, mode, models, cleanRounds);
  const configErrors = validateConfig(config);
  if (configErrors.length) fail(configErrors.join("; "));
  if (gitOutput(project, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]) !== "true") {
    fail("请从被评审项目的 Git 工作树根目录初始化");
  }
  ensureDir(evidence);
  const state = defaultState(config);
  const data = defaultFindings();
  saveConfig(project, config);
  saveState(project, state);
  saveFindings(project, data);
  initTemplates(project);
  writeViews(project, state, config, data);
  console.log(`initialized review run with max_rounds=${maxRounds} clean_rounds=${cleanRounds} (${mode})`);
}

function commandModelFor(flags) {
  const role = modelRole(stringFlag(flags, "role", { required: true }));
  if (!role) fail("未知模型角色，可选：" + MODEL_ROLES.join(", "));
  const models = loadConfig(projectRoot(flags)).role_models;
  const errors = validateRoleModels(models);
  if (errors.length) fail(errors.join("; "));
  const model = models[role] ?? (isRole(role) ? models.review : undefined);
  console.log(JSON.stringify({ role, model: model ?? null }));
}

function commandStatus(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (boolFlag(flags.json, "json")) {
    console.log(JSON.stringify({ config, state, findings: data.findings }, null, 2));
    return;
  }
  const cov = coverage(data);
  console.log(`phase=${state.current_phase} round=${state.current_round}/${config.max_rounds} consumed=${state.rounds_consumed} status=${state.overall_status}`);
  console.log(`active_finding=${state.active_finding || "none"} next_action=${state.next_action}`);
  console.log(`findings=${data.findings.length} coverage=${cov.adjusted_percent === null ? "N/A" : `${cov.adjusted_percent}%`}`);
}

function commandNewInbox(flags) {
  const project = projectRoot(flags);
  const { state } = loadAll(project);
  if (!["review", "adjudication"].includes(state.current_phase)) fail("new-inbox 只能用于 review 或未关轮的 adjudication");
  const round = intFlag(flags.round, "round");
  if (round !== state.current_round) fail(`round 必须是当前轮 ${state.current_round}`);
  const role = String(stringFlag(flags, "role", { required: true })).toUpperCase();
  const tempId = String(stringFlag(flags, "temp-id", { required: true })).toUpperCase();
  if (!isRole(role)) fail(`未知角色：${role}`);
  if (!TEMP_ID.test(tempId)) fail(`临时 ID 非法：${tempId}`);
  if (tempId.split("-")[0] !== role) fail(`临时 ID 前缀必须是 ${role}-`);
  if (state.current_phase === "adjudication") {
    const entry = roundEntry(state, round);
    if (entry?.status !== "in_progress" || !entry.roles.includes(role)) fail("裁决时只能为当前未关闭轮次的已登记角色补建 inbox");
  }
  const dir = path.join(project, EVIDENCE, `round-${round}`, "inbox", roleSlug(role), tempId);
  ensureDir(dir);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(metaPath)) {
    const meta = {
      round,
      role,
      role_slug: roleSlug(role),
      temp_id: tempId,
      created_at: now(),
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  }
  const handoffPath = path.join(dir, "handoff.json");
  if (!fs.existsSync(handoffPath)) {
    const handoff = {
      review_status: "pending",
      round: String(round),
      role_slug: roleSlug(role),
      scope_checked: "",
      commands: [],
      findings: [],
      blockers: [],
      uncovered_paths: [],
    };
    fs.writeFileSync(handoffPath, JSON.stringify(handoff, null, 2) + "\n", "utf8");
  }
  console.log(path.relative(project, dir).split(path.sep).join("/"));
}

function retireRegressionGate(round) {
  if (round.regression_gate) round.regression_gate_attempts.push(round.regression_gate);
  round.regression_gate = null;
}

function checkGateRetry(round, status) {
  if (round.gate_failure_pending) fail("先 advance --to adjudication，登记失败候选并裁决，重新关轮后再测");
  if (status !== "pass") round.gate_revision = (round.gate_revision ?? 0) + 1;
  if (status === "fail") round.gate_failure_pending = true;
}

function commandRecordAdjacentBatch(flags, final = false) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const scope = final ? "all" : "round";
  if (state.current_phase !== "round_decision") fail(`record-${final ? "final-" : ""}adjacent-batch 只能在 round_decision 阶段使用`);
  const round = roundEntry(state, state.current_round);
  if (!round) fail("当前轮次不存在");
  const attempt = final ? intFlag(flags.attempt, "attempt") : null;
  if (final) {
    if (state.rounds_consumed < 2) fail("至少完成 2 轮常规评审后才能登记终审前聚合批测");
    if (attempt !== state.final_audit_attempt + 1 || attempt > 3) fail(`attempt 必须是下一次终审编号 ${state.final_audit_attempt + 1}`);
    const errors = [];
    testPolicy.validateAdjacentPromotions(project, state, data, errors);
    if (errors.length) fail(errors.join("; "));
  }
  const { policy, errors } = testPolicy.parseBaselinePolicy(project);
  if (errors.length) fail(errors.join("; "));
  const paths = final ? testPolicy.adjacentTestPaths(state, project) : testPolicy.roundAdjacentPaths(state, round.round);
  if (!paths.length) fail(`adjacent-plan --scope ${scope} 没有待执行的相邻测试`);
  checkAdjacentFiles(project, paths, policy.layout);
  const status = stringFlag(flags, "status", { required: true });
  const current = adjacentRuns.snapshot(project, paths);
  if (status === "pass" && !projectClean(project, policy.layout)) {
    fail("登记 adjacent pass 前工作区必须保持干净，核对源码或 index 改动后重跑 run-adjacent");
  }
  const batch = {
    ...(final && { attempt, round: round.round }),
    status, reason: stringFlag(flags, "reason"), test_paths: paths, ...current,
  };
  const single = ["command", "exit-status", "tree-hash", "tested-commit", "log", "test-count", "failed-count"];
  if (status === "blocked") {
    if ([...single, "runs", "counts", "failed-finding"].some(key => flags[key] !== undefined)) {
      fail("blocked 只需 --reason，不得混用运行结果参数");
    }
  } else if (status === "inconclusive" && flags.runs === undefined && flags.counts === undefined &&
      single.every(key => flags[key] === undefined) && flags["failed-finding"] === undefined) {
    if (!batch.reason) fail("未运行的 inconclusive 批测必须提供 --reason");
    batch.failures = [];
  } else {
    if (status === "pass" && (flags.runs === undefined || flags.counts === undefined)) {
      fail("通过的相邻批测必须使用 run-adjacent 生成 runs.json，再用 --runs 和 --counts 登记");
    }
    batch.failures = (flags["failed-finding"] || []).map(id => String(id).toUpperCase());
    if (flags.runs !== undefined || flags.counts !== undefined) {
      if (single.some(key => flags[key] !== undefined)) fail("--runs 和 --counts 不得与单命令参数混用");
      Object.assign(batch, adjacentRuns.readRuns(project, stringFlag(flags, "runs", { required: true }),
        stringFlag(flags, "counts", { required: true }), scope, round, attempt, current));
    } else {
      if (status === "pass") fail("通过的相邻批测必须使用 run-adjacent 生成 runs.json");
      if (stringFlag(flags, "tested-commit", { required: true }) !== current.tested_commit) fail("相邻批测必须在当前 HEAD 上运行");
      if (stringFlag(flags, "tree-hash", { required: true }).toLowerCase() !== current.tree_hash) fail("tree-hash 必须匹配 tested-commit 的 tree");
      Object.assign(batch, {
        command: stringFlag(flags, "command", { required: true }),
        exit_status: intFlag(flags["exit-status"], "exit-status"),
        log: stringFlag(flags, "log", { required: true }),
        test_count: intFlag(flags["test-count"], "test-count"),
        failed_count: intFlag(flags["failed-count"], "failed-count"),
      });
      const file = testPolicy.resolveEvidencePath(project, batch.log, errors, "adjacent batch log");
      if (file) batch.log_sha256 = testPolicy.sha256File(file);
    }
    testPolicy.validateBatchPlan(policy, paths, batch, "adjacent-plan --scope " + scope, errors);
  }
  testPolicy.validateBatchResult(batch, paths, state, errors);
  errors.push(...testPolicy.validateAdjacentLog(project, batch, state));
  testPolicy.validateAdjacentHistory(project, state, errors, batch);
  if (errors.length) fail(errors.join("; "));
  checkGateRetry(round, status);

  const batches = state.final_audit.preflight_batches;
  const previous = final ? batches.find(item => item.attempt === attempt) : round.adjacent_batch;
  if (previous) archiveAdjacentBatch(testPolicy.adjacentReportPath(project, previous.round ?? round.round, attempt), previous, batch);
  if (final) {
    if (previous) batches[batches.indexOf(previous)] = batch;
    else batches.push(batch);
  } else {
    round.adjacent_batch = batch;
    for (const finding of data.findings) {
      if (finding.adjacent_round === round.round && ["pass", "batch_pending"].includes(finding.verification) && finding.adjacent_tests?.length) {
        finding.adjacent_status = status;
      }
    }
  }
  if (status === "fail") {
    state.last_full_run = null;
    if (round.regression_gate?.status === "pass") retireRegressionGate(round);
  }
  const report = testPolicy.adjacentReportPath(project, round.round, attempt);
  writeTextAtomic(report, testPolicy.adjacentReportText(batch));
  persist(project, config, state, data);
  console.log(`recorded ${final ? "final adjacent batch for attempt " + attempt : "adjacent batch for round " + round.round}: ${status}`);
}

function archiveAdjacentBatch(report, previous, pending) {
  const heading = previous.attempt ? "Reviewctl Final Adjacent Batch Evidence" : "Reviewctl Adjacent Batch Evidence";
  if (!fs.existsSync(report)) fail("重跑前须保留上次批测报告：" + report);
  const { copiedReport, replaced, next } = testPolicy.adjacentArchives(report, previous, pending);
  if (replaced) return;
  const parsed = testPolicy.parseJsonSection(readText(report), heading, report);
  if (parsed.errors.length) fail(parsed.errors.join("; "));
  if (JSON.stringify(parsed.value) !== JSON.stringify(previous)) fail("上次 adjacent-batch.md 与 state.json 不一致，不能归档");
  if (!copiedReport) fs.copyFileSync(report, next, fs.constants.COPYFILE_EXCL);
}

// A retry after interruption may finish an identical archive, never replace it.
function archiveEvidence(project, source, destination) {
  try {
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!fs.lstatSync(destination).isFile() || testPolicy.sha256File(source) !== testPolicy.sha256File(destination)) {
      fail(`已有不同的归档证据：${destination}`);
    }
  }
  return path.relative(project, destination).replace(/\\/g, "/");
}

// A pointer to the last recorded full run. Keep the original evidence and log in place.
function rememberFullRun(project, state, source, evidenceFile, run) {
  state.last_full_run = {
    source,
    tested_commit: run.tested_commit,
    evidence_file: evidenceFile,
    evidence_sha256: testPolicy.sha256File(path.resolve(project, evidenceFile)),
    log_sha256: testPolicy.sha256File(path.resolve(project, run.log)),
    baseline_sha256: testPolicy.sha256File(path.join(project, EVIDENCE, "baseline.md")),
  };
}

function commandRecordRoundRegression(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "round_decision") fail("record-round-regression 只能在 round_decision 阶段使用");
  const policy = testPolicy.parseBaselinePolicy(project);
  if (policy.errors.length) fail(policy.errors.join("; "));
  if (!testPolicy.usesRoundFullGate(policy.policy)) fail("record-round-regression 只用于 progressive 或 batched 模式");
  const round = roundEntry(state, state.current_round);
  if (!round) fail("当前轮次不存在");
  const reuse = boolFlag(flags.reuse, "reuse");
  if (reuse && [flags.status, flags.evidence, flags.reason].some((value) => value !== undefined)) fail("--reuse 必须单独使用");
  const receipt = reuse ? state.last_full_run : null;
  if (reuse && (!receipt || !(receipt.source === "baseline" || /^round-\d+$/.test(receipt.source) || FINDING_ID.test(receipt.source)) ||
      ![receipt.evidence_sha256, receipt.log_sha256, receipt.baseline_sha256].every((digest) => /^[a-f0-9]{64}$/.test(digest)))) {
    fail("没有可复用的 full 记录，请在当前 HEAD 运行 full");
  }
  if (reuse && receipt.tested_commit !== gitHead(project)) fail("已有 full 对应不同 HEAD，请重新运行 full");
  const status = reuse ? "pass" : stringFlag(flags, "status", { required: true });
  if (!["pass", "fail", "inconclusive"].includes(status)) fail("status 必须是 pass、fail 或 inconclusive");
  if (status !== "inconclusive" && !projectClean(project, policy.policy.layout)) {
    fail("轮末 full 运行或登记期间项目工作树有未提交改动，不能登记 pass/fail；清理或提交后重跑");
  }
  const evidenceFlag = receipt?.evidence_file || stringFlag(flags, "evidence", { fallback: null });
  if (status !== "inconclusive" && !evidenceFlag) fail("缺少 --evidence");
  const inputPath = evidenceFlag ? path.resolve(project, evidenceFlag) : null;
  let run;
  let inputRelative = null;
  let evidenceHash = null;
  if (status === "inconclusive" && (!inputPath || !fs.existsSync(inputPath))) {
    run = { status: "not_run", command: policy.policy.fullCommand };
  } else {
    const evidenceErrors = [];
    inputRelative = path.relative(project, inputPath).replace(/\\/g, "/");
    testPolicy.resolveEvidencePath(project, inputRelative, evidenceErrors, "regression evidence");
    if (evidenceErrors.length) fail(evidenceErrors.join("; "));
    const text = readText(inputPath);
    if (reuse && FINDING_ID.test(receipt.source)) {
      const parsed = testPolicy.parseJsonSection(text, "Reviewctl Verification Evidence", "verification evidence");
      if (parsed.errors.length) fail(parsed.errors.join("; "));
      run = parsed.value.full_test_suite;
    } else {
      try { run = JSON.parse(text)?.full_suite; } catch (error) { fail(`evidence JSON 无效：${error.message}`); }
    }
    if (!run || typeof run !== "object") fail("evidence 必须包含 full_suite 对象");
    if (!reuse) evidenceHash = testPolicy.sha256File(inputPath);
    if (run.tested_commit && run.tested_commit !== gitHead(project)) fail("轮末 full 必须在当前 HEAD 上运行");
  }
  if (status !== "inconclusive" && typeof run.tested_commit !== "string") fail("evidence 必须包含 tested_commit");
  if (status === "inconclusive" && !stringFlag(flags, "reason", { fallback: null })) fail("inconclusive 必须提供 --reason");
  if (status === "inconclusive" && run.status === "not_run") {
    run.tested_commit = null;
    run.exit_status = null;
    run.tree_hash_before = null;
    run.tree_hash_after = null;
  }
  let logHash = null;
  if (typeof run.log === "string") {
    const logErrors = [];
    const logPath = testPolicy.resolveEvidencePath(project, run.log, logErrors, "regression log");
    if (logErrors.length) fail(logErrors.join("; "));
    if (!reuse) logHash = testPolicy.sha256File(logPath);
  }
  const gate = {
    status,
    command: run.command,
    tested_commit: run.tested_commit || gitHead(project),
    tree_hash: run.tree_hash_after,
    evidence_file: inputRelative,
    evidence_sha256: reuse ? receipt.evidence_sha256 : evidenceHash,
    ...(reuse && { reused_from: receipt.source, baseline_sha256: receipt.baseline_sha256 }),
    run,
    log_sha256: reuse ? receipt.log_sha256 : logHash,
    reason: stringFlag(flags, "reason", { fallback: null }),
    recorded_at: now(),
  };
  if (!reuse && run.log) {
    const previous = state.rounds.flatMap(item => [item.regression_gate, ...item.regression_gate_attempts]);
    const logs = [...previous.map(gate => gate?.run?.log), ...testPolicy.findingLogs(project, data)];
    if (logs.some(log => testPolicy.sameRunLog(project, run.log, log)) ||
        previous.some(item => testPolicy.sameEvidenceFile(project, item?.evidence_file, inputRelative))) {
      fail("轮末实跑需要新的独立日志和证据文件，已有运行只能通过 --reuse 引用");
    }
  }
  const checkErrors = [];
  testPolicy.validateRoundRegression(project, { ...round, regression_gate: gate }, checkErrors, { baseline: policy });
  if (checkErrors.length) fail(checkErrors.join("; "));

  checkGateRetry(round, status);
  if (reuse && FINDING_ID.test(receipt.source)) {
    // Re-adjudication can replace a live verification report in a later round.
    gate.evidence_file = archiveEvidence(project, inputPath,
      path.join(path.dirname(inputPath), `verification-full-${gate.evidence_sha256}.md`));
  }
  retireRegressionGate(round);
  round.regression_gate = gate;
  if (!reuse && status === "pass") rememberFullRun(project, state, `round-${round.round}`, inputRelative, run);
  if (status !== "pass") state.last_full_run = null;
  persist(project, config, state, data);
  console.log(`recorded ${policy.policy.tieringMode} full regression for round ${state.current_round}: ${status}`);
}

function commandAdjacentPlan(flags, positionals, execute = false) {
  const project = projectRoot(flags);
  const state = loadState(project);
  const scope = stringFlag(flags, "scope", { fallback: "round" });
  if (!["round", "all"].includes(scope)) fail("scope 必须是 round 或 all");
  const policy = testPolicy.parseBaselinePolicy(project);
  if (policy.errors.length) fail(policy.errors.join("; "));
  const paths = scope === "round" ? testPolicy.roundAdjacentPaths(state, state.current_round) : testPolicy.adjacentTestPaths(state, project);
  checkAdjacentFiles(project, paths, policy.policy.layout);
  const groups = testPolicy.adjacentGroups(policy.policy, paths);
  const plan = { scope, test_paths: paths, command: groups.length === 1 ? groups[0].command : null, groups };
  if (!execute) return console.log(JSON.stringify(plan, null, 2));
  if (positionals.length || Object.keys(flags).some(key => !["project", "scope", "out", "shell"].includes(key))) {
    fail("run-adjacent 仅接受 --project、--scope、--out 和 --shell，命令取自 adjacent-plan");
  }
  if (state.current_phase !== "round_decision" || roundEntry(state, state.current_round)?.gate_failure_pending) {
    fail("请在 round_decision 且已完成失败裁决后运行批测");
  }
  if (scope === "all" && (state.rounds_consumed < 2 || state.final_audit_attempt >= 3)) fail("当前不能执行终审前聚合批测");
  adjacentRuns.executePlan(project, state, policy.policy, plan, stringFlag(flags, "out", { required: true }),
    stringFlag(flags, "shell", { required: flags.shell !== undefined }) ?? undefined, commandRunLogged);
}

function commandPromoteAdjacentTest(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "round_decision") fail("promote-adjacent-test 只能在 round_decision 阶段使用");
  const test = stringFlag(flags, "test", { required: true });
  const target = findingById(data, stringFlag(flags, "finding", { required: true }));
  const formal = stringFlag(flags, "formal-test", { required: true });
  const entry = state.adjacent_registry.find((item) => item.test_path === test);
  if (!entry || roundEntry(state, entry.round)?.adjacent_batch?.status !== "pass") fail("只能升级已通过轮末批测的已登记相邻测试");
  checkAdjacentFiles(project, [test], testPolicy.readLayout(project));
  if (state.adjacent_promotions.some((item) => item.test_path === test && !item.invalidated_at)) fail("该相邻测试已经升级");
  if (!target || target.verification !== "pass" || !(target.test_files || []).includes(formal)) fail("目标必须是已验证 finding 的正式回归测试");
  if (!gitFileMatchesHead(project, formal)) fail("正式回归测试必须已提交并匹配 HEAD");
  state.adjacent_promotions.push({
    test_path: test, test_sha256: testPolicy.sha256File(path.resolve(project, test)),
    finding_id: target.id, formal_test: formal, commit: gitHead(project),
    formal_sha256: testPolicy.sha256GitFile(project, "HEAD", formal),
    reason: stringFlag(flags, "reason", { required: true }), at: now(),
  });
  persist(project, config, state, data);
  console.log(`promoted adjacent test: ${test} -> ${formal}`);
}

function findingById(data, id) {
  return data.findings.find((finding) => finding.id === id) || null;
}


function auditFindingsFor(data, audit) {
  return data.findings.filter(
    (finding) => finding.source === "final-audit" && finding.audit_attempt === audit.attempt
  );
}

function auditCountSatisfied(data, audit) {
  return auditFindingsFor(data, audit).length >= audit.new_issues;
}

function assertAuditCount(data, audit, context) {
  const recorded = auditFindingsFor(data, audit).length;
  if (recorded < audit.new_issues) {
    fail(
      `${context}：最终审计报告了 ${audit.new_issues} 个新问题，但只记录了 ${recorded} 个 finding；先补齐裁决`
    );
  }
}

const DEFERRED_DECISIONS = { include: "accepted", continue: "deferred", reject: "rejected" };

function needsDeferredReview(finding, round, decision = finding?.decision) {
  // A repair can return to adjudication after include changed the decision.
  return finding && decision !== "needs-evidence" && Number(finding.id.match(FINDING_ID)?.[1]) < round &&
    (finding.decision === "deferred" || finding.deferred_review_round === round);
}

function commandRecordDeferredReview(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "adjudication") fail("record-deferred-review 只能在 adjudication 阶段使用");
  const id = stringFlag(flags, "id", { required: true }).toUpperCase();
  const finding = findingById(data, id);
  const action = stringFlag(flags, "action", { required: true });
  if (!DEFERRED_REVIEW_ACTIONS.includes(action)) fail("--action 必须是 include、continue 或 reject");
  if (!needsDeferredReview(finding, state.current_round)) fail(`${id} 必须是更早轮次的 deferred finding`);
  if (finding.decision !== "deferred" && !(finding.deferred_review_action === "include" && action === "reject")) {
    fail(`${id}: 变更已复核的裁决请使用 record-finding 并附复核结论和理由`);
  }
  const reason = stringFlag(flags, "reason", { required: true });
  if (action === "continue") {
    if (flags["challenge-result"] !== undefined || flags["reproduced-by"] !== undefined) {
      fail("continue 保留原复现和挑战信息，更新证据时请使用 record-finding");
    }
    // No new reproduction, challenge or implementation. Preserve the original receipts.
    recordReview(finding, state.current_round, action, reason);
    persist(project, config, state, data);
    console.log(`reviewed ${id} in round ${state.current_round}: continue`);
    return;
  }
  const include = action === "include";
  if (include && flags["reproduced-by"] !== undefined) {
    fail("include 沿用原复现及其授权凭据，新复现请使用 record-finding");
  }
  commandRecordFinding({
    project, id, role: finding.role, severity: finding.severity, source: finding.source,
    "original-id": finding.original_ids, "audit-attempt": finding.audit_attempt ?? undefined,
    "change-origin": finding.change_origin, decision: include ? "accepted" : "rejected",
    reproduced: String(include), "reproduction-status": include ? "reproduced" : "not-reproduced",
    "deferred-review-action": action, "deferred-review-reason": reason,
    "challenge-required": String(finding.challenge_required === true),
    "challenge-result": flags["challenge-result"] ?? (finding.challenge_result === "none" ? undefined : finding.challenge_result),
    "reproduced-by": flags["reproduced-by"] ?? finding.reproduced_by,
  }, { reuseDeferredReplay: include });
}

function recordReview(finding, round, action, reason) {
  finding.deferred_review_action = action;
  finding.deferred_review_reason = reason;
  finding.deferred_review_round = round;
  finding.deferred_reviewed_at = now();
  finding.updated_at = finding.deferred_reviewed_at;
}

// Keep collecting independent field errors until a prerequisite is missing.
// Never persist state, archive an attempt, or read an unchecked path on error.
function registrationFields(flags, template) {
  const errors = [];
  function parse(read, fallback) {
    try { return read(); }
    catch (error) {
      if (!error.userFacing) throw error;
      errors.push(error.message);
      return fallback;
    }
  }
  return {
    errors,
    required: name => parse(() => stringFlag(flags, name, { required: true }), ""),
    boolean: name => parse(() => boolFlag(flags[name], name), false),
    integer: name => parse(() => intFlag(flags[name], name), null),
    check() {
      if (errors.length) fail([...new Set(errors), "模板见 references/" + template].join("\n- "));
    },
  };
}

function commandRecordFinding(flags, { reuseDeferredReplay = false } = {}) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "adjudication") fail("record-finding 只能在 adjudication 阶段使用");
  const { errors, required, boolean, integer, check } = registrationFields(flags, "agent-prompts.md（Reviewctl Replay Evidence）和 references/evidence-structure.md（Finding 记录）");
  const id = required("id").toUpperCase();
  const match = id.match(FINDING_ID);
  if (id && !match) errors.push(`finding ID 非法：${id}，例如 R1-F001-FUNC`);
  const existingFinding = findingById(data, id);
  if (match && !existingFinding && Number(match[1]) !== state.current_round) {
    errors.push(`新 finding ID 的轮次必须是当前轮 ${state.current_round}`);
  }
  const role = required("role").toUpperCase();
  if (role && !isRole(role)) errors.push(`未知角色：${role}，可选 ${Object.keys(ROLES).join("|")}`);
  if (role && match && match[3] !== role) errors.push(`finding ID 的类别 ${match[3]} 与 role ${role} 不一致`);

  const severity = required("severity").toUpperCase();
  if (severity && !SEVERITIES.includes(severity)) errors.push(`severity 非法：${severity}，可选 ${SEVERITIES.join("|")}`);
  const decision = required("decision");
  if (decision && !DECISIONS.includes(decision)) errors.push(`decision 非法：${decision}，可选 ${DECISIONS.join("|")}`);
  const source = stringFlag(flags, "source", { fallback: "review" });
  if (!SOURCES.includes(source)) errors.push("source 必须是 review 或 final-audit");
  const auditAttempt = flags["audit-attempt"] === undefined ? null : integer("audit-attempt");
  if (source === "final-audit" && auditAttempt === null) {
    errors.push("final-audit finding 必须提供 --audit-attempt");
  }
  const reproduced = boolean("reproduced");
  const mergeConflict = boolean("merge-conflict");
  const reproductionStatus = required("reproduction-status");
  if (reproductionStatus && !["reproduced", "not-reproduced", "blocked", "not_run"].includes(reproductionStatus)) {
    errors.push("--reproduction-status 必须是 reproduced|not-reproduced|blocked|not_run");
  }
  const changeOrigin = stringFlag(flags, "change-origin", { fallback: "undetermined" });
  if (!CHANGE_ORIGINS.includes(changeOrigin)) errors.push(`change-origin 非法：${changeOrigin}，可选 ${CHANGE_ORIGINS.join("|")}`);
  if (decision && decision !== "needs-evidence" && changeOrigin === "undetermined") {
    errors.push("非 needs-evidence 的 finding 必须提供 --change-origin regression|pre-existing");
  }

  if (reproduced && reproductionStatus !== "reproduced") errors.push("reproduced=true 时 reproduction-status 必须是 reproduced");
  if (!reproduced && reproductionStatus === "reproduced") errors.push("reproduced=false 时 reproduction-status 不能是 reproduced");
  if (decision === "accepted" && (!reproduced || reproductionStatus !== "reproduced")) {
    errors.push("accepted 必须有 reproduced=true 和 reproduction-status=reproduced");
  }
  if (decision === "rejected" && (reproduced || reproductionStatus !== "not-reproduced")) {
    errors.push("rejected 必须有 reproduced=false 和 reproduction-status=not-reproduced");
  }
  if (decision === "deferred" && (!reproduced || reproductionStatus !== "reproduced")) {
    errors.push("deferred 必须已复现");
  }

  const needsClarity = stringFlag(flags, "needs-evidence-clarity", {
    fallback: decision === "needs-evidence" && reproduced ? "origin_unknown" : null,
  });
  if (decision === "needs-evidence") {
    const error = needsEvidenceError({ severity, reproduced, reproduction_status: reproductionStatus,
      change_origin: changeOrigin, needs_evidence_clarity: needsClarity });
    if (error) errors.push(error);
  }
  const deferredReason = stringFlag(flags, "deferred-reason", { fallback: null });
  const dispositionPlan = stringFlag(flags, "disposition-plan", { fallback: null });
  if (decision === "deferred" && (!deferredReason || !dispositionPlan)) {
    errors.push("deferred 必须提供 --deferred-reason 和 --disposition-plan");
  }
  const deferredReviewAction = stringFlag(flags, "deferred-review-action", { fallback: null });
  const deferredReviewReason = stringFlag(flags, "deferred-review-reason", { fallback: null });
  const isPriorDeferred = needsDeferredReview(existingFinding, state.current_round, decision);
  if (isPriorDeferred) {
    if (!deferredReviewAction) {
      errors.push(`${id}: 复核更早轮次的 deferred 必须提供 --deferred-review-action include|continue|reject`);
    } else if (!DEFERRED_REVIEW_ACTIONS.includes(deferredReviewAction)) {
      errors.push("deferred-review-action 必须是 include、continue 或 reject");
    }
    if (!deferredReviewReason) {
      errors.push(`${id}: 复核更早轮次的 deferred 必须提供 --deferred-review-reason`);
    }
    const expectedDecision = DEFERRED_DECISIONS[deferredReviewAction];
    if (expectedDecision && decision !== expectedDecision) {
      errors.push(`${id}: deferred-review-action=${deferredReviewAction} 需要 --decision ${expectedDecision}`);
    }
  } else if (deferredReviewAction || deferredReviewReason) {
    if (decision === "needs-evidence") errors.push("needs-evidence 请按实际证据登记，不传 deferred 复核参数");
    errors.push("--deferred-review-action/--deferred-review-reason 只能用于复核更早轮次的 deferred finding");
  }

  const challengeFlag = boolean("challenge-required");
  const challengeRequired =
    challengeFlag || (decision === "accepted" && ["P0", "P1"].includes(severity));
  const challengeSkipped = hasAuthorization(state, "skip-mandatory-challenge", id);
  const providedChallenge = stringFlag(flags, "challenge-result", { fallback: null });
  const challengeResult =
    providedChallenge || (challengeRequired && challengeSkipped ? "skipped" : "none");
  const reproducedBy = stringFlag(flags, "reproduced-by", { fallback: "agent" });
  if (!["agent", "main-agent"].includes(reproducedBy)) {
    errors.push("reproduced-by 必须是 agent 或 main-agent");
  }
  const replayAction = "main-agent-reproduction";
  let replayReceipt;
  if (reproducedBy === "main-agent") {
    if (reuseDeferredReplay) {
      const receipts = existingFinding.authorization_receipts;
      if (!wasAuthorized(state, replayAction, id, receipts)) errors.push("原复现缺少有效的主代理授权凭据");
      replayReceipt = receipts?.[replayAction];
    } else {
      replayReceipt = authorizationReceipt(state, replayAction, id);
      if (!replayReceipt) errors.push("主代理复现前必须先用 reviewctl authorize 记录该 finding 的用户授权");
    }
  }
  const validChallenge = ["supports", "disputes", "inconclusive", "skipped"].includes(challengeResult);
  if (challengeRequired && !validChallenge) {
    errors.push("必须挑战项需要 --challenge-result supports|disputes|inconclusive（或先授权 skip-mandatory-challenge）");
  } else if ((!validChallenge && challengeResult !== "none") || (flags["challenge-result"] !== undefined && !providedChallenge)) {
    errors.push("--challenge-result 必须是 none|supports|disputes|inconclusive|skipped");
  }
  if (challengeResult === "skipped" && !challengeSkipped) {
    errors.push("challenge-result=skipped 需要先授权 skip-mandatory-challenge");
  }

  const originalIds = Array.isArray(flags["original-id"])
    ? flags["original-id"]
    : flags["original-id"]
      ? [flags["original-id"]]
      : [];
  if (originalIds.length === 0) errors.push("缺少 --original-id");
  if (source === "final-audit" && auditAttempt !== null) {
    const audit = state.final_audit.attempts.find(item => item.attempt === auditAttempt);
    if (!audit) errors.push(`不存在 final-audit attempt ${auditAttempt}`);
    else if (originalIds.length !== 1 || !audit.full_evidence?.candidate_ids?.includes(String(originalIds[0]).toUpperCase())) {
      errors.push(`终审 finding 必须对应 attempt ${auditAttempt} 中的一个 FA 候选，收到 ${originalIds.join(", ")}`);
    }
  }
  const seenOriginalIds = new Set();
  for (const original of originalIds) {
    const normalized = String(original).toUpperCase();
    if (!TEMP_ID.test(normalized) && !AUDIT_TEMP_ID.test(normalized)) {
      errors.push(`original-id 非法（需要 ROLE-001 或 FA-001）：${original}`);
      continue;
    }
    if (seenOriginalIds.has(normalized)) errors.push(`original-id 重复：${normalized}`);
    seenOriginalIds.add(normalized);
    if (TEMP_ID.test(normalized)) {
      if (role && normalized.split("-")[0] !== role) {
        errors.push(`original-id ${normalized} 的前缀必须与 role ${role} 一致；跨角色重复请记录在 screening-log.md`);
      }
      if (source === "final-audit") errors.push("final-audit finding 必须使用 FA-001 形式的 original-id");
    } else if (source !== "final-audit") {
      errors.push("FA-001 形式的 original-id 只能用于 --source final-audit");
    }
    if (!match) continue;
    const scope = TEMP_ID.test(normalized)
      ? `round-${match[1]}`
      : `attempt-${auditAttempt || "unknown"}`;
    const duplicate = data.findings.find(
      (item) =>
        item.id !== id &&
        (item.original_ids || []).includes(normalized) &&
        originalScope(normalized, item) === scope
    );
    if (duplicate) errors.push(`original-id ${normalized} 已属于 ${duplicate.id}（同一轮/同一审计尝试）`);
  }

  if (!match) check();
  const evidenceDir = path.join(project, EVIDENCE, `round-${match[1]}`, id);
  const relative = path.relative(project, evidenceDir);
  if (path.resolve(project, stringFlag(flags, "evidence-dir", { fallback: relative })) !== evidenceDir) {
    errors.push(`evidence-dir 必须是 ${relative.split(path.sep).join("/")}`);
  }
  if (!fs.statSync(evidenceDir, { throwIfNoEntry: false })?.isDirectory()) {
    errors.push(`evidence-dir 不存在：${relative}`);
    check();
  }
  for (const name of ["counterexample.md", "adjudication.md"]) {
    if (!fs.statSync(path.join(evidenceDir, name), { throwIfNoEntry: false })?.isFile()) errors.push(`缺少 ${name}`);
  }
  const adjudication = path.join(evidenceDir, "adjudication.md");
  if (fs.statSync(adjudication, { throwIfNoEntry: false })?.isFile()) {
    validateMainAgentNotes(evidenceDir, { id, reproduced_by: reproducedBy }, errors);
    validateAdjudicationNotes({ id, decision }, readText(adjudication), errors);
  }
  if (decision !== "needs-evidence" || reproduced) {
    if (!fs.readdirSync(evidenceDir).some(file => file === "manual-steps.md" || /^reproduce\..+$/i.test(file))) {
      errors.push("缺少 reproduce.* 或 manual-steps.md");
    }
    validateReplayEvidence(project, evidenceDir, id, errors, reproductionStatus);
  }
  check();
  const replayFile = path.join(evidenceDir, "replay-review.md");
  if (reuseDeferredReplay && existingFinding.deferred_replay_sha256 !== testPolicy.sha256File(replayFile)) {
    fail("include 只能沿用原复现，缺少原始哈希或报告已变更，请使用 record-finding");
  }
  let finding = existingFinding;
  const isNew = !finding;
  if (!finding) {
    finding = {
      id,
      verification: "pending",
      implementation_status: "none",
      commit: null,
      test_files: [],
      adjacent_tests: [],
      adjacent_reason: null,
      adjacent_status: "not_required",
      adjacent_round: null,
      verification_attempts: 0,
      unresolved: false,
      unresolved_reason: null,
      verified_at: null,
      deferred_review_action: null,
      deferred_review_reason: null,
      deferred_review_round: null,
      deferred_reviewed_at: null,
      created_at: now(),
    };
    data.findings.push(finding);
  } else {
    const existingSource = finding.source || "review";
    if (existingSource !== source) {
      fail(`${id}: 已存在 finding 的 source 不能从 ${existingSource} 改为 ${source}`);
    }
    if ((finding.audit_attempt || null) !== (source === "final-audit" ? auditAttempt : null)) {
      fail(`${id}: 已存在 finding 的 audit_attempt 不能改变`);
    }
    for (const promotion of state.adjacent_promotions) {
      if (promotion.finding_id === id && !promotion.invalidated_at) promotion.invalidated_at = now();
    }
    finding.verification = "pending";
    finding.implementation_status = "none";
    finding.manual = false;
    finding.commit = null;
    finding.test_files = [];
    // Re-adjudication changes the decision, not the lifetime repair budget.
    finding.unresolved = false;
    finding.unresolved_reason = null;
    finding.verified_at = null;
    delete finding.verified_by;
    finding.adjacent_tests = [];
    finding.adjacent_reason = null;
    finding.adjacent_status = "not_required";
    finding.adjacent_round = null;
    finding.merge_conflict = false;
    delete finding.batch_resolution;
  }
  Object.assign(finding, {
    original_ids: originalIds.map((value) => String(value).toUpperCase()),
    source,
    audit_attempt: source === "final-audit" ? auditAttempt : null,
    role,
    severity,
    decision,
    reproduced,
    reproduction_status: reproductionStatus,
    evidence_dir: path.relative(project, evidenceDir).split(path.sep).join("/"),
    challenge_required: challengeRequired,
    challenge_result: challengeResult,
    reproduced_by: reproducedBy,
    deferred_replay_sha256: decision === "deferred" ? testPolicy.sha256File(replayFile) : undefined,
    authorization_receipts: {
      ...(replayReceipt ? { [replayAction]: replayReceipt } : {}),
      ...(challengeResult === "skipped" ? { "skip-mandatory-challenge": authorizationReceipt(state, "skip-mandatory-challenge", id) } : {}),
    },
    change_origin: changeOrigin,
    needs_evidence_clarity: needsClarity,
    deferred_reason: deferredReason,
    disposition_plan: dispositionPlan,
    merge_conflict: mergeConflict,
    updated_at: now(),
  });
  if (isPriorDeferred) recordReview(finding, state.current_round, deferredReviewAction, deferredReviewReason);
  persist(project, config, state, data);
  console.log(`${isNew ? "recorded" : "updated"} ${id}: ${decision}/${severity}`);
}

function commitExists(project, commit) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: project,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function gitOutput(project, args) {
  return execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
}

function gitStatusClean(project, { log, archives, localIgnore } = {}) {
  checkIndex(project, [], Boolean(archives));
  const args = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"];
  if (archives) args.push("--ignored=traditional");
  const status = execFileSync("git", args, { cwd: project, encoding: "utf8" });
  return status.split("\0").every(line => {
    if (!line) return true;
    const file = path.resolve(project, line.slice(3));
    if (!archives) {
      // A runner may create its own log. Never exempt staged or tracked changes.
      return line.startsWith("?? ") && (file === log || line.slice(3).startsWith(EVIDENCE + "/"));
    }
    // Git also removes ignored files. Allow only our unchanged ignore file
    // and disposable copies of the current attempt's archived logs.
    if (localIgnore && line.startsWith("!! ") && optimisticEvidence.isOriginalIgnore(project, line.slice(3))) return true;
    const archive = archives.get(file);
    return line.startsWith("!! ") && archive && fs.lstatSync(file).isFile() &&
      fs.lstatSync(archive, { throwIfNoEntry: false })?.isFile() &&
      testPolicy.sha256File(file) === testPolicy.sha256File(archive);
  });
}

function candidateCheckout(dir) {
  const [root, common, gitDir, head, ref] = gitOutput(dir, [
    "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir", "HEAD", "--symbolic-full-name", "HEAD",
  ]).split(/\r?\n/);
  const worktree = fs.realpathSync.native(dir);
  if (fs.realpathSync.native(root) !== worktree || !ref?.startsWith("refs/heads/")) {
    fail("候选 worktree 必须是已检出分支的 Git 工作树根目录");
  }
  return { worktree, common: fs.realpathSync.native(common), gitDir: fs.realpathSync.native(gitDir), head, ref };
}

function checkOptimisticCheckout(project, entry, expectedHead = entry.candidate_commit) {
  const checkout = candidateCheckout(entry.worktree);
  const common = gitOutput(project, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (checkout.common !== fs.realpathSync.native(common) || checkout.ref !== "refs/heads/" + entry.branch ||
      fs.lstatSync(entry.worktree).isSymbolicLink()) {
    fail("候选 worktree 不属于本仓库或已切换候选分支，保留现场");
  }
  if (expectedHead && checkout.head !== expectedHead) fail("候选 worktree 当前 HEAD 与候选提交不符");
  return checkout;
}

function optimisticEntry(state, id) {
  return state.optimistic_repairs.find((entry) => entry.finding_id === id) || null;
}

function optimisticPolicy(project) {
  const parsed = testPolicy.parseBaselinePolicy(project);
  if (parsed.errors.length) fail(parsed.errors.join("; "));
  if (parsed.policy.optimisticRepairPolicy !== "bounded") fail("baseline 未启用 bounded 乐观修复策略");
  return parsed.policy;
}

function optimisticTestCommand(project, policy, entry, candidate) {
  if (policy.tieringMode === "batched") {
    const changed = gitNameOnlyPaths(project, ["diff", "--no-renames", "--name-only", "--ignore-submodules=none", "-z", entry.base_commit, candidate]);
    const testPaths = changed.filter(file => isFormalTestFile(file, policy.layout)).sort();
    if (!testPaths.length) fail("batched 乐观候选必须在候选提交中包含正式 TDD 测试，以便生成 focused 预检命令");
    const errors = [];
    const command = testPolicy.expandFocusedCommand(policy.focusedCommand, testPaths, errors);
    if (!command || errors.length) fail(`无法为 batched 候选生成 focused 命令：${errors.join("; ")}`);
    return command;
  }
  return { progressive: policy.fastCommand, default: policy.impactedCommand, "full-everywhere": policy.fullCommand }[policy.tieringMode];
}

function eligibleOptimisticFinding(data, id, policy) {
  const finding = findingById(data, id);
  if (!finding || finding.decision !== "accepted") fail(`${id} 必须是 accepted finding`);
  if (!policy.optimisticEligibleSeverities.includes(finding.severity)) fail(`${id} 的 severity 不允许乐观修复`);
  return finding;
}

function normalizeWorktreePath(project, value, state) {
  if (!value) fail("缺少 --worktree");
  const resolved = path.resolve(value);
  // Resolve the existing ancestor before git creates any missing parents.
  // A junction or alternate spelling of a drive path may lead back into the project.
  let parent = path.dirname(resolved);
  while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
  const physical = path.resolve(fs.realpathSync.native(parent), path.relative(parent, resolved));
  const overlaps = root => inside(root, resolved) || inside(fs.realpathSync.native(root), physical);
  if (overlaps(project)) fail("乐观修复 worktree 必须位于项目目录之外");
  if (state.optimistic_repairs.some(item => item.status !== "discarded" && item.worktree &&
      fs.existsSync(item.worktree) && overlaps(item.worktree))) {
    fail("乐观修复 worktree 不能位于其他候选目录内");
  }
  return physical;
}

function activeOptimisticRepairs(state) {
  return state.optimistic_repairs.filter((entry) =>
    ["started", "candidate_green", "promote_pending_commit"].includes(entry.status)
  );
}

function commandOptimisticStart(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const policy = optimisticPolicy(project);
  const id = String(stringFlag(flags, "id", { required: true })).toUpperCase();
  const finding = eligibleOptimisticFinding(data, id, policy);
  const risk = stringFlag(flags, "risk-assessment", { required: true });
  if (risk !== "normal") fail("乐观修复只允许 risk-assessment=normal");
  const findingMatch = id.match(FINDING_ID);
  const evidenceDir = findingMatch ? path.resolve(project, finding.evidence_dir) : null;
  if (!evidenceDir || !fs.existsSync(path.join(evidenceDir, "replay-review.md"))) fail(`${id} 缺少 replay-review.md 证据`);
  if (!findingMatch || (!hasFormalReproduction(project, findingMatch[1], findingMatch[2]) && !fs.existsSync(path.join(evidenceDir, "manual-steps.md")))) {
    fail(`${id} 缺少已确认的正式复现测试或 manual-steps.md`);
  }
  if (finding.implementation_status && finding.implementation_status !== "none") fail(`${id} 已有实现状态，不能启动乐观修复`);
  if (state.current_phase === "report" || ["converged", "converged_with_manual_merge"].includes(state.overall_status)) fail("流程已结束，不能启动乐观修复");
  const previous = optimisticEntry(state, id);
  if (previous && previous.status !== "discarded") {
    if (["stale", "conflict"].includes(previous.status)) {
      fail(`${id} 上一候选为 ${previous.status}，请保留所需文件并先执行 optimistic-discard --id ${id}，再重开候选`);
    }
    fail(`${id} 已有活动或已提升的乐观修复记录`);
  }
  if (activeOptimisticRepairs(state).length >= policy.optimisticMaxWorktrees) fail("已达到乐观修复 worktree 数量上限");
  if (!projectClean(project, policy.layout)) fail("主工作树包含非评审临时改动；乐观修复只从无源代码用户改动的 HEAD 创建");
  const worktree = normalizeWorktreePath(project, stringFlag(flags, "worktree", { required: true }), state);
  if (fs.existsSync(worktree)) fail(`worktree 路径已存在：${worktree}`);
  const baseCommit = gitOutput(project, ["rev-parse", "HEAD"]);
  const baseTree = gitOutput(project, ["rev-parse", "HEAD^{tree}"]);
  const attempt = (previous?.attempt ?? 0) + 1;
  if (!Number.isSafeInteger(attempt) || attempt < 1) fail("乐观候选 attempt 非法");
  if (previous) {
    const errors = optimisticEvidence.archiveErrors(project, previous);
    if (errors.length) fail(errors.join("\n"));
  }
  const branch = `review/optimistic/${id.toLowerCase()}-${Date.now()}`;
  execFileSync("git", ["worktree", "add", "-b", branch, worktree, baseCommit], { cwd: project, stdio: "inherit" });
  const optimistic = {
    finding_id: id,
    attempt,
    archived_attempts: optimisticEvidence.archivedAttempts(previous),
    base_commit: baseCommit,
    base_tree: baseTree,
    promotion_head: null,
    local_evidence_ignore: optimisticEvidence.installIgnore(worktree),
    worktree,
    branch,
    candidate_commit: null,
    candidate_tree: null,
    touched_files: [],
    test_status: "not_run",
    quality_status: "not_run",
    test_log: null,
    quality_log: null,
    risk_assessment: risk,
    status: "started",
    created_at: now(),
    updated_at: now(),
  };
  if (previous) state.optimistic_repairs[state.optimistic_repairs.indexOf(previous)] = optimistic;
  else state.optimistic_repairs.push(optimistic);
  persist(project, config, state, data);
  console.log(`started optimistic repair for ${id}: ${worktree}`);
  console.log(`NODE=${process.execPath}\nREVIEWCTL=${__filename}\nBRANCH=${branch}`);
  console.log(`在候选根目录执行预检：node "${__filename}" optimistic-check --project "${project}" --id ${id}`);
}

function commandOptimisticCheck(flags) {
  const project = path.resolve(stringFlag(flags, "project", { required: true }));
  const id = stringFlag(flags, "id", { required: true }).toUpperCase();
  const state = loadState(project);
  const entry = optimisticEntry(state, id);
  if (!entry || !["started", "candidate_green"].includes(entry.status)) fail(`${id} 没有待预检的候选`);
  const checkout = checkOptimisticCheckout(project, entry);
  if (fs.realpathSync.native(process.cwd()) !== checkout.worktree) fail("请切换到分配的候选根目录：" + checkout.worktree);
  if (!gitCommitIsAncestor(project, entry.base_commit, checkout.head)) fail("候选分支未继承本次 base_commit");
  console.log(`${id} attempt=${entry.attempt} WORKTREE=${checkout.worktree} HEAD=${checkout.head} REF=${checkout.ref}`);
  const policy = optimisticPolicy(project);
  if (policy.tieringMode === "batched" && checkout.head !== entry.base_commit) {
    console.log(`FOCUSED_TEST_COMMAND=${optimisticTestCommand(project, policy, entry, checkout.head)}`);
  }
}

function commandOptimisticRecord(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const policy = optimisticPolicy(project);
  const id = String(stringFlag(flags, "id", { required: true })).toUpperCase();
  const entry = optimisticEntry(state, id);
  if (!entry || entry.status !== "started") fail(`${id} 没有 started 的乐观修复记录`);
  const candidate = stringFlag(flags, "candidate-commit", { required: true });
  const checkout = checkOptimisticCheckout(project, entry, candidate);
  if (!gitStatusClean(entry.worktree)) fail("候选 worktree 有未提交改动，不能登记预检");
  if (!gitCommitIsAncestor(project, entry.base_commit, candidate)) fail("candidate commit 必须基于 base_commit");
  const changed = gitNameOnlyPaths(project, ["diff", "--no-renames", "--name-only", "--ignore-submodules=none", "-z", entry.base_commit, candidate]);
  if (!changed.length || changed.some((file) => isReviewArtifact(file, policy.layout))) fail("候选补丁包含禁止文件或没有改动");
  const testStatus = stringFlag(flags, "test-status", { required: true });
  const qualityStatus = stringFlag(flags, "quality-status", { required: true });
  if (testStatus !== "pass") fail("乐观候选必须通过测试");
  if (qualityStatus !== policy.qualityResult) fail(`代码质量检查必须与 baseline 一致，请使用 --quality-status ${policy.qualityResult}`);
  const testLog = stringFlag(flags, "test-log", { required: true });
  if (!Number.isSafeInteger(entry.attempt) || entry.attempt < 1) fail("乐观候选 attempt 非法");
  const optimisticEvidenceDir = path.join(project, EVIDENCE, "optimistic", id, `attempt-${entry.attempt}`);
  const candidateTree = gitOutput(entry.worktree, ["rev-parse", `${candidate}^{tree}`]);
  const testCommand = optimisticTestCommand(project, policy, entry, candidate);
  const logs = [["test.log", testLog, "", testCommand]];
  if (policy.qualityResult === "not_applicable") {
    if (flags["quality-log"] !== undefined) fail("质量检查不适用时不能传 --quality-log");
  } else {
    const qualityLog = stringFlag(flags, "quality-log", { required: true });
    logs.push(["quality.log", qualityLog, "QUALITY_", policy.qualityCommand]);
  }
  const digests = [];
  for (const [, log, prefix, command] of logs) {
    const file = path.resolve(entry.worktree, log);
    if (!fs.existsSync(file)) fail(`候选日志不存在：${log}`);
    const treeMarker = `${prefix}TREE_HASH=${candidateTree}`;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    if (lines[2] !== `CANDIDATE_REF=refs/heads/${entry.branch}`) fail(`日志不属于本次候选分支：${log}`);
    if (lines[4] !== "CANDIDATE_HEAD=" + candidate || lines[5] !== "CANDIDATE_WORKTREE=" + JSON.stringify(checkout.worktree) ||
        lines[6] !== "CANDIDATE_COMMON_DIR=" + JSON.stringify(checkout.common)) {
      fail(`日志未绑定本次候选 HEAD 和 worktree，请重新预检：${log}`);
    }
    if (lines[1] !== treeMarker || !testPolicy.hasRunMarkers(file, command, 0, `${prefix}COMMAND`, { candidate: true })) {
      fail(`候选日志必须记录 ${treeMarker}、匹配的 ${prefix}COMMAND 和唯一的 EXIT_CODE=0：${log}`);
    }
    const runId = /^REVIEWCTL_BEGIN=([a-f0-9]{32})$/.exec(lines[3])?.[1];
    const digest = verifiedDigest(checkout.gitDir, runId, file);
    if (!digest) fail(`候选日志缺少匹配的运行回执，请在本次 worktree 用 run-logged --candidate 和新日志路径重跑：${log}`);
    digests.push(digest);
  }
  ensureDir(optimisticEvidenceDir);
  const copiedLogs = logs.map(([name, log]) => {
    const source = path.resolve(entry.worktree, log);
    const destination = path.join(optimisticEvidenceDir, name);
    return archiveEvidence(project, source, destination);
  });
  entry.candidate_commit = candidate;
  entry.candidate_tree = candidateTree;
  entry.touched_files = changed;
  entry.test_status = testStatus;
  entry.quality_status = qualityStatus;
  [entry.test_log, entry.quality_log = null] = copiedLogs;
  entry.log_sha256 = digests;
  const archiveErrors = optimisticEvidence.archiveErrors(project, entry);
  if (archiveErrors.length) fail(archiveErrors.join("\n"));
  entry.log_sources = logs.map(([, log]) => path.resolve(entry.worktree, log));
  entry.status = "candidate_green";
  entry.updated_at = now();
  persist(project, config, state, data);
  console.log(`recorded optimistic candidate for ${id}: ${candidate}`);
}

function commandOptimisticPromote(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const id = String(stringFlag(flags, "id", { required: true })).toUpperCase();
  const entry = optimisticEntry(state, id);
  if (!entry || entry.status !== "candidate_green") fail(`${id} 没有可提升的 candidate_green 候选`);
  if (state.current_phase !== "repair" || state.active_finding !== id) fail("只能在该 finding 进入 repair 且为 active_finding 时提升");
  checkOptimisticCheckout(project, entry);
  if (!gitStatusClean(entry.worktree)) fail("候选 worktree 有未提交改动，保留候选，清理后重试");
  const archiveErrors = optimisticEvidence.archiveErrors(project, entry);
  if (archiveErrors.length) fail(archiveErrors.join("\n"));

  const policy = optimisticPolicy(project);
  eligibleOptimisticFinding(data, id, policy);

  function rejectCandidate(status, reason) {
    entry.status = status;
    entry.updated_at = now();
    persist(project, config, state, data);
    fail(`${id}: ${reason}（${status}）`);
  }

  const head = state.repair_baseline_index?.head;
  function checkRepairHead() {
    if (gitHead(project) !== head) {
      fail(`进入 repair 后主 HEAD 已变化，保留 candidate_green 和原暂存基线。请先核对并保留用户改动，依次运行 advance --to adjudication 和 advance --to repair --finding ${id}，重放反例并复核风险后再提升`);
    }
  }

  checkRepairHead();
  if (!projectClean(project, policy.layout)) fail("主工作树包含源代码用户改动；保留候选，待主工作树干净后重试");
  if (head !== entry.base_commit) {
    if (!gitCommitIsAncestor(project, entry.base_commit, head)) rejectCandidate("stale", "当前 HEAD 未继承候选基准");
    const merge = spawnSync("git", ["merge-tree", "--write-tree", "--no-messages", head, entry.candidate_commit], {
      cwd: project, encoding: "utf8",
    });
    if (merge.error) throw merge.error;
    if (merge.status === 1) rejectCandidate("conflict", "候选与当前 HEAD 存在合并冲突");
    if (merge.status !== 0) fail("无法预演候选合并：" + merge.stderr.trim());
    // Compare paths, modes and complete blob IDs, including both sides of renames.
    const delta = (from, to) => execFileSync("git", [
      "diff", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z", from, to, "--",
    ], { cwd: project });
    if (!delta(entry.base_commit, entry.candidate_commit).equals(delta(head, merge.stdout.trim()))) {
      rejectCandidate("stale", "集成后的改动与已预检的候选补丁不同");
    }
  }
  const patch = execFileSync("git", [
    "diff", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none",
    "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", entry.base_commit, entry.candidate_commit, "--",
  ], { cwd: project });
  if (!patch.length) fail("候选 commit 没有可应用的差异");
  checkRepairHead();
  const apply = spawnSync("git", ["apply", "--index", "--whitespace=nowarn"], { cwd: project, input: patch, encoding: "utf8" });
  if (apply.error) throw apply.error;
  if (apply.status !== 0) rejectCandidate("conflict", "候选补丁应用失败：" + apply.stderr.trim());
  entry.promotion_head = head;
  entry.status = "promote_pending_commit";
  entry.promoted_at = now();
  entry.updated_at = now();
  persist(project, config, state, data);
  console.log(`promoted optimistic candidate for ${id}; run guard-commit and create the formal commit`);
}

function commandOptimisticDiscard(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const id = String(stringFlag(flags, "id", { required: true })).toUpperCase();
  const entry = optimisticEntry(state, id);
  if (!entry) fail(`${id} 没有乐观修复记录`);
  if (entry.status === "discarded") return console.log(`already discarded optimistic repair for ${id}`);
  const archiveErrors = optimisticEvidence.archiveErrors(project, entry);
  if (archiveErrors.length) fail(archiveErrors.join("\n"));
  if (entry.worktree && fs.existsSync(entry.worktree)) {
    checkOptimisticCheckout(project, entry);
    const archives = new Map();
    for (const [i, archive] of [entry.test_log, entry.quality_log].entries()) {
      if (archive && entry.log_sources?.[i]) archives.set(entry.log_sources[i], path.resolve(project, archive));
    }
    if (!gitStatusClean(entry.worktree, { archives, localIgnore: entry.local_evidence_ignore })) fail("候选 worktree 有未提交改动、未跟踪或 ignored 文件，不能自动删除");
    const directoryLinks = findUntrackedDirectoryLinks(entry.worktree, entry.worktree);
    if (directoryLinks.length) {
      fail(`候选 worktree 含未跟踪目录 junction/symlink，拒绝交给 git worktree remove 清理：${directoryLinks.join(", ")}。先用 PowerShell 移除 worktree 内的链接本身，再重试 optimistic-discard`);
    }
    execFileSync("git", ["worktree", "remove", entry.worktree], { cwd: project, stdio: "inherit" });
  }
  entry.status = "discarded";
  entry.updated_at = now();
  persist(project, config, state, data);
  console.log(`discarded optimistic repair for ${id}`);
}

function commandRecordImplementation(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "repair") fail(`record-implementation 只能在 repair 阶段使用，当前 ${state.current_phase}，下一步 ${state.next_action}`);
  const { errors, required, boolean, check } = registrationFields(flags, "evidence-structure.md（implementation-result.md）");
  const id = required("id").toUpperCase();
  const status = required("status");
  const manual = boolean("manual");
  if (status && !["fixed", "already_fixed", "prepared", "blocked", "cannot_fix"].includes(status)) {
    errors.push("status 必须是 fixed、already_fixed、prepared、blocked 或 cannot_fix");
  }
  if (!id || !status) check();
  const finding = findingById(data, id);
  if (!finding) fail(`finding 不存在：${id}`);
  if (finding.decision !== "accepted") fail(`${id} 不是 accepted`);
  if (state.active_finding !== id) fail(`active_finding 是 ${state.active_finding}，不是 ${id}`);
  if (isTerminal(finding)) fail(`${id}: 已终结，需先重新裁决`);
  assertRepairBudget(finding);
  const evidenceDir = path.resolve(project, finding.evidence_dir);
  const reportPath = path.join(evidenceDir, "implementation-result.md");
  const hasReport = fs.statSync(reportPath, { throwIfNoEntry: false })?.isFile();
  if (!hasReport) errors.push(`${id}: 缺少 implementation-result.md`);
  const tests = (flags.test || []).map(file => String(file).replace(/\\/g, "/"));
  const reason = stringFlag(flags, "reason", { fallback: null });
  if (["prepared", "blocked", "cannot_fix"].includes(status) && !reason) {
    errors.push(`${status} 必须提供 --reason`);
  }
  if (["fixed", "already_fixed"].includes(status) && tests.length === 0 && !manual) {
    errors.push("缺少 --test（确实无法自动化时使用 --manual 并说明理由）");
  }
  if (hasReport) {
    const implementation = readText(reportPath);
    validateImplementationNotes({ id, manual, implementation_status: status }, implementation, errors);
    if (status === "prepared" && (!hasRedEvidence(implementation) || !/Manual Merge Guidance/i.test(implementation))) {
      errors.push("prepared（用户改动冲突）必须包含 RED 和 Manual Merge Guidance");
    }
  }
  const layout = testPolicy.readLayout(project);
  for (const testFile of tests) {
    if (!inside(project, path.resolve(project, testFile))) errors.push(`测试文件必须在项目内：${testFile}`);
    else if (!isFormalTestFile(testFile, layout)) errors.push(`不是正式测试文件：${testFile}`);
    else if (!fs.lstatSync(path.resolve(project, testFile), { throwIfNoEntry: false })?.isFile()) errors.push(`测试文件不存在：${testFile}`);
    else if (status === "already_fixed") {
      if (!gitTracks(project, testFile)) {
        errors.push(`already_fixed 的测试文件必须已提交到 git：${testFile}`);
      } else if (!gitFileMatchesHead(project, testFile)) {
        errors.push(`already_fixed 的测试内容必须已提交并进入 HEAD：${testFile}`);
      }
    }
  }
  const commit = stringFlag(flags, "commit", { fallback: "none" });
  let expectedTree = null;
  if (status === "fixed" || (status === "already_fixed" && commit !== "none")) {
    if (!/^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(commit)) {
      errors.push(status === "fixed" ? "fixed 必须提供合法 --commit" : "already_fixed 的 --commit 必须是合法 SHA");
    } else if (!commitExists(project, commit)) errors.push(`commit 不存在：${commit}`);
    else if (!gitCommitIsAncestor(project, commit)) errors.push(`${status} 的 commit 不在当前 HEAD 历史中：${commit}`);
    else if (status === "fixed") {
      expectedTree = testPolicy.gitTree(project, commit);
      const changed = gitNameOnlyPaths(project, [
        "show", "--no-renames", "--name-only", "--ignore-submodules=none", "--pretty=format:", "-z", commit,
      ]);
      for (const file of changed) {
        if (isReviewArtifact(file, layout)) errors.push(`修复 commit 不能包含 ${file}`);
      }
      for (const testFile of tests) {
        if (!changed.includes(testFile)) errors.push(`测试文件不在 commit 中：${testFile}`);
      }
      if (!hasRepairChange(changed, evidenceDir, manual, tests, layout)) errors.push("修复 commit 没有源代码改动，纯 Markdown 修复需要 --manual 和 manual-steps.md");
    }
  }
  if (status === "fixed" && hasReport) {
    // A missing commit prevents the tree comparison, not the other report checks.
    const greenEvidence = testPolicy.parseImplementationEvidence(project, reportPath, expectedTree, {
      finding: { ...finding, test_files: tests, implementation_status: status, manual, commit },
    });
    errors.push(...greenEvidence.errors);
    testPolicy.validateFindingLogs(project, state, data, greenEvidence.policy, errors, { pendingFix: finding });
  }
  check();
  finding.implementation_status = status;
  finding.manual = manual;
  finding.test_files = tests;
  finding.commit = status === "fixed" || (status === "already_fixed" && commit !== "none") ? commit : "none";
  const optimistic = optimisticEntry(state, id);
  if (optimistic && optimistic.status === "promote_pending_commit" && status === "fixed") {
    optimistic.status = "promoted";
    optimistic.formal_commit = commit;
    optimistic.updated_at = now();
  } else if (optimistic && optimistic.status === "promote_pending_commit" && status !== "fixed") {
    fail(`${id}: optimistic candidate 已提升到暂存区；正式提交后登记 fixed。放弃时仅还原本次候选在工作区和暂存区的改动，保留用户文件，先 optimistic-discard --id ${id} 再登记阻塞`);
  }
  if (["blocked", "cannot_fix"].includes(status)) {
    finding.unresolved = true;
    finding.unresolved_reason = reason;
  }
  finding.updated_at = now();
  if (["fixed", "already_fixed"].includes(status)) state.next_action = "advance --to verification";
  else if (status === "prepared") state.next_action = `record-verification --id ${id} --status blocked_by_user_changes`;
  else state.next_action = `advance --to adjudication 重新裁决，或保留未解决并 ${afterFinding(state, data)}`;
  persist(project, config, state, data);
  console.log(`recorded implementation for ${id}: ${status}，next_action=${state.next_action}`);
}

function commandRecordVerification(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const { errors, required, check } = registrationFields(flags, "evidence-structure.md（verification-result.md）");
  const id = required("id").toUpperCase();
  const rawStatus = required("status");
  const status = rawStatus === "blocked" ? "inconclusive" : rawStatus;
  if (status && (!VERIFICATIONS.includes(status) || status === "pending")) {
    errors.push(`verification status 非法：${status}，可选 ${VERIFICATIONS.filter(value => value !== "pending").join("|")}`);
  }
  check();
  const allowedPhase =
    status === "blocked_by_user_changes"
      ? state.current_phase === "repair"
      : state.current_phase === "verification";
  if (!allowedPhase) {
    fail("record-verification 只能在 verification 阶段使用；blocked_by_user_changes 只能在 repair 阶段记录");
  }
  const finding = findingById(data, id);
  if (!finding) fail(`finding 不存在：${id}`);
  if (finding.decision !== "accepted") fail(`${id} 不是 accepted`);
  if (state.active_finding !== id) fail(`active_finding 是 ${state.active_finding}，不是 ${id}`);
  if (finding.verification !== "pending") fail(`${id}: 本次验证已登记为 ${finding.verification}`);
  if (isTerminal(finding)) fail(`${id}: 已终结，需先重新裁决`);
  const evidenceDir = path.resolve(project, finding.evidence_dir);
  const reportPath = path.join(evidenceDir, "verification-result.md");
  const hasReport = fs.statSync(reportPath, { throwIfNoEntry: false })?.isFile();
  if (status !== "blocked_by_user_changes") {
    if (!hasReport) errors.push(`${id}: 缺少 verification-result.md`);
    else {
      const report = readText(reportPath);
      if (!verdictMatches(report, status)) errors.push(`${id}: verification-result.md 的 Final Verdict 必须是 ${status}`);
      if (finding.manual === true && !/manual|人工复测/i.test(report)) {
        errors.push(`${id}: manual finding 的 verification-result.md 必须记录人工复测`);
      }
    }
  }
  const adjacentTests = (flags["adjacent-test"] || []).map((file) => String(file).replace(/\\/g, "/"));
  const layout = testPolicy.readLayout(project);
  let validPaths = true;
  try { testPolicy.validateAdjacentPaths(adjacentTests, layout); }
  catch (error) { validPaths = false; errors.push(error.message); }
  const adjacentReason = stringFlag(flags, "adjacent-reason", { fallback: null });
  const verifiedBy = stringFlag(flags, "verified-by", { fallback: "agent" });
  if (!["agent", "main-agent"].includes(verifiedBy)) {
    errors.push("verified-by 必须是 agent 或 main-agent");
  }
  if (verifiedBy === "main-agent" && !hasAuthorization(state, "main-agent-verification", id)) {
    errors.push("主代理验证前必须先用 reviewctl authorize 记录该 finding 的用户授权");
  }
  validateMainAgentNotes(evidenceDir, { id, verified_by: verifiedBy }, errors);
  const baseline = testPolicy.parseBaselinePolicy(project);
  const batchPending = status === "batch_pending";
  if (status === "pass" && baseline.policy?.tieringMode === "batched" &&
      ["P2", "P3"].includes(finding.severity) && finding.manual !== true && finding.reproduced_by !== "main-agent" &&
      verifiedBy === "agent" && finding.implementation_status === "fixed") {
    const parsed = hasReport ? testPolicy.parseJsonSection(readText(reportPath), "Reviewctl Verification Evidence", "verification evidence") : { value: null };
    if (parsed.value?.risk_assessment === "normal") errors.push(`${id}: batched 普通风险 finding 应登记 batch_pending，并在轮末聚合门禁后提升 pass`);
  }
  if (batchPending) {
    if (state.current_phase !== "verification") errors.push("batch_pending 只能在 verification 阶段记录");
    if (!testPolicy.usesRoundFullGate(baseline.policy) || baseline.policy.tieringMode !== "batched") {
      errors.push("batch_pending 只用于 batched 模式");
    }
    if (adjacentReason) errors.push("batch_pending 必须有可执行的相邻测试，不能用 adjacent_reason 替代");
    if (adjacentTests.length < 2) errors.push(`${id}: batch_pending 必须有至少 2 个相邻测试`);
  }
  finding.verification = status;
  if (status === "pass" || batchPending) {
    if (!["fixed", "already_fixed"].includes(finding.implementation_status)) {
      errors.push(`${id}: pass 前必须有 implementation_status`);
    }
    if (finding.manual !== true && (!finding.test_files || finding.test_files.length === 0)) {
      errors.push(`${id}: pass 前必须有测试文件（manual finding 除外）`);
    }
    if (adjacentTests.length < 2 && !adjacentReason) {
      errors.push(`${id}: pass 前必须有至少 2 个相邻测试，或用 --adjacent-reason 说明无法生成的理由`);
    }
    if (validPaths) {
      try {
        checkLayout(project, layout);
        for (const file of adjacentTests) {
          if (path.posix.dirname(file) !== layout.root + "/verifications" || !isAdjacentTestFile(path.posix.basename(file), layout, id)) {
            errors.push(`相邻测试命名非法或不属于 ${id}：${file}`);
          }
          if (!fs.lstatSync(path.resolve(project, file), { throwIfNoEntry: false })?.isFile()) errors.push(`相邻测试不存在：${file}`);
        }
        // Refuse ambiguous selectors before persisting an irreversible registration.
        if (!baseline.errors.length) testPolicy.adjacentGroups(baseline.policy, [...new Set([
          ...state.adjacent_registry.map(entry => entry.test_path), ...adjacentTests,
        ])]);
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (hasReport) {
      const verificationFinding = { ...finding, verified_by: verifiedBy, adjacent_tests: adjacentTests,
        adjacent_round: batchPending ? state.current_round : state.current_round };
      if (batchPending) {
        errors.push(...testPolicy.validateBatchPendingEvidence(project, verificationFinding, reportPath, {
          round: state.current_round, adjacentTests, verifiedBy, baseline,
        }));
        testPolicy.validateFindingLogs(project, state, data, baseline.policy, errors, { pendingAttempt: finding });
      } else {
        errors.push(...testPolicy.validateVerificationEvidence(
          project, verificationFinding, config, reportPath,
          testPolicy.gitTree(project, "HEAD"), { baseline }
        ));
        testPolicy.validateFindingLogs(project, state, data, baseline.policy, errors);
      }
    }
    check();
    if (status === "pass" && testPolicy.usesRoundFullGate(baseline.policy)) {
      const reportFile = path.join(finding.evidence_dir, "verification-result.md").replace(/\\/g, "/");
      const report = testPolicy.parseJsonSection(readText(path.resolve(project, reportFile)), "Reviewctl Verification Evidence", "verification evidence");
      const run = report.value.full_test_suite;
      if (verifiedBy === "agent" && run?.tested_commit === gitHead(project)) rememberFullRun(project, state, id, reportFile, run);
    }
    finding.verified_at = batchPending ? null : now();
    finding.unresolved = false;
    finding.unresolved_reason = null;
    finding.adjacent_status = adjacentTests.length > 0 ? "pending" : "not_required";
    finding.adjacent_round = adjacentTests.length > 0 ? state.current_round : null;
  } else if (status === "blocked_by_user_changes") {
    if (!["fixed", "already_fixed", "prepared"].includes(finding.implementation_status)) {
      errors.push(`${id}: blocked_by_user_changes 需要先记录 prepared/fixed/already_fixed 的修复`);
    }
    const implementationPath = path.join(evidenceDir, "implementation-result.md");
    if (!fs.statSync(implementationPath, { throwIfNoEntry: false })?.isFile()) errors.push(`${id}: 缺少 implementation-result.md`);
    else {
      const implementation = readText(implementationPath);
      if (!hasRedEvidence(implementation)) errors.push(`${id}: blocked_by_user_changes 的 implementation-result.md 必须包含 RED 复现证据`);
      if (!/Manual Merge Guidance/i.test(implementation)) errors.push(`${id}: blocked_by_user_changes 的 implementation-result.md 必须包含 Manual Merge Guidance`);
    }
    check();
    finding.merge_conflict = true;
    finding.verified_at = null;
  } else {
    const attempt = (finding.verification_attempts || 0) + 1;
    const archive = n => path.join(evidenceDir, `verification-attempt-${n}.md`);
    if (hasReport) {
      if (attempt > 1 && testPolicy.sha256File(archive(attempt - 1)) === testPolicy.sha256File(reportPath)) {
        errors.push(`${id}: 报告与上次验证相同，请记录本次实跑日志或新的阻塞情况`);
      }
      testPolicy.validateFindingLogs(project, state, data, testPolicy.parseBaselinePolicy(project).policy, errors, { pendingAttempt: finding });
    }
    check();
    archiveEvidence(project, reportPath, archive(attempt));
    finding.verification_attempts = attempt;
    finding.verified_at = null;
    const unresolvedReason = stringFlag(flags, "unresolved-reason", { fallback: null });
    finding.unresolved = Boolean(unresolvedReason);
    finding.unresolved_reason = unresolvedReason;
  }
  if (status !== "pass") state.last_full_run = null;
  finding.verified_by = verifiedBy;
  finding.authorization_receipts = { ...finding.authorization_receipts };
  delete finding.authorization_receipts["main-agent-verification"];
  if (verifiedBy === "main-agent") {
    finding.authorization_receipts["main-agent-verification"] = authorizationReceipt(state, "main-agent-verification", id);
  }
  finding.adjacent_tests = adjacentTests;
  finding.adjacent_reason = adjacentReason;
  if (status === "pass" || batchPending) {
    for (const file of finding.adjacent_tests) {
      const prior = state.adjacent_registry.find((entry) => entry.test_path === file);
      if (!prior) state.adjacent_registry.push({ test_path: file, finding_id: id, round: state.current_round });
      else if (prior.finding_id !== id || prior.round !== state.current_round) fail("相邻测试路径已在其他 finding 或轮次登记：" + file);
    }
  }
  finding.updated_at = now();
  if (isTerminal(finding)) {
    state.next_action = afterFinding(state, data);
  } else if (finding.verification_attempts >= 2) {
    state.next_action = `mark-unresolved --id ${id} --reason TEXT 或 advance --to adjudication`;
  } else {
    state.next_action = status === "fail" ? `advance --to repair --finding ${id}` : "补验时 advance --to verification";
  }
  persist(project, config, state, data);
  console.log(`recorded verification for ${id}: ${status}，next_action=${state.next_action}`);
}

function afterFinding(state, data) {
  const next = repairableAccepted(data)[0];
  if (next) return `${state.current_phase === "repair" ? "next-finding" : "advance --to repair"} --finding ${next.id}`;
  const exhausted = pendingAccepted(data)[0];
  return exhausted ? `mark-unresolved --id ${exhausted.id} --reason TEXT` : "advance --to round_decision";
}

function commandNextFinding(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "repair") fail("next-finding 只能在 repair 阶段使用");
  const active = findingById(data, state.active_finding);
  if (!active) fail("active_finding 不存在");
  if (!isTerminal(active)) fail(`${active.id} 还未终结，不能切到下一个 finding`);
  selectRepair(project, state, data, flags);
  persist(project, config, state, data);
  console.log(`next finding: ${state.active_finding}`);
}

function commandMarkUnresolved(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (!["repair", "verification", "round_decision", "adjudication"].includes(state.current_phase)) {
    fail("mark-unresolved 只能在 repair、verification、round_decision 或 adjudication 阶段使用");
  }
  const id = String(stringFlag(flags, "id", { required: true })).toUpperCase();
  const finding = findingById(data, id);
  if (!finding) fail(`finding 不存在：${id}`);
  if (finding.decision !== "accepted") fail(`${id} 不是 accepted`);
  const repairBlocked =
    state.current_phase === "repair" &&
    ["blocked", "cannot_fix"].includes(finding.implementation_status);
  const verificationBlocked =
    ["verification", "round_decision"].includes(state.current_phase) &&
    ["fail", "inconclusive"].includes(finding.verification);
  const exhausted = finding.verification_attempts >= 2;
  if (!repairBlocked && !verificationBlocked && !exhausted) {
    fail(`${id}: repair 阶段只能标记 blocked/cannot_fix，验证阶段只能标记 fail/inconclusive`);
  }
  const reason = stringFlag(flags, "reason", { required: true });
  finding.unresolved = true;
  finding.unresolved_reason = reason;
  finding.updated_at = now();
  const active = findingById(data, state.active_finding);
  if (state.current_phase === "adjudication" || (active && isTerminal(active))) {
    state.next_action = afterFinding(state, data);
  }
  persist(project, config, state, data);
  console.log(`marked ${id} unresolved: ${reason}，next_action=${state.next_action}`);
}

function commandRecordAudit(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "final_audit") fail("record-audit 只能在 final_audit 阶段使用");
  const attempt = intFlag(flags.attempt, "attempt");
  if (attempt !== state.final_audit_attempt) fail(`attempt 必须是当前尝试 ${state.final_audit_attempt}`);
  const status = stringFlag(flags, "status", { required: true });
  if (!["complete", "failed"].includes(status)) fail("status 必须是 complete 或 failed");
  const newIssues = intFlag(flags["new-issues"], "new-issues");
  const auditor = stringFlag(flags, "auditor", { required: true });
  const entry = {
    attempt,
    round: state.current_round,
    status,
    new_issues: newIssues,
    auditor,
    at: now(),
  };
  const existing = state.final_audit.attempts.findIndex((item) => item.attempt === attempt);
  if (existing >= 0) {
    fail(`attempt ${attempt} 已记录，不能覆盖；失败后请从 final_audit 进入 report 并标记 INCOMPLETE`);
  }
  if (state.final_audit.attempts.some((item) => item.auditor === auditor)) fail("每次终审须使用新审计代理");
  if (status === "complete") {
    const errors = [];
    const baseline = testPolicy.parseBaselinePolicy(project);
    if (baseline.errors.length) fail(baseline.errors.join("; "));
    if (!projectClean(project, baseline.policy.layout)) fail("终审 full 运行或登记期间项目工作树有未提交改动，不能记录 complete");
    if (gitHead(project) !== state.final_audit.started_head) {
      fail("终审开始后 HEAD 已变化，不能把两次提交的结果合并。无法完成原审计时登记 failed 并报告 INCOMPLETE");
    }
    entry.full_evidence = auditEvidence(project, entry, errors, state.final_audit.started_head, state, data);
    if (errors.length) fail(errors.join("; "));
  }
  if (entry.full_evidence?.status !== "pass") state.last_full_run = null;
  state.final_audit.attempts.push(entry);
  state.next_action = status === "complete" && newIssues > 0 ? "advance --to adjudication" : "advance --to report";
  persist(project, config, state, data);
  console.log(`recorded final audit attempt ${attempt}: ${status}, new_issues=${newIssues}，next_action=${state.next_action}`);
}

function roundReviewRoles(project, round) {
  const roles = [];
  let reviewed = 0;
  for (const [role, slug] of Object.entries(ROLES)) {
    const dir = path.join(project, EVIDENCE, `round-${round}`, "inbox", slug);
    if (!fs.existsSync(dir)) continue;
    const statuses = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name, "handoff.json"))
      .filter((file) => fs.existsSync(file))
      .map((file) => JSON.parse(readText(file)).review_status);
    if (statuses.length) roles.push(role);
    if (statuses.some((status) => status === "complete" || status === "partial")) reviewed++;
  }
  if (reviewed < 3 || roles.length > 6) fail(`本轮 ${roles.length} 个角色提交交接，${reviewed} 个实际开展评审；需 3–6 个角色，至少 3 个完成全部或部分评审`);
  return roles.sort();
}

function pendingAccepted(data) {
  return data.findings.filter(
    (finding) => finding.decision === "accepted" && !isTerminal(finding)
  );
}

function assertRepairBudget(finding) {
  if (finding.verification_attempts >= 2) {
    fail(`${finding.id}: 已达两次修复验证上限；登记 unresolved 或重新裁决，不得再次修复`);
  }
}

function repairableAccepted(data) {
  return pendingAccepted(data).filter((finding) => (finding.verification_attempts || 0) < 2);
}

function selectRepair(project, state, data, flags) {
  const requested = stringFlag(flags, "finding", { required: flags.finding !== undefined })?.toUpperCase();
  const pending = repairableAccepted(data);
  const finding = requested ? pending.find((item) => item.id === requested) : pending[0];
  if (!finding) {
    if (requested) fail(`${requested} 不是待修复的 accepted finding，可选 ${pending.map((item) => item.id).join(", ") || "无"}`);
    if (pendingAccepted(data).length) fail("剩余 finding 已达验证上限，先登记 unresolved 或重新裁决");
    fail("没有待修复的 accepted finding，运行 advance --to round_decision");
  }
  const match = finding.id.match(FINDING_ID);
  const manual = fs.statSync(path.resolve(project, finding.evidence_dir, "manual-steps.md"), { throwIfNoEntry: false })?.isFile();
  if (!match || (!manual && !hasFormalReproduction(project, match[1], match[2]))) {
    fail(`${finding.id}: 先把复现测试移到 ${testPolicy.readLayout(project).root}/reproductions/，或提供 manual-steps.md`);
  }
  // A retry selected after adjudication must not reuse the failed implementation.
  if (["fail", "inconclusive"].includes(finding.verification)) {
    finding.verification = "pending";
    finding.implementation_status = "none";
  }
  state.active_finding = finding.id;
  captureStagedBaseline(project, state);
  event(state, "repair", `修复 ${finding.id}，完成后 record-implementation --id ${finding.id}`);
}

function completeRound(project, state, data) {
  const round = state.current_round;
  const entry = roundEntry(state, round);
  if (!entry) fail("当前轮次不存在");
  const audit = lastAudit(state);
  if (state.final_audit.reentry_pending && audit?.status === "complete") {
    assertAuditCount(data, audit, "终审 finding 尚未全部记录");
  }
  const errors = [];
  const counts = countRoundCandidates(project, entry, data, errors);
  if (errors.length) fail(errors.join("; "));
  if (entry.gate_failure_pending) {
    // A duplicate can link to a previously adjudicated finding; a screened preference cannot.
    if (counts.replay_eligible + counts.duplicates <= entry.replay_eligible + entry.duplicates) {
      fail("门禁失败后须用 new-inbox 补记失败候选，独立裁决或关联重复项后再关轮");
    }
    delete entry.gate_failure_pending;
  }
  // Reopened work may change HEAD. Retain the earlier run as history, not as the new gate.
  if (entry.regression_gate && (!state.last_full_run || entry.regression_gate.tested_commit !== gitHead(project))) {
    retireRegressionGate(entry);
  }
  Object.assign(entry, counts);
  entry.status = "completed";
  entry.completed_at = now();
  state.rounds_consumed = round;
  state.active_finding = null;
  clearStagedBaseline(state);
  event(state, "round_decision", "核对轮末门禁");
}

function promoteBatchPending(project, state, data, round) {
  const pending = data.findings.filter(finding => finding.verification === "batch_pending" && finding.adjacent_round === round.round);
  if (!pending.length) return;
  const full = round.regression_gate;
  const adjacent = round.adjacent_batch;
  const head = gitHead(project);
  if (!testPolicy.batchGatesReady(full, adjacent, head, testPolicy.gitTree(project, head))) {
    fail("batch_pending finding 只有在轮末 full 和相邻聚合都对同一当前 HEAD/tree 通过后才能升级 pass");
  }
  for (const finding of pending) {
    const receipt = testPolicy.batchResolutionReceipt(project, finding, state, round.round);
    if (!receipt) fail(`${finding.id}: 无法生成 batch_resolution receipt`);
    finding.verification = "pass";
    finding.verified_at = now();
    finding.adjacent_status = "pass";
    finding.batch_resolution = receipt;
    finding.updated_at = now();
  }
}

function earlyConvergence(state, config) {
  const completed = completedRounds(state);
  return completed.length >= Math.max(2, config.clean_rounds) &&
    completed.slice(-config.clean_rounds).every((round) => round.new_in_scope_p0p1p2 === 0);
}

function canReportUnpassedGate(state, config, data, round) {
  if (!state.final_audit.reentry_pending || !round) return false;
  const audit = lastAudit(state);
  if (audit?.status !== "complete" || audit.round !== round.round) return false;
  const findings = auditFindingsFor(data, audit);
  if (auditReentryTarget(state, config, findings) !== "report" || !findings.some(item => item.decision === "accepted")) return false;
  // A failed full moves to history on re-entry. Missing evidence alone cannot justify an exit.
  const full = round.regression_gate ?? round.regression_gate_attempts.at(-1);
  return [full, round.adjacent_batch].some(gate => ["fail", "inconclusive"].includes(gate?.status));
}

function blockedPreflight(project, state) {
  const batch = state.final_audit.preflight_batches.find(item => item.attempt === state.final_audit_attempt + 1);
  // Promoting the last remaining test can retire the entire preflight plan.
  return batch?.status === "blocked" && testPolicy.adjacentTestPaths(state, project).length ? batch : null;
}

function roundDecisionHint(project, config, state, data) {
  let target;
  if (state.final_audit.reentry_pending) {
    const audit = lastAudit(state);
    if (!audit || !auditCountSatisfied(data, audit)) return "advance --to adjudication 补齐终审裁决";
    target = auditReentryTarget(state, config, auditFindingsFor(data, audit));
  } else {
    target = earlyConvergence(state, config) || !canTriggerNewRound(state, config) ? "final_audit" : "review";
  }
  const round = roundEntry(state, state.current_round);
  const aggregate = state.final_audit.preflight_batches.find((item) => item.attempt === state.final_audit_attempt + 1);
  const planned = testPolicy.roundAdjacentPaths(state, state.current_round);
  const batch = round?.adjacent_batch;
  const needsBatch = planned.length && (JSON.stringify(batch?.test_paths) !== JSON.stringify(planned) ||
    (["pass", "blocked"].includes(batch.status) && batch.tested_commit !== state.current_head));
  const stopped = blockedPreflight(project, state);
  if (batch?.status === "blocked" || stopped) {
    if (needsBatch) return "登记本轮相邻批测";
    if (stopped && (stopped.round !== state.current_round || stopped.tested_commit !== state.current_head ||
        JSON.stringify(stopped.test_paths) !== JSON.stringify(testPolicy.adjacentTestPaths(state, project)))) {
      return "重新登记终审前聚合批测";
    }
    return "相邻批测 blocked，恢复后重测，或 advance --to report 后运行 reviewctl finalize --status incomplete --reason TEXT";
  }
  if (target === "report" && canReportUnpassedGate(state, config, data, round)) {
    if (needsBatch) return "登记本轮相邻批测";
    return "advance --to report，保留未通过的门禁，运行 reviewctl finalize --status incomplete --reason TEXT";
  }
  if (round?.gate_failure_pending) return "advance --to adjudication，登记失败候选并裁决";
  if ([round?.regression_gate, round?.adjacent_batch, aggregate].some((gate) => ["fail", "inconclusive"].includes(gate?.status))) {
    return "检查未通过的门禁，重测或 advance --to adjudication";
  }
  const hints = [];
  if (testPolicy.usesRoundFullGate(testPolicy.parseBaselinePolicy(project).policy) && round?.regression_gate?.status !== "pass") {
    hints.push(state.last_full_run && state.last_full_run.tested_commit === state.current_head
      ? "确认运行输入未变后优先尝试 record-round-regression --reuse" : "登记本轮 full 回归");
  }
  if (needsBatch) hints.push("核对本轮相邻批测");
  if (target === "final_audit" && aggregate?.status !== "pass" && testPolicy.adjacentTestPaths(state, project).length) hints.push("核对终审前聚合批测");
  hints.push(`门禁通过后 advance --to ${target}`);
  return hints.join("，");
}

function validateDeferredReviews(state, data) {
  const errors = [];
  for (const finding of data.findings) {
    if (!needsDeferredReview(finding, state.current_round)) continue;
    if (finding.deferred_review_round !== state.current_round) {
      errors.push(`${finding.id}: 更早轮次的 deferred 尚未在 round ${state.current_round} 给出复核结论，运行 record-deferred-review --id ${finding.id} --action include|continue|reject --reason TEXT`);
      continue;
    }
    if (!DEFERRED_REVIEW_ACTIONS.includes(finding.deferred_review_action)) {
      errors.push(`${finding.id}: deferred 复核结论非法`);
    } else if (DEFERRED_DECISIONS[finding.deferred_review_action] !== finding.decision) {
      errors.push(`${finding.id}: deferred 复核结论 ${finding.deferred_review_action} 与 decision=${finding.decision} 不一致`);
    }
    if (!finding.deferred_review_reason) {
      errors.push(`${finding.id}: deferred 复核缺少理由`);
    }
  }
  return errors;
}

function commandAdvance(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const target = stringFlag(flags, "to", { required: true });
  if (!PHASES.includes(target)) fail(`目标阶段非法：${target}`);
  const baselinePolicy = testPolicy.parseBaselinePolicy(project);
  const projectResult = validateProject(project, config, state, data, baselinePolicy,
    {
      requireBaseline: state.current_phase === "baseline" && target === "review",
      allowStagedFindingRound: state.current_phase === "review" && target === "adjudication" ? state.current_round : null,
    });
  const from = state.current_phase;
  const round = roundEntry(state, state.current_round);
  const blockedAdjacentExit = from === "round_decision" &&
    (round?.adjacent_batch?.status === "blocked" || Boolean(blockedPreflight(project, state)));
  // A closed audit can still be documented as incomplete when a previously
  // recorded adjacent batch no longer matches its test files. Keep the errors
  // in projectResult so finalize --status incomplete reports them. Every other
  // state or evidence error continues to block the transition.
  const incompleteAdjacentDrift = target === "report" &&
    (blockedAdjacentExit || (from === "final_audit" && state.final_audit.blocked_attempt != null)) &&
    projectResult.errors.length > 0 &&
    projectResult.errors.every((error) =>
      /^(?:round \d+|final audit attempt \d+): adjacent test hash 不匹配：.+$/.test(error) ||
      /^(?:round \d+|final audit attempt \d+): adjacent test 不存在或不是普通文件：.+$/.test(error) ||
      /^R\d+-F\d{3}-(?:SEC|FUNC|REL|API|PERF|UX|OPS|PROD): 相邻测试不存在或不是普通文件：.+$/.test(error));
  const onlyAdjacentEvidenceDrift = (errors) => errors.length > 0 &&
    errors.every((error) =>
      /^(?:round \d+|final audit attempt \d+): adjacent test hash 不匹配：.+$/.test(error) ||
      /^(?:round \d+|final audit attempt \d+): adjacent test 不存在或不是普通文件：.+$/.test(error));
  if (projectResult.errors.length && !incompleteAdjacentDrift) {
    fail(`状态校验失败：${projectResult.errors.join("\nERROR: ")}`);
  }
  const archive = from !== "report" && projectResult.archivedAuditAttempt;
  if (archive && target !== "report") {
    fail("终审提交已脱离 HEAD 历史，保留未裁决候选，执行 advance --to report 后以 incomplete 收尾");
  }
  if (!archive && !TRANSITIONS[from].includes(target)) fail(`非法状态转移：${from} -> ${target}`);
  if (flags.finding !== undefined && target !== "repair") fail("--finding 仅用于 advance --to repair");

  let blockedExit = false;
  if (!archive && from === "round_decision" && target !== "adjudication") {
    if (round?.gate_failure_pending) fail("全历史相邻测试或轮末门禁失败，先 advance --to adjudication 登记失败候选并裁决");
    const stopped = blockedPreflight(project, state);
    blockedExit = round?.adjacent_batch?.status === "blocked" || Boolean(stopped);
    if (blockedExit && target !== "report") fail("相邻批测 blocked，恢复后重测或 advance --to report 以 incomplete 收尾");
    const incompleteOnly = target === "report" && (blockedExit || canReportUnpassedGate(state, config, data, round));
    if (!incompleteOnly && testPolicy.usesRoundFullGate(baselinePolicy.policy)) {
      if (round?.regression_gate?.status !== "pass" || !state.last_full_run) {
        fail("必须先通过当前 HEAD 的轮末 full regression gate");
      }
    }
    const batchStatus = round?.adjacent_batch?.status;
    const allowInconclusive = target === "final_audit" || (target === "report" && state.final_audit.reentry_pending);
    const pendingAdjacent = data.findings.some((finding) =>
      finding.adjacent_round === state.current_round &&
      ["pass", "batch_pending"].includes(finding.verification) && (finding.adjacent_tests || []).length > 0 &&
      finding.adjacent_status !== "pass"
    );
    const batchBlocked = batchStatus === "inconclusive" ? !allowInconclusive : batchStatus === "fail" || pendingAdjacent;
    if (!incompleteOnly && batchBlocked) {
      fail("本轮相邻测试批测未通过；必须先处理失败/阻塞项，不能开始下一轮或终审");
    }
    const roundErrors = [];
    testPolicy.validateAdjacentBatch(project, round, state, data, roundErrors, baselinePolicy.policy);
    if (roundErrors.length && !(incompleteOnly && onlyAdjacentEvidenceDrift(roundErrors))) {
      fail(`本轮相邻批测证据无效：${roundErrors.join("; ")}`);
    }
    if (stopped) {
      const errors = [];
      testPolicy.validateFinalAdjacentBatch(project, state, data, errors, stopped.attempt, baselinePolicy.policy, undefined, true);
      if (errors.length && !(incompleteAdjacentDrift && onlyAdjacentEvidenceDrift(errors))) {
        fail(`终审前阻塞批测证据无效：${errors.join("; ")}`);
      }
      state.final_audit.blocked_attempt = stopped.attempt;
    }
    if (target === "final_audit") {
      const evidenceErrors = [];
      state.final_audit.started_paths = testPolicy.validateFinalAdjacentBatch(
        project, state, data, evidenceErrors, state.final_audit_attempt + 1, baselinePolicy.policy);
      if (evidenceErrors.length) fail(`终审前必须通过全历史相邻测试聚合批测：${evidenceErrors.join("; ")}`);
    }
    if (!incompleteOnly && ["review", "final_audit"].includes(target) && !projectClean(project, baselinePolicy.policy.layout)) {
      fail("轮末 full/相邻门禁通过后项目工作树出现未提交改动；恢复干净状态并重跑受影响门禁后再推进");
    }
    if (!incompleteOnly) promoteBatchPending(project, state, data, round);
  }

  if (!archive && from === "adjudication") {
    const deferredErrors = validateDeferredReviews(state, data);
    if (deferredErrors.length) fail(deferredErrors.join("; "));
  }

  if (archive) {
    // Preserve the interrupted round and keep this exit incomplete even if HEAD is restored.
    state.final_audit.archived_attempt = archive;
    state.final_audit.reentry_pending = false;
    event(state, "report", "终审提交不在当前 HEAD 历史中，运行 reviewctl finalize --status incomplete --reason TEXT");
  } else if (from === "baseline" && target === "review") {
    const errors = [];
    const baselineEvidence = EVIDENCE + "/baseline-full.json";
    if (testPolicy.usesRoundFullGate(baselinePolicy.policy) && fs.existsSync(path.join(project, baselineEvidence))) {
      const file = testPolicy.resolveEvidencePath(project, baselineEvidence, errors, "baseline full evidence");
      if (errors.length) fail(errors.join("; "));
      const run = JSON.parse(readText(file)).full_suite;
      errors.push(...testPolicy.validateFullRun(project, run, baselinePolicy.policy, "baseline full", testPolicy.gitTree(project, "HEAD")));
      if (run?.tested_commit !== config.baseline_head || run?.tested_commit !== gitHead(project) || run?.log !== baselinePolicy.policy.baselineLog ||
          run?.expected_test_count_delta !== 0 || run?.expected_skipped_count_delta !== 0) errors.push("baseline-full.json 必须对应 baseline HEAD、原始日志和基线计数");
      if (errors.length) fail(errors.join("; "));
      rememberFullRun(project, state, "baseline", baselineEvidence, run);
    }
    state.current_round = 1;
    state.rounds_consumed = 0;
    const round = ensureRound(state, 1);
    round.status = "in_progress";
    event(state, "review", "启动第 1 轮评审角色，并用 reviewctl new-inbox 创建 inbox");
  } else if (from === "review" && target === "adjudication") {
    const round = roundEntry(state, state.current_round);
    if (!round) fail("当前轮次不存在");
    round.roles = roundReviewRoles(project, state.current_round);
    round.status = "in_progress";
    event(state, "adjudication", "筛查、去重、裁决和复核 deferred，有待修项时 advance --to repair --finding ID");
  } else if (from === "adjudication" && target === "repair") {
    selectRepair(project, state, data, flags);
  } else if (from === "adjudication" && target === "round_decision") {
    if (pendingAccepted(data).length > 0) fail("仍有待修复的 accepted finding，不能进入 round_decision");
    completeRound(project, state, data);
  } else if (from === "repair" && target === "verification") {
    const finding = findingById(data, state.active_finding);
    if (!finding) fail("active_finding 不存在");
    if (isTerminal(finding)) fail(`${finding.id}: 已终结，需先重新裁决`);
    assertRepairBudget(finding);
    if (!["fixed", "already_fixed"].includes(finding.implementation_status)) {
      fail(`${finding.id}: 先运行 reviewctl record-implementation`);
    }
    const evidenceDir = path.resolve(project, finding.evidence_dir);
    if (!fs.existsSync(path.join(evidenceDir, "implementation-result.md"))) {
      fail(`${finding.id}: 缺少 implementation-result.md`);
    }
    if (finding.manual !== true && (!finding.test_files || finding.test_files.length === 0)) {
      fail(`${finding.id}: 缺少测试文件（manual finding 除外）`);
    }
    finding.verification = "pending";
    event(state, "verification", `验证 ${finding.id}`);
  } else if (from === "repair" && target === "adjudication") {
    const active = findingById(data, state.active_finding);
    if (!active) fail("active_finding 不存在");
    state.active_finding = null;
    clearStagedBaseline(state);
    event(state, "adjudication", "重新裁决无法修复或需要调整范围的 finding");
  } else if (from === "verification" && target === "adjudication") {
    const active = findingById(data, state.active_finding);
    if (!active) fail("active_finding 不存在");
    if (active.verification === "pending") fail(`${active.id}: 先登记当前验证结果`);
    state.active_finding = null;
    clearStagedBaseline(state);
    event(state, "adjudication", "裁决验证阶段发现的新问题或回归");
  } else if (from === "repair" && target === "round_decision") {
    const active = findingById(data, state.active_finding);
    if (!active) fail("active_finding 不存在");
    if (!isTerminal(active)) fail(`${active.id} 还未终结`);
    const pending = pendingAccepted(data).filter((finding) => finding.id !== active.id);
    if (pending.length) fail(`还有待修复 finding：${pending.map((finding) => finding.id).join(", ")}；先运行 next-finding`);
    completeRound(project, state, data);
  } else if (from === "verification" && target === "verification") {
    const finding = findingById(data, state.active_finding);
    if (finding?.verification !== "inconclusive" || finding.unresolved) fail("只有尚未解决的 inconclusive 验证可以重新委派");
    assertRepairBudget(finding);
    finding.verification = "pending";
    event(state, "verification", `重新验证 ${finding.id}`);
  } else if (from === "verification" && target === "repair") {
    const finding = findingById(data, state.active_finding);
    if (!finding) fail("active_finding 不存在");
    if (finding.verification === "pending") fail(`${finding.id}: 先登记当前验证结果`);
    if (finding.verification === "fail" && !finding.unresolved && finding.verification_attempts < 2) {
      if (flags.finding !== undefined && stringFlag(flags, "finding", { required: true }).toUpperCase() !== finding.id) {
        fail(`${finding.id} 验证失败，需先重新修复或裁决`);
      }
      finding.verification = "pending";
      finding.implementation_status = "none";
      captureStagedBaseline(project, state);
      event(state, "repair", `重新修复 ${finding.id}`);
    } else {
      if (!isTerminal(finding)) fail(`${finding.id} 还未终结，先重新验证、裁决或登记 unresolved`);
      selectRepair(project, state, data, flags);
    }
  } else if (from === "verification" && target === "round_decision") {
    const unverified = pendingAccepted(data);
    if (unverified.length) {
      fail(`仍有未终结的 accepted finding：${unverified.map((item) => item.id).join(", ")}`);
    }
    completeRound(project, state, data);
  } else if (from === "round_decision" && target === "adjudication") {
    const round = roundEntry(state, state.current_round);
    const aggregate = state.final_audit.preflight_batches.find((item) => item.attempt === state.final_audit_attempt + 1);
    const regressionStatus = round?.regression_gate?.status;
    if (["fail", "inconclusive"].includes(round?.adjacent_batch?.status) || ["fail", "inconclusive"].includes(aggregate?.status) || ["fail", "inconclusive"].includes(regressionStatus)) {
      const batchStatus = ["fail", "inconclusive"].includes(regressionStatus)
        ? regressionStatus
        : (["fail", "inconclusive"].includes(aggregate?.status) ? aggregate.status : round.adjacent_batch.status);
      reopenCurrentRound(state);
      if (["fail", "inconclusive"].includes(regressionStatus)) {
        retireRegressionGate(round);
      }
      for (const finding of data.findings) {
        if (finding.adjacent_round === state.current_round && (finding.adjacent_tests || []).length) {
          finding.adjacent_status = "pending";
        }
      }
      event(state, "adjudication", batchStatus === "inconclusive"
        ? "处理门禁阻塞，关轮后重测"
        : "门禁失败，登记候选并裁决，关轮后重测");
    } else if (state.final_audit.reentry_pending) {
      const audit = lastAudit(state);
      if (!audit || audit.status !== "complete") fail("最终审计未完成");
      if (auditCountSatisfied(data, audit)) fail("终审 finding 已全部记录，不需要回到 adjudication");
      reopenCurrentRound(state);
      event(state, "adjudication", "补记终审 finding 的裁决");
    } else {
      fail("只有门禁失败、阻塞或待补记终审 finding 时才能进入 adjudication");
    }
  } else if (from === "round_decision" && target === "review") {
    if (!canTriggerNewRound(state, config)) fail("已达到 max_rounds，不能再开常规评审轮");
    if (state.final_audit.reentry_pending && state.final_audit_attempt >= 3) {
      fail("最终审计已达 3 次，不能开新常规轮；应进入 report 并标记 INCOMPLETE");
    }
    state.current_round += 1;
    const round = ensureRound(state, state.current_round);
    round.status = "in_progress";
    event(state, "review", `启动第 ${state.current_round} 轮评审角色`);
  } else if (from === "round_decision" && target === "final_audit") {
    if (state.rounds_consumed < 2) fail("至少完成 2 轮常规评审才能进入最终审计");
    if (state.final_audit.reentry_pending) {
      if (state.final_audit_attempt >= 3) {
        fail("最终审计已达 3 次，不能再次终审；应进入 report 并标记 INCOMPLETE");
      }
      const auditReauditAllowedAtBudget = state.rounds_consumed >= config.max_rounds &&
        auditReentryTarget(state, config, auditFindingsFor(data, lastAudit(state))) === "final_audit";
      if (state.current_round <= state.final_audit.reentry_after_round && !auditReauditAllowedAtBudget) {
        fail("终审发现新问题后必须先完成新的常规评审轮，再重新终审");
      }
    } else if (!earlyConvergence(state, config) && state.rounds_consumed !== config.max_rounds) {
      fail("未满足提前收敛，也未达到 max_rounds");
    }
    const attempt = state.final_audit_attempt + 1;
    if (attempt > 3) fail("最终审计最多 3 次尝试");
    state.final_audit_attempt = attempt;
    state.final_audit.started_head = gitHead(project);
    ensureDir(
      path.join(project, EVIDENCE, `round-${state.current_round}`, "final-audit", `attempt-${attempt}`)
    );
    event(state, "final_audit", `启动最终审计 attempt ${attempt}（盲扫）`);
  } else if (from === "final_audit" && target === "adjudication") {
    const audit = lastAudit(state);
    if (!audit || audit.status !== "complete") fail("先运行 reviewctl record-audit");
    if (audit.new_issues <= 0) fail("终审没有新问题，不应回到 adjudication");
    reopenCurrentRound(state);
    state.final_audit.reentry_pending = true;
    state.final_audit.reentry_after_round = state.current_round;
    event(state, "adjudication", "裁决终审发现的新问题");
  } else if (from === "final_audit" && target === "report") {
    const audit = lastAudit(state);
    if (!audit) fail("最终审计未记录");
    if (audit.status === "failed") {
      state.final_audit.reentry_pending = false;
      event(state, "report", "最终审计失败，运行 reviewctl finalize --status incomplete --reason TEXT");
    } else if (audit.status !== "complete") {
      fail("最终审计未完成");
    } else {
      if (audit.new_issues > 0) fail("终审仍有新问题，必须先回到 adjudication 处理后再 report");
      const baseline = testPolicy.parseBaselinePolicy(project);
      if (baseline.errors.length) fail(baseline.errors.join("; "));
      state.final_audit.reentry_pending = false;
      event(state, "report", incompleteAdjacentDrift
        ? "终审后相邻批测证据已变化，运行 reviewctl finalize --status incomplete --reason TEXT 并保留校验错误"
        : "运行 reviewctl finalize --status ...");
    }
  } else if (blockedExit) {
    if (state.final_audit.reentry_pending) assertAuditCount(data, lastAudit(state), "终审 finding 尚未全部记录");
    state.final_audit.reentry_pending = false;
    event(state, "report", "相邻批测 blocked，运行 reviewctl finalize --status incomplete --reason TEXT");
  } else if (from === "round_decision" && target === "report") {
    if (!state.final_audit.reentry_pending) {
      fail("只有终审新问题后的收尾才能从 round_decision 进入 report");
    }
    const audit = lastAudit(state);
    if (!audit || audit.status !== "complete") fail("最终审计未完成");
    assertAuditCount(data, audit, "终审 finding 尚未全部记录");
    const findings = auditFindingsFor(data, audit);
    const next = auditReentryTarget(state, config, findings);
    if (next === "final_audit") fail("补评已完成，必须先 advance --to final_audit 重新终审");
    if (next === "review") {
      fail("终审新 accepted finding 修复后必须开新的常规评审轮并重新终审");
    }
    state.final_audit.reentry_pending = false;
    event(state, "report", findings.some(item => item.decision === "accepted")
      ? "补评或重审预算已耗尽，运行 reviewctl finalize --status incomplete --reason TEXT" : "运行 reviewctl finalize --status ...");
  } else {
    fail(`未实现的转移：${from} -> ${target}`);
  }

  state.last_transition = { from, to: target, at: now() };
  persist(project, config, state, data);
  console.log(`advanced ${from} -> ${target}，next_action=${state.next_action}`);
}

function renderFinalReport(project, state, config, data, status, reasons) {
  const cov = coverage(data);
  const lines = [
    "# Final Review Report",
    "",
    "<!-- Generated by reviewctl finalize. Add narrative below if needed. -->",
    "",
    `- Status: ${status.toUpperCase()}`,
    `- Rounds: ${state.rounds_consumed}/${config.max_rounds}`,
    `- Final audit attempts: ${state.final_audit_attempt}`,
    `- Coverage raw: ${cov.raw_percent === null ? "N/A" : `${cov.raw_percent}%`} (${cov.numerator}/${cov.denominator})`,
    `- Coverage exemptions: ${cov.exemptions}`,
    `- Coverage adjusted: ${cov.adjusted_percent === null ? "N/A" : `${cov.adjusted_percent}%`} (${cov.numerator}/${cov.adjusted_denominator})`,
    "",
    "## Findings by Severity",
    "",
    "| Severity | Accepted | Deferred | Rejected | Needs evidence |",
    "|----------|----------|----------|----------|----------------|",
  ];
  for (const severity of ["P0", "P1", "P2", "P3"]) {
    const group = data.findings.filter((finding) => finding.severity === severity);
    lines.push(
      `| ${severity} | ${group.filter((finding) => finding.decision === "accepted").length} | ${group.filter((finding) => finding.decision === "deferred").length} | ${group.filter((finding) => finding.decision === "rejected").length} | ${group.filter((finding) => finding.decision === "needs-evidence").length} |`
    );
  }

  lines.push(
    "",
    "## Findings",
    "",
    "| Finding | Severity | Decision | Verification | Commit |",
    "|---------|----------|----------|--------------|--------|"
  );
  for (const finding of data.findings) {
    lines.push(
      `| ${finding.id} | ${finding.severity} | ${finding.decision} | ${finding.verification} | ${finding.commit || "-"} |`
    );
  }
  if (data.findings.length === 0) lines.push("| - | - | - | - | - |");

  lines.push("", "## Residual Risks", "");
  const deferred = data.findings.filter((finding) => finding.decision === "deferred");
  const needs = data.findings.filter((finding) => finding.decision === "needs-evidence");
  if (!deferred.length && !needs.length) lines.push("- none");
  for (const finding of deferred) {
    lines.push(`- ${finding.id}: deferred — ${finding.deferred_reason || "no reason"}; ${finding.disposition_plan || "no plan"}`);
  }
  for (const finding of needs) {
    lines.push(`- ${finding.id}: needs-evidence — ${finding.needs_evidence_clarity || "no clarity"}`);
  }

  const blocked = data.findings.filter(
    (finding) => finding.verification === "blocked_by_user_changes"
  );
  if (blocked.length) {
    lines.push("", "## Manual Merge Required", "");
    lines.push("**Do not deploy until manual merge is complete.**");
    for (const finding of blocked) {
      lines.push("", `### ${finding.id}`, "");
      const implementationPath = path.resolve(project, finding.evidence_dir, "implementation-result.md");
      const guidance = fs.existsSync(implementationPath)
        ? extractSection(readText(implementationPath), "Manual Merge Guidance")
        : "";
      lines.push(guidance || `See ${finding.evidence_dir}/implementation-result.md`);
    }
  }

  const screeningPath = path.join(project, EVIDENCE, "screening-log.md");
  if (fs.existsSync(screeningPath)) {
    const entries = readText(screeningPath).split(/\r?\n/);
    const observations = entries.filter((line) => /^\s*(?:[-*]\s+)?awareness[:：]\s*\S/i.test(line));
    if (observations.length) lines.push("", "## Awareness", "", ...observations);
    const preferences = entries.filter((line) => /screened_out_preference/i.test(line));
    if (preferences.length) {
      lines.push("", "## Screened Preferences", "");
      lines.push(...preferences.map((line) => `- ${line.trim().replace(/^[-*]\s*/, "")}`));
    }
  }

  const baselinePath = path.join(project, EVIDENCE, "baseline.md");
  if (fs.existsSync(baselinePath)) {
    const userChanges = readText(baselinePath)
      .split(/\r?\n/)
      .find((line) => /Existing user changes\s*:/i.test(line));
    lines.push("", "## User Changes Not Included", "");
    lines.push(
      userChanges
        ? `- ${userChanges.trim().replace(/^[-*]\s*/, "")}`
        : "- See .review-evidence/baseline.md"
    );
  }

  if (status === "incomplete" && reasons.length) {
    lines.push("", "## Incomplete Reasons", "");
    for (const reason of reasons) lines.push(`- ${reason}`);
  }

  const marker = "<!-- END GENERATED -->";
  lines.push("", marker);
  const reportPath = path.join(project, EVIDENCE, "final-report.md");
  if (fs.existsSync(reportPath)) {
    const existing = readText(reportPath);
    const markerIndex = existing.indexOf(marker);
    if (markerIndex >= 0) {
      const userTail = existing.slice(markerIndex + marker.length).trim();
      if (userTail) lines.push("", userTail);
    }
  }
  writeTextAtomic(reportPath, lines.join("\n"));
}

function commandFinalize(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (state.current_phase !== "report") fail(`finalize 只能在 report 阶段使用，当前 ${state.current_phase}，下一步 ${state.next_action}`);
  const status = stringFlag(flags, "status", { required: true });
  if (!["converged", "converged_with_manual_merge", "incomplete"].includes(status)) {
    fail("status 必须是 converged、converged_with_manual_merge 或 incomplete");
  }
  const incompleteReason = status === "incomplete" ? stringFlag(flags, "reason", { fallback: null }) : null;
  if (status === "incomplete" && !incompleteReason?.trim()) fail("finalize --status incomplete 必须提供 --reason TEXT");
  if (status === "incomplete" && /[\r\n\0]/.test(incompleteReason)) fail("--reason 必须是单行文本");
  const target = status === "converged_with_manual_merge" ? "converged_with_manual_merge" : "converged";
  const validation = validateProject(project, config, state, data);
  if (["incomplete", "converged", "converged_with_manual_merge"].includes(state.overall_status)) {
    if (validation.errors.length) fail(`证据校验失败：\n- ${validation.errors.join("\n- ")}`);
    const reportPath = path.join(project, EVIDENCE, "final-report.md");
    if (!state.final_report_sha256 || !fs.existsSync(reportPath) ||
        generatedReportFingerprint(readText(reportPath)) !== state.final_report_sha256) {
      fail("流程已收尾，但 final-report.md 指纹缺失或不匹配；保留现场并检查报告与 state.json");
    }
    if (status !== state.overall_status) fail(`流程已收尾为 ${state.overall_status}，不能改为 ${status}`);
    const auditedCommit = lastAudit(state)?.full_evidence?.tested_commit;
    if (auditedCommit && gitNameOnlyPaths(project,
        ["diff", "--name-only", "--ignore-submodules=none", "-z", auditedCommit, "HEAD", "--", ".", ":(exclude).review-evidence"]).length) {
      fail("最终审计后项目提交内容发生变化；已收尾报告保持不变");
    }
    console.log(`already finalized: ${state.overall_status}; final-report.md 保持不变`);
    return;
  }
  if (status !== "incomplete") {
    const baseline = testPolicy.parseBaselinePolicy(project);
    if (baseline.policy) {
      try {
        if (!projectClean(project, baseline.policy.layout)) validation.errors.push("收敛时项目工作树或 index 有未提交改动");
      } catch (error) {
        validation.errors.push(error.message);
      }
    }
  }
  const ackEmptyCoverage = boolFlag(flags["ack-empty-coverage"], "ack-empty-coverage");
  const reasons = convergenceReasons(state, config, data, target, { ackEmptyCoverage });
  const auditedCommit = lastAudit(state)?.full_evidence?.tested_commit;
  if (validation.archivedAuditAttempt) {
    reasons.push(`终审提交 ${auditedCommit} 曾脱离 HEAD 历史，只能以 incomplete 收尾`);
  } else if (auditedCommit && gitNameOnlyPaths(project,
      ["diff", "--name-only", "--ignore-submodules=none", "-z", auditedCommit, "HEAD", "--", ".", ":(exclude).review-evidence"]).length) {
    reasons.push("最终审计后项目提交内容发生变化");
  }
  if (status !== "incomplete" && validation.errors.length) {
    fail(`证据校验失败：\n- ${validation.errors.join("\n- ")}`);
  }
  if (status !== "incomplete" && reasons.length) {
    fail(`不满足 ${status}：\n- ${reasons.join("\n- ")}`);
  }
  if (status === "incomplete") {
    reasons.push(incompleteReason.trim());
    const baseline = testPolicy.parseBaselinePolicy(project);
    if (baseline.policy) {
      try {
        if (!projectClean(project, baseline.policy.layout)) reasons.push("项目工作树或 index 有未提交改动");
      } catch (error) {
        reasons.push(error.message);
      }
    }
    reasons.push(...validation.errors);
  }
  state.overall_status = status;
  state.last_completed_event = `finalized: ${status}`;
  state.next_action = "review complete";
  renderFinalReport(project, state, config, data, status, reasons);
  state.final_report_sha256 = generatedReportFingerprint(readText(path.join(project, EVIDENCE, "final-report.md")));
  persist(project, config, state, data);
  console.log(`finalized: ${status}`);
  if (reasons.length) console.log(`reasons:\n- ${reasons.join("\n- ")}`);
}

function commandValidate(flags) {
  const project = projectRoot(flags);
  const json = boolFlag(flags.json, "json");
  let result;
  try {
    const { config, state, data } = loadAll(project);
    result = validateProject(project, config, state, data);
  } catch (error) {
    if (!json) throw error;
    result = { errors: [error.message], warnings: [], coverage: null };
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.errors.length) process.exitCode = 1;
    return;
  }
  for (const warning of result.warnings) console.warn(`WARN: ${warning}`);
  for (const error of result.errors) console.error(`ERROR: ${error}`);
  if (result.errors.length) {
    console.error(`validation failed: ${result.errors.length} error(s)，用 validate --json 获取完整诊断`);
    process.exitCode = 1;
    return;
  }
  console.log("validation OK");
}

function commandCoverage(flags) {
  const project = projectRoot(flags);
  const { data } = loadAll(project);
  const cov = coverage(data);
  console.log(
    `coverage: raw ${cov.numerator}/${cov.denominator} (${cov.raw_percent === null ? "N/A" : `${cov.raw_percent}%`}), adjusted ${cov.numerator}/${cov.adjusted_denominator} (${cov.adjusted_percent === null ? "N/A" : `${cov.adjusted_percent}%`}), exemptions ${cov.exemptions}`
  );
}

function commandRunLogged(flags, positionals, batchId = null) {
  const options = ["project", "command", "log", "quality", "candidate", "shell"];
  if (positionals.length || Object.keys(flags).some(key => !options.includes(key))) {
    fail("run-logged 收到多余参数，请把完整项目命令作为一个参数传给 --command");
  }
  const project = projectRoot(flags);
  const command = stringFlag(flags, "command", { required: true });
  if (/[\r\n\0]/.test(command)) fail("--command 必须是单行完整命令");
  const log = path.resolve(project, stringFlag(flags, "log", { required: true }));
  if (testPolicy.isAdjacentReportName(log)) fail("--log 不能使用 CLI 自动生成的 adjacent-batch.md 或其归档，请分配独立原始日志");
  const shell = stringFlag(flags, "shell", { required: flags.shell !== undefined });
  if (process.platform === "win32" && shell && /^bash(?:\.exe)?$/i.test(path.basename(shell)) && !path.isAbsolute(shell)) {
    fail("Windows 上 --shell bash 可能启动 WSL，请传入 Git Bash 的绝对路径，例如 --shell \"C:\\Program Files\\Git\\bin\\bash.exe\"");
  }
  if (!fs.statSync(project).isDirectory()) fail("工作目录不存在：" + project);
  const prefix = boolFlag(flags.quality, "quality") ? "QUALITY_" : "";
  const candidate = boolFlag(flags.candidate, "candidate");
  if (candidate && fs.existsSync(path.join(project, EVIDENCE, "state.json"))) {
    fail("不能在评审主工作树执行 --candidate，请先切换到分配的候选 worktree 并运行 optimistic-check");
  }
  const before = candidate ? candidateCheckout(project) : null;
  if (candidate && !gitStatusClean(project)) fail("候选预检前有未提交改动，请先核对候选 HEAD");
  const tree = candidate ? testPolicy.gitTree(project, before.head) : null;
  ensureDir(path.dirname(log));
  let fd;
  try {
    fd = fs.openSync(log, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") fail("日志已存在，请读取原日志。确需另跑时使用新路径：" + log);
    throw error;
  }
  try {
    const runId = require("node:crypto").randomBytes(16).toString("hex");
    fs.writeSync(fd, prefix + "COMMAND=" + command + "\n");
    if (batchId) fs.writeSync(fd, "ADJACENT_BATCH=" + batchId + "\n");
    if (candidate) fs.writeSync(fd, `${prefix}TREE_HASH=${tree}\nCANDIDATE_REF=${before.ref}\n`);
    fs.writeSync(fd, `REVIEWCTL_BEGIN=${runId}\n`);
    if (candidate) {
      fs.writeSync(fd, `CANDIDATE_HEAD=${before.head}\nCANDIDATE_WORKTREE=${JSON.stringify(before.worktree)}\n`);
      fs.writeSync(fd, `CANDIDATE_COMMON_DIR=${JSON.stringify(before.common)}\n`);
    }
    console.log("LOG=" + log);
    const spawnOptions = { cwd: project, stdio: ["inherit", fd, fd] };
    let result;
    if (shell && /^(?:powershell|pwsh)(?:\.exe)?$/i.test(path.basename(shell))) {
      // -Command otherwise maps a native program's nonzero exit code to 1.
      const script = command + "\nif ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1";
      result = spawnSync(shell, ["-NonInteractive", "-Command", script], spawnOptions);
    } else {
      result = spawnSync(command, { ...spawnOptions, shell: shell || true });
    }
    if (result.error || result.status === null) {
      const reason = result.error?.message || "signal " + result.signal;
      fs.writeSync(fd, "\nRUN_ERROR=" + reason + "\n");
      fail("运行中断，查看日志：" + log + " (" + reason + ")");
    }
    if (candidate) {
      try {
        const after = candidateCheckout(project);
        if (after.head !== before.head || after.ref !== before.ref || after.worktree !== before.worktree ||
            after.common !== before.common || after.gitDir !== before.gitDir || !gitStatusClean(project, { log })) {
          fail("候选预检期间 HEAD、分支或工作区发生变化，请核对后使用新日志重跑");
        }
      } catch (error) {
        // Leave the run incomplete so even a zero exit cannot certify this tree.
        fs.writeSync(fd, `\nRUN_ERROR=${error.message}\n`);
        throw error;
      }
    }
    fs.writeSync(fd, `\nEXIT_CODE=${result.status}\nREVIEWCTL_END=${runId}\n`);
    if (candidate && result.status === 0) issueReceipt(before.gitDir, runId, log);
    console.log("EXIT_CODE=" + result.status + " LOG=" + log);
    return result.status;
  } finally {
    fs.closeSync(fd);
  }
}

function commandGuardCommit(flags) {
  const project = projectRoot(flags);
  const { state, data } = loadAll(project);
  const id = String(stringFlag(flags, "finding", { required: true })).toUpperCase();
  const tests = flags.test || [];
  const manual = boolFlag(flags.manual, "manual");
  if (state.current_phase !== "repair" || state.active_finding !== id) fail("guard-commit 仅用于 repair 的当前 active_finding");
  if (!tests.length && !manual) fail("缺少 --test 或 --manual");
  const errors = guardCommit(project, id, tests, data, state, manual);
  if (errors.length) {
    for (const error of errors) console.error(`ERROR: ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`guard-commit OK for ${id}`);
}

function commandAuthorize(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  const action = stringFlag(flags, "action", { required: true });
  const decision = stringFlag(flags, "decision", { required: true });
  if (!["authorized", "declined"].includes(decision)) {
    fail("decision 必须是 authorized 或 declined");
  }
  let scope = stringFlag(flags, "scope", { fallback: "" });
  if (flags.scope !== undefined && isFindingAction(action)) {
    scope = scope.trim().toUpperCase();
    if (!FINDING_ID.test(scope)) fail("--scope 必须是有效的 finding ID，全局授权请省略 --scope");
  }
  const at = now();
  state.authorizations.push({ action, decision, scope, at });
  state.blockers.push(`[${action}${scope ? `: ${scope}` : ""}] - user ${decision} on ${at}`);
  persist(project, config, state, data);
  console.log(`recorded authorization: ${action} ${decision}`);
}

function commandRender(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  writeViews(project, state, config, data);
  console.log("rendered run-state.md and findings-index.md");
}

function commandNormalize(flags) {
  const project = projectRoot(flags);
  const { config, state, data } = loadAll(project);
  if (!Array.isArray(state.rounds)) {
    fail("无法 normalize：state.json 的 rounds 必须是数组；为避免丢失轮次历史，未修改文件");
  }
  if (state.rounds.some((round) => !round || !Number.isInteger(round.round))) fail("无法 normalize：轮次记录损坏，未修改文件");
  state.rounds_consumed = completedRounds(state).length;
  state.current_round = state.rounds.reduce((latest, entry) => Math.max(latest, entry.round), 1);
  state.can_trigger_new_round = state.rounds_consumed < config.max_rounds;
  const errors = [...validateConfig(config), ...validateState(state, config)];
  if (!errors.length) validateRounds(state, errors);
  if (errors.length) fail("无法 normalize，保留原始记录：" + errors.join("; "));
  persist(project, config, state, data);
  console.log(`normalized state: rounds_consumed=${state.rounds_consumed}, current_round=${state.current_round}`);
}

function usage() {
  console.log(`reviewctl commands:
  init --max-rounds N --user-confirmed [--clean-rounds N] [--role-model ROLE=MODEL ...] [--project DIR]
  init --interactive [--clean-rounds N] [--role-model ROLE=MODEL ...] [--project DIR]
  model-for --role ROLE  (${MODEL_ROLES.join(", ")})
  status [--json]
  run-logged --log PATH --command CMD [--shell SHELL] [--quality] [--candidate] [--project DIR]
  new-inbox --round N --role SEC --temp-id SEC-001
  record-finding --id R1-F001-SEC --role SEC --original-id SEC-001 --severity P1 --decision accepted --reproduced true --reproduction-status reproduced --change-origin pre-existing --challenge-result supports [--reproduced-by agent|main-agent]
  record-deferred-review --id ID --action include|continue|reject --reason TEXT [--challenge-result RESULT] [--reproduced-by ROLE 仅 reject]
  record-implementation --id ID --status fixed --commit SHA --test PATH
  optimistic-start --id ID --worktree PATH --risk-assessment normal
  optimistic-check --id ID --project MAIN_DIR  (从候选 worktree 根目录执行)
  optimistic-record --id ID --candidate-commit SHA --test-status pass --quality-status pass --test-log PATH --quality-log PATH
    仅当 baseline 质量检查为 not_applicable 时，须用 --quality-status not_applicable 并省略 --quality-log
  optimistic-promote --id ID
  optimistic-discard --id ID
  record-verification --id ID --status pass [--adjacent-test PATH ...] [--verified-by agent|main-agent]
  record-adjacent-batch --status pass|fail|inconclusive --command CMD --exit-status N --tree-hash HASH --tested-commit SHA --log PATH --test-count N --failed-count N [--failed-finding ID ...] [--reason TEXT]
  record-round-regression --reuse  (confirm unchanged runtime inputs)
  record-round-regression --status pass|fail --evidence .review-evidence/round-N/full-suite.json
  record-round-regression --status inconclusive [--evidence FILE] --reason TEXT
  record-final-adjacent-batch --attempt N --status pass|fail|inconclusive --command CMD --exit-status N --tree-hash HASH --tested-commit SHA --log PATH --test-count N --failed-count N [--failed-finding ID ...] [--reason TEXT]
  adjacent-plan --scope round|all
  run-adjacent --scope round|all --out .review-evidence/NEW-DIR [--shell PATH]
  record-adjacent-batch --status pass|fail|inconclusive --runs PATH/runs.json --counts TOTAL/FAILED,... [--failed-finding ID ...] [--reason TEXT]
  record-adjacent-batch --status blocked --reason TEXT
  终审前同样支持以上两种登记方式，改用 record-final-adjacent-batch --attempt N
  清单含 interruption 时仅可登记实际失败，附 --failed-finding 和 --reason。无已知失败时重跑或登记 blocked。
  promote-adjacent-test --test PATH --finding ID --formal-test PATH --reason TEXT
  next-finding [--finding ID]
  mark-unresolved --id ID --reason TEXT
  record-audit --attempt N --status complete|failed --new-issues N --auditor NAME
  advance --to PHASE [--finding ID]
  validate [--json]
  normalize
  coverage
  finalize --status converged|converged_with_manual_merge|incomplete [--reason TEXT] [--ack-empty-coverage]
  authorize --action NAME --decision authorized|declined [--scope TEXT]
  guard-commit --finding ID (--test PATH ... | --manual)
  render

所有命令都支持 --project DIR。常规轮计数在 advance --to round_decision 时自动生成。
--clean-rounds 默认为 2，范围 1..max_rounds。至少完成两轮才能终审。
相邻批测 --command 使用 adjacent-plan 输出，--log 使用 .review-evidence/ 内独立原始日志。CLI 自动写 adjacent-batch.md。
阶段前置条件和证据字段见 references/validation-checklist.md。
record-finding 必填：--reproduction-status reproduced|not-reproduced|blocked|not_run；
  accepted/deferred/rejected 需要 --change-origin regression|pre-existing；
  accepted/deferred/rejected 需要目录内有 replay-review.md；
  P2/P3 needs-evidence 未复现时需要 --needs-evidence-clarity clear_claim_lacking_env|unclear_claim；已复现但来源不明时用 --change-origin undetermined；
  deferred 需要 --deferred-reason 和 --disposition-plan；
  复核更早轮次的 deferred 优先用 record-deferred-review，使用 record-finding 时附 --deferred-review-action 和 --deferred-review-reason；
  final-audit finding 需要 --source final-audit --audit-attempt K。
record-implementation 额外支持 --status prepared|blocked|cannot_fix --reason TEXT，以及 --manual。
record-verification 额外支持 --adjacent-reason TEXT、--unresolved-reason TEXT。`);
}

async function main() {
  const command = process.argv[2];
  const { flags, positionals } = parseArgs(process.argv.slice(3));
  if (!command || command === "help" || command === "--help") {
    usage();
    return;
  }
  const commands = {
    init: commandInit,
    "model-for": commandModelFor,
    status: commandStatus,
    "run-logged": (flags, args) => { process.exitCode = commandRunLogged(flags, args); },
    "new-inbox": commandNewInbox,
    "record-adjacent-batch": flags => commandRecordAdjacentBatch(flags),
    "record-round-regression": commandRecordRoundRegression,
    "record-final-adjacent-batch": flags => commandRecordAdjacentBatch(flags, true),
    "adjacent-plan": commandAdjacentPlan,
    "run-adjacent": (flags, args) => commandAdjacentPlan(flags, args, true),
    "promote-adjacent-test": commandPromoteAdjacentTest,
    "record-finding": commandRecordFinding,
    "record-deferred-review": commandRecordDeferredReview,
    "record-implementation": commandRecordImplementation,
    "optimistic-start": commandOptimisticStart,
    "optimistic-check": commandOptimisticCheck,
    "optimistic-record": commandOptimisticRecord,
    "optimistic-promote": commandOptimisticPromote,
    "optimistic-discard": commandOptimisticDiscard,
    "record-verification": commandRecordVerification,
    "next-finding": commandNextFinding,
    "mark-unresolved": commandMarkUnresolved,
    "record-audit": commandRecordAudit,
    advance: commandAdvance,
    validate: commandValidate,
    normalize: commandNormalize,
    coverage: commandCoverage,
    finalize: commandFinalize,
    authorize: commandAuthorize,
    "guard-commit": commandGuardCommit,
    render: commandRender,
  };
  const handler = commands[command];
  if (!handler) fail(`未知命令：${command}`);
  await handler(flags, positionals);
}

main().catch((error) => {
  const adjacent = ["adjacent-plan", "run-adjacent", "record-adjacent-batch", "record-final-adjacent-batch"].includes(process.argv[2]);
  if (error.userFacing || (adjacent && error.constructor === Error && !error.code)) console.error(`ERROR: ${error.message}`);
  else console.error(`ERROR: ${error.stack || error.message}`);
  process.exitCode = 1;
});
