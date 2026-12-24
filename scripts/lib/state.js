const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { validAuthorization } = require("./authorization");

const SCHEMA_VERSION = 1;

const PHASES = [
  "baseline",
  "review",
  "adjudication",
  "repair",
  "verification",
  "round_decision",
  "final_audit",
  "report",
];

const TRANSITIONS = {
  baseline: ["review"],
  review: ["adjudication"],
  adjudication: ["repair", "round_decision"],
  repair: ["verification", "round_decision", "adjudication"],
  verification: ["verification", "repair", "round_decision", "adjudication"],
  round_decision: ["review", "final_audit", "adjudication", "report"],
  final_audit: ["adjudication", "report"],
  report: [],
};

const STATUSES = [
  "in_progress",
  "waiting_on_evidence",
  "incomplete",
  "converged",
  "converged_with_manual_merge",
];

const DECISIONS = ["accepted", "deferred", "rejected", "needs-evidence"];
const DEFERRED_REVIEW_ACTIONS = ["include", "continue", "reject"];
const VERIFICATIONS = [
  "pending",
  "batch_pending",
  "pass",
  "fail",
  "inconclusive",
  "blocked_by_user_changes",
];
const ADJACENT_STATUSES = ["not_required", "pending", "pass", "fail", "inconclusive", "blocked"];
const SEVERITIES = ["P0", "P1", "P2", "P3"];
const CHANGE_ORIGINS = ["regression", "pre-existing", "undetermined"];
const NEEDS_CLARITY = ["clear_claim_lacking_env", "unclear_claim"];
const SOURCES = ["review", "final-audit"];
const IMPLEMENTATION_STATUSES = ["none", "fixed", "already_fixed", "prepared", "blocked", "cannot_fix"];
const ROLES = {
  SEC: "security",
  FUNC: "functionality",
  REL: "reliability",
  API: "api",
  PERF: "performance",
  UX: "accessibility",
  OPS: "operations",
  PROD: "product",
};
const MODEL_ROLES = ["main", "review", ...Object.keys(ROLES), "replay", "challenge", "reinforce", "repair", "verification", "final-audit"];

function modelRole(value) {
  const name = String(value).trim().toLowerCase();
  return MODEL_ROLES.find((role) => role.toLowerCase() === name || ROLES[role] === name);
}

function validateRoleModels(models) {
  if (!models || typeof models !== "object" || Array.isArray(models)) return ["role_models 必须是角色到模型的映射"];
  return Object.entries(models).flatMap(([role, model]) => {
    if (!MODEL_ROLES.includes(role)) return [`未知模型角色：${role}`];
    if (typeof model !== "string" || !model.trim() || model !== model.trim() || /[\x00-\x1f\x7f]/.test(model)) return [`${role} 的模型名称必须为非空单行文本`];
    return [];
  });
}

const FINDING_ID = /^R(\d+)-F(\d{3})-(SEC|FUNC|REL|API|PERF|UX|OPS|PROD)$/;
const TEMP_ID = /^(SEC|FUNC|REL|API|PERF|UX|OPS|PROD)-\d{3}$/;
const AUDIT_TEMP_ID = /^FA-\d{3}$/;

const EVIDENCE = ".review-evidence";

function now() {
  return new Date().toISOString();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeTextAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

function readJson(file, label = file) {
  if (!fs.existsSync(file)) {
    throw new Error(`missing ${label}: ${file}`);
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`invalid JSON in ${label}: ${error.message}`);
  }
}

function readText(file) {
  return fs.readFileSync(file, "utf8");
}

function gitHead(project) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: project,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unavailable";
  }
}

function roleSlug(role) {
  return ROLES[role] || null;
}

function isRole(role) {
  return Object.prototype.hasOwnProperty.call(ROLES, role);
}

function isPlaceholder(value) {
  return typeof value === "string" && /^\[.*\]$/.test(value);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function defaultConfig(project, maxRounds, mode, roleModels = {}, cleanRounds = 2) {
  const at = now();
  return {
    schema_version: SCHEMA_VERSION,
    max_rounds: maxRounds,
    clean_rounds: cleanRounds,
    role_models: roleModels,
    confirmed_by_user: true,
    confirmed_at: at,
    confirmation_mode: mode,
    baseline_head: gitHead(project),
    created_at: at,
  };
}

function defaultState(config) {
  const at = now();
  return {
    schema_version: SCHEMA_VERSION,
    overall_status: "in_progress",
    current_phase: "baseline",
    current_round: 1,
    max_rounds_at_init: config.max_rounds,
    clean_rounds_at_init: config.clean_rounds,
    rounds_consumed: 0,
    can_trigger_new_round: true,
    final_audit_attempt: 0,
    active_finding: null,
    baseline_head: config.baseline_head,
    current_head: config.baseline_head,
    repair_baseline_index: null,
    optimistic_repairs: [],
    last_full_run: null,
    last_completed_event: "initialized",
    next_action: "建立 baseline 并进入 review",
    final_report_sha256: null,
    blockers: [],
    authorizations: [],
    rounds: [],
    adjacent_promotions: [],
    adjacent_registry: [],
    final_audit: { attempts: [], reentry_pending: false, preflight_batches: [] },
    created_at: at,
    updated_at: at,
    last_transition: { from: null, to: "baseline", at },
  };
}

function defaultFindings() {
  return { schema_version: SCHEMA_VERSION, findings: [] };
}

function loadConfig(project) {
  return readJson(path.join(project, EVIDENCE, "review-config.json"), "review-config.json");
}

function loadState(project) {
  return readJson(path.join(project, EVIDENCE, "state.json"), "state.json");
}

function loadFindings(project) {
  return readJson(path.join(project, EVIDENCE, "findings.json"), "findings.json");
}

function saveConfig(project, config) {
  writeJsonAtomic(path.join(project, EVIDENCE, "review-config.json"), config);
}

function saveState(project, state) {
  state.updated_at = now();
  writeJsonAtomic(path.join(project, EVIDENCE, "state.json"), state);
}

function saveFindings(project, data) {
  writeJsonAtomic(path.join(project, EVIDENCE, "findings.json"), data);
}

function canTriggerNewRound(state, config) {
  return state.rounds_consumed < config.max_rounds;
}

function roundEntry(state, round) {
  return state.rounds.find((item) => item.round === round) || null;
}

function ensureRound(state, round) {
  let entry = roundEntry(state, round);
  if (!entry) {
    entry = {
      round,
      status: "in_progress",
      roles: [],
      raw_candidates: null,
      duplicates: null,
      screened_out: null,
      replay_eligible: null,
      new_in_scope_p0p1p2: null,
      adjacent_batch: null,
      regression_gate_attempts: [],
      started_at: now(),
      completed_at: null,
    };
    state.rounds.push(entry);
  }
  return entry;
}

function completedRounds(state) {
  return state.rounds
    .filter((item) => item.status === "completed")
    .sort((a, b) => a.round - b.round);
}

function reopenCurrentRound(state) {
  const round = roundEntry(state, state.current_round);
  assert(round?.status === "completed", "只能重开已完成的当前轮次");
  round.status = "in_progress";
  round.completed_at = null;
  state.rounds_consumed = completedRounds(state).length;
}

function lastAudit(state) {
  const attempts = state.final_audit && state.final_audit.attempts;
  return attempts && attempts.find((attempt) => attempt.attempt === state.final_audit_attempt) || null;
}

function auditReentryTarget(state, config, auditFindings = []) {
  if (state.final_audit_attempt >= 3) return "report";
  // The follow-up review may itself have used the last regular round.
  const auditedRound = lastAudit(state)?.round ?? state.final_audit.reentry_after_round;
  if (state.rounds_consumed > auditedRound) return "final_audit";
  if (auditFindings.some((finding) => finding.decision === "accepted")) {
    if (canTriggerNewRound(state, config)) return "review";
    // An audit-triggered repair still needs an independent re-audit after the
    // regular budget is exhausted. It does not consume a new broad-scan round.
    const round = Array.isArray(state.rounds) ? roundEntry(state, state.current_round) : null;
    const latestFullGate = round?.regression_gate ?? round?.regression_gate_attempts?.at(-1);
    const gateBlocked = [latestFullGate, round?.adjacent_batch]
      .some(gate => ["fail", "inconclusive", "blocked"].includes(gate?.status));
    if (state.rounds_consumed >= config.max_rounds && !gateBlocked) return "final_audit";
  }
  return "report";
}

function validateConfig(config) {
  const errors = validateRoleModels(config.role_models);
  if (config.schema_version !== SCHEMA_VERSION) errors.push("review-config.json schema_version 必须为 1");
  if (!Number.isInteger(config.max_rounds) || config.max_rounds < 2) {
    errors.push("max_rounds 必须是 >= 2 的整数");
  }
  if (!Number.isInteger(config.clean_rounds) || config.clean_rounds < 1 || config.clean_rounds > config.max_rounds) {
    errors.push("clean_rounds 必须是 1 到 max_rounds 之间的整数");
  }
  if (config.confirmed_by_user !== true) errors.push("max_rounds 未记录用户确认");
  if (!["interactive", "agent_declared"].includes(config.confirmation_mode)) {
    errors.push("confirmation_mode 非法");
  }
  if (!config.confirmed_at || !/^\d{4}-\d{2}-\d{2}T/.test(config.confirmed_at)) {
    errors.push("confirmed_at 必须是 ISO 8601");
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(config.baseline_head)) errors.push("baseline_head 必须是有效的 Git HEAD；请从已有提交的项目根目录启动");
  return errors;
}

function validateState(state, config) {
  const errors = [];
  if (state.schema_version !== SCHEMA_VERSION) errors.push("state.json schema_version 必须为 1");
  if (!STATUSES.includes(state.overall_status)) errors.push(`overall_status 非法：${state.overall_status}`);
  if (state.final_report_sha256 !== undefined && state.final_report_sha256 !== null &&
      (typeof state.final_report_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(state.final_report_sha256))) {
    errors.push("final_report_sha256 必须是 64 位 SHA-256 或 null");
  }
  if (!PHASES.includes(state.current_phase)) errors.push(`current_phase 非法：${state.current_phase}`);
  if (!Number.isInteger(state.current_round) || state.current_round < 1) {
    errors.push("current_round 必须是 >= 1 的整数");
  }
  if (config && Number.isInteger(config.max_rounds) && state.current_round > config.max_rounds) {
    errors.push("current_round 不能大于 max_rounds");
  }
  if (config && state.clean_rounds_at_init !== config.clean_rounds) {
    errors.push("review-config.json 的 clean_rounds 与初始化记录不一致");
  }
  if (config && state.max_rounds_at_init !== config.max_rounds) {
    errors.push("review-config.json 的 max_rounds 与初始化记录不一致");
  }
  if (!Number.isInteger(state.rounds_consumed) || state.rounds_consumed < 0) {
    errors.push("rounds_consumed 必须是 >= 0 的整数");
  }
  if (config && state.rounds_consumed > config.max_rounds) {
    errors.push("rounds_consumed 不能大于 max_rounds");
  }
  if (typeof state.can_trigger_new_round !== "boolean") {
    errors.push("can_trigger_new_round 必须是布尔值");
  } else if (config && state.can_trigger_new_round !== canTriggerNewRound(state, config)) {
    errors.push("can_trigger_new_round 与 rounds_consumed/max_rounds 不一致");
  }
  if (!Number.isInteger(state.final_audit_attempt) || state.final_audit_attempt < 0 || state.final_audit_attempt > 3) {
    errors.push("final_audit_attempt 必须是 0..3 的整数");
  }
  if (!state.final_audit || !Array.isArray(state.final_audit.preflight_batches)) {
    errors.push("final_audit.preflight_batches 必须是数组");
  } else {
    const attempts = new Set();
    for (const batch of state.final_audit.preflight_batches) {
      if (!batch || !Number.isInteger(batch.attempt) || batch.attempt < 1 || batch.attempt > 3 || attempts.has(batch.attempt)) {
        errors.push("final_audit.preflight_batches 的 attempt 必须唯一且为 1..3");
      } else attempts.add(batch.attempt);
    }
    const stopped = state.final_audit.blocked_attempt;
    if (stopped != null && (state.current_phase !== "report" || stopped !== state.final_audit_attempt + 1 ||
        !state.final_audit.preflight_batches.some(batch => batch?.attempt === stopped && batch.status === "blocked"))) {
      errors.push("final_audit.blocked_attempt 必须对应收尾时下一次终审的 blocked 聚合批测");
    }
  }
  if (state.active_finding !== null && !FINDING_ID.test(String(state.active_finding))) {
    errors.push(`active_finding 非法：${state.active_finding}`);
  }
  if (["repair", "verification"].includes(state.current_phase) && !state.active_finding) {
    errors.push(`${state.current_phase} 阶段必须设置 active_finding`);
  }
  if (state.current_phase === "round_decision" && state.rounds_consumed !== state.current_round) {
    errors.push("round_decision 阶段必须满足 rounds_consumed = current_round");
  }
  if (state.current_phase === "final_audit" && state.final_audit_attempt < 1) {
    errors.push("final_audit 阶段必须设置 final_audit_attempt >= 1");
  }
  if (["converged", "converged_with_manual_merge"].includes(state.overall_status) && state.current_phase !== "report") {
    errors.push("最终状态必须处于 report 阶段");
  }
  if (!Array.isArray(state.blockers)) errors.push("blockers 必须是数组");
  if (!Array.isArray(state.authorizations)) errors.push("authorizations 必须是数组");
  else if (!state.authorizations.every(validAuthorization)) errors.push("authorizations 包含非法记录");
  if (!Array.isArray(state.adjacent_promotions)) errors.push("adjacent_promotions 必须是数组");
  if (!Array.isArray(state.adjacent_registry) || state.adjacent_registry.some((entry) =>
    !entry || typeof entry.test_path !== "string" || !FINDING_ID.test(entry.finding_id) ||
    !Number.isInteger(entry.round) || entry.round < 1 || entry.round > state.current_round)) {
    errors.push("adjacent_registry 必须包含合法的测试路径、finding 和登记轮次");
  } else if (new Set(state.adjacent_registry.map((entry) => entry.test_path)).size !== state.adjacent_registry.length) {
    errors.push("adjacent_registry 不得重复登记路径");
  }
  if (!Array.isArray(state.rounds)) errors.push("rounds 必须是数组");
  else if (state.rounds.some((round) => !round || !Number.isInteger(round.round) || !Array.isArray(round.roles))) {
    errors.push("rounds 条目必须包含轮次和 roles 数组");
  }
  if (!Array.isArray(state.optimistic_repairs)) {
    errors.push("optimistic_repairs 必须是数组");
  } else {
    const optimisticIds = new Set();
    const activeStatuses = new Set(["started", "candidate_green", "promote_pending_commit"]);
    for (const entry of state.optimistic_repairs) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        errors.push("optimistic_repairs 包含非法记录");
        continue;
      }
      if (!FINDING_ID.test(String(entry.finding_id || ""))) errors.push("optimistic repair finding_id 非法");
      if (optimisticIds.has(entry.finding_id)) errors.push(`optimistic repair 重复：${entry.finding_id}`);
      optimisticIds.add(entry.finding_id);
      if (!Number.isSafeInteger(entry.attempt) || entry.attempt < 1) errors.push(`${entry.finding_id}: 候选 attempt 必须是正整数`);
      if (entry.status === "started" && (entry.test_log != null || entry.quality_log != null)) {
        errors.push(`${entry.finding_id}: started 候选不能引用预检日志`);
      }
      if (!["started", "candidate_green", "promote_pending_commit", "promoted", "discarded", "stale", "conflict"].includes(entry.status)) {
        errors.push(`${entry.finding_id}: optimistic repair status 非法`);
      }
      for (const key of ["base_commit", "base_tree"]) {
        if (!/^[0-9a-f]{40,64}$/i.test(String(entry[key] || ""))) errors.push(`${entry.finding_id}: ${key} 必须是完整 SHA`);
      }
      if (entry.candidate_commit !== null && entry.candidate_commit !== undefined &&
          !/^[0-9a-f]{40,64}$/i.test(String(entry.candidate_commit))) {
        errors.push(`${entry.finding_id}: candidate_commit 必须是完整 SHA 或 null`);
      }
      if (entry.worktree && typeof entry.worktree !== "string") errors.push(`${entry.finding_id}: worktree 必须是字符串`);
      if (!Array.isArray(entry.touched_files)) errors.push(`${entry.finding_id}: touched_files 必须是数组`);
      if (activeStatuses.has(entry.status) && (!entry.worktree || !entry.branch)) {
        errors.push(`${entry.finding_id}: 活动 optimistic repair 必须记录 worktree 和 branch`);
      }
    }
  }
  const indexBaseline = state.repair_baseline_index;
  if (indexBaseline !== undefined && indexBaseline !== null) {
    if (!indexBaseline || typeof indexBaseline !== "object" ||
        typeof indexBaseline.head !== "string" || !/^[a-f0-9]{40,64}$/.test(indexBaseline.head) ||
        !indexBaseline.files || typeof indexBaseline.files !== "object" || Array.isArray(indexBaseline.files)) {
      errors.push("repair_baseline_index 必须包含 HEAD 和逐文件暂存 diff");
    } else if (Object.values(indexBaseline.files).some((change) => !change || typeof change.raw !== "string" || typeof change.patch !== "string")) {
      errors.push("repair_baseline_index 必须保留每个已暂存文件的原始差异");
    }
  } else if (state.current_phase === "repair") errors.push("repair 缺少暂存内容基线");
  if (!state.final_audit || !Array.isArray(state.final_audit.attempts)) {
    errors.push("final_audit.attempts 必须是数组");
  } else {
    if (typeof state.final_audit.reentry_pending !== "boolean") {
      errors.push("final_audit.reentry_pending 必须是布尔值");
    }
    if (
      state.final_audit.reentry_after_round !== undefined &&
      state.final_audit.reentry_after_round !== null &&
      !Number.isInteger(state.final_audit.reentry_after_round)
    ) {
      errors.push("final_audit.reentry_after_round 必须是整数或 null");
    }
    if (state.final_audit.attempts.some((entry) => !entry || !Number.isInteger(entry.attempt) || !Number.isInteger(entry.round))) {
      errors.push("final_audit.attempts 包含非法的轮次或 attempt");
      return errors;
    }
    const maxAttempt = state.final_audit.attempts.reduce(
      (max, attempt) => Math.max(max, Number(attempt.attempt) || 0),
      0
    );
    if (state.final_audit_attempt < maxAttempt) {
      errors.push("final_audit_attempt 小于已记录的审计 attempt");
    }
  }
  if (!state.last_transition || !PHASES.includes(state.last_transition.to)) {
    errors.push("last_transition 非法");
  }
  return errors;
}

function originalScope(original, finding) {
  if (TEMP_ID.test(String(original))) {
    const match = String(finding.id).match(FINDING_ID);
    return `round-${match ? match[1] : "unknown"}`;
  }
  if (AUDIT_TEMP_ID.test(String(original))) {
    return `attempt-${finding.audit_attempt || "unknown"}`;
  }
  return "unknown";
}

function needsEvidenceError(finding) {
  const { severity, needs_evidence_clarity: clarity, reproduction_status: status } = finding;
  if (clarity === "origin_unknown") {
    if (finding.change_origin !== "undetermined" || finding.reproduced !== true || status !== "reproduced") {
      return "origin_unknown 仅用于已经复现但来源未明的问题";
    }
  } else if (finding.reproduced !== false || !["blocked", "not_run"].includes(status)) {
    return "needs-evidence 需要 blocked 或 not_run，已复现但来源未明时用 undetermined";
  } else if (["P2", "P3"].includes(severity) && !NEEDS_CLARITY.includes(clarity)) {
    return "P2/P3 needs-evidence 必须提供 --needs-evidence-clarity";
  } else if (["P0", "P1"].includes(severity) && clarity === "unclear_claim") {
    return "P0/P1 needs-evidence 不能使用 unclear_claim";
  }
}

function validateFindings(data) {
  const errors = [];
  if (data.schema_version !== SCHEMA_VERSION) errors.push("findings.json schema_version 必须为 1");
  if (!Array.isArray(data.findings)) {
    errors.push("findings 必须是数组");
    return errors;
  }
  const ids = new Set();
  const originalOwners = new Map();
  for (const finding of data.findings) {
    const label = finding.id || "(missing id)";
    if (!FINDING_ID.test(String(finding.id))) errors.push(`${label}: finding ID 非法`);
    if (ids.has(finding.id)) errors.push(`${label}: finding ID 重复`);
    ids.add(finding.id);
    if (!isRole(finding.role)) errors.push(`${label}: role 非法`);
    if (!SEVERITIES.includes(finding.severity)) errors.push(`${label}: severity 非法`);
    if (!DECISIONS.includes(finding.decision)) errors.push(`${label}: decision 非法`);
    if (!VERIFICATIONS.includes(finding.verification)) errors.push(`${label}: verification 非法`);
    if (!CHANGE_ORIGINS.includes(finding.change_origin)) errors.push(`${label}: change_origin 非法`);
    if (finding.source !== undefined && !SOURCES.includes(finding.source)) {
      errors.push(`${label}: source 必须是 review 或 final-audit`);
    }
    if (finding.audit_attempt !== undefined && finding.audit_attempt !== null) {
      if (!Number.isInteger(finding.audit_attempt) || finding.audit_attempt < 1) {
        errors.push(`${label}: audit_attempt 必须是正整数`);
      }
    }
    if (finding.implementation_status !== undefined && !IMPLEMENTATION_STATUSES.includes(finding.implementation_status)) {
      errors.push(`${label}: implementation_status 非法`);
    }
    if (finding.manual !== undefined && typeof finding.manual !== "boolean") {
      errors.push(`${label}: manual 必须是布尔值`);
    }
    if (finding.adjacent_status !== undefined && !ADJACENT_STATUSES.includes(finding.adjacent_status)) {
      errors.push(`${label}: adjacent_status 非法`);
    }
    for (const key of ["reproduced_by", "verified_by"]) {
      if (finding[key] !== undefined && !["agent", "main-agent"].includes(finding[key])) {
        errors.push(`${label}: ${key} 必须是 agent 或 main-agent`);
      }
    }
    if (finding.decision !== "needs-evidence" && finding.change_origin === "undetermined") {
      errors.push(`${label}: 非 needs-evidence 的 finding 不能使用 change_origin=undetermined`);
    }
    if (!Array.isArray(finding.original_ids) || finding.original_ids.length === 0) {
      errors.push(`${label}: original_ids 不能为空`);
    }
    for (const original of finding.original_ids || []) {
      const normalized = String(original).toUpperCase();
      if (!TEMP_ID.test(normalized) && !AUDIT_TEMP_ID.test(normalized)) {
        errors.push(`${label}: original_id 非法：${original}`);
        continue;
      }
      if (TEMP_ID.test(normalized) && normalized.split("-")[0] !== finding.role) {
        errors.push(`${label}: original_id ${normalized} 的前缀必须与 role ${finding.role} 一致`);
      }
      if (AUDIT_TEMP_ID.test(normalized) && finding.source !== "final-audit") {
        errors.push(`${label}: FA- 形式的 original_id 只能用于 final-audit finding`);
      }
      const ownerKey = `${originalScope(normalized, finding)}|${normalized}`;
      if (originalOwners.has(ownerKey) && originalOwners.get(ownerKey) !== finding.id) {
        errors.push(`${label}: original_id ${normalized} 已属于 ${originalOwners.get(ownerKey)}`);
      }
      originalOwners.set(ownerKey, finding.id);
    }
    if (finding.source === "final-audit") {
      if (!Number.isInteger(finding.audit_attempt) || finding.audit_attempt < 1) {
        errors.push(`${label}: final-audit finding 必须记录 audit_attempt`);
      }
    } else if (finding.source === "review" && finding.audit_attempt) {
      errors.push(`${label}: review finding 不能记录 audit_attempt`);
    }
    if (finding.decision === "accepted") {
      if (finding.reproduced !== true) errors.push(`${label}: accepted 必须有 reproduced=true`);
      if (finding.reproduction_status !== "reproduced") errors.push(`${label}: accepted 的 reproduction_status 必须是 reproduced`);
    }
    if (finding.decision === "rejected") {
      if (finding.reproduced !== false) errors.push(`${label}: rejected 必须有 reproduced=false`);
      if (finding.reproduction_status !== "not-reproduced") errors.push(`${label}: rejected 必须有 not-reproduced 反证`);
    }
    if (finding.decision === "deferred") {
      if (finding.reproduced !== true) errors.push(`${label}: deferred 必须有 reproduced=true`);
      if (finding.reproduction_status !== "reproduced") {
        errors.push(`${label}: deferred 的 reproduction_status 必须是 reproduced`);
      }
      if (!finding.deferred_reason) errors.push(`${label}: deferred 必须记录 deferred_reason`);
      if (!finding.disposition_plan) errors.push(`${label}: deferred 必须记录 disposition_plan`);
    }
    if (finding.deferred_review_action !== undefined && finding.deferred_review_action !== null) {
      if (!DEFERRED_REVIEW_ACTIONS.includes(finding.deferred_review_action)) {
        errors.push(`${label}: deferred_review_action 非法`);
      }
      if (!finding.deferred_review_reason) {
        errors.push(`${label}: deferred 复核必须记录 deferred_review_reason`);
      }
      if (!Number.isInteger(finding.deferred_review_round) || finding.deferred_review_round < 1) {
        errors.push(`${label}: deferred 复核必须记录 deferred_review_round`);
      }
    }
    if (finding.decision === "needs-evidence") {
      const error = needsEvidenceError(finding);
      if (error) errors.push(`${label}: ${error}`);
    }
    if (finding.challenge_required === true && !["supports", "disputes", "inconclusive", "skipped"].includes(finding.challenge_result)) {
      errors.push(`${label}: 必须挑战项缺少 challenge_result`);
    }
    if (finding.verification === "pass" && finding.decision !== "accepted") {
      errors.push(`${label}: 只有 accepted 可以 verification=pass`);
    }
    if (finding.verification === "batch_pending") {
      if (finding.decision !== "accepted") errors.push(`${label}: batch_pending 必须是 accepted`);
      if (finding.severity !== "P2" && finding.severity !== "P3") errors.push(`${label}: batch_pending 只适用于 P2/P3`);
      if (finding.manual === true || finding.reproduced_by === "main-agent" || finding.verified_by !== "agent") {
        errors.push(`${label}: 手工、主代理复现或主代理验证的 finding 不能 batch_pending`);
      }
      if (finding.implementation_status !== "fixed" || !finding.commit || ["none", "unavailable"].includes(finding.commit)) {
        errors.push(`${label}: batch_pending 必须有 fixed 修复提交`);
      }
      if (!Array.isArray(finding.test_files) || finding.test_files.length === 0) errors.push(`${label}: batch_pending 缺少正式 TDD 测试文件`);
      if (!Array.isArray(finding.adjacent_tests) || finding.adjacent_tests.length < 2 || !Number.isInteger(finding.adjacent_round)) {
        errors.push(`${label}: batch_pending 必须有至少 2 个相邻测试和 adjacent_round`);
      }
      if (!ADJACENT_STATUSES.includes(finding.adjacent_status)) {
        errors.push(`${label}: batch_pending adjacent_status 非法`);
      }
    }
    if (finding.verification === "pass" && !["fixed", "already_fixed"].includes(finding.implementation_status)) {
      errors.push(`${label}: verification=pass 前必须记录 implementation_status`);
    }
    if (finding.verification === "pass") {
      if (finding.manual !== true && (!Array.isArray(finding.test_files) || finding.test_files.length === 0)) {
        errors.push(`${label}: verification=pass 前必须有正式测试文件（manual finding 除外）`);
      }
      if (finding.implementation_status === "fixed" && (!finding.commit || ["none", "unavailable"].includes(finding.commit))) {
        errors.push(`${label}: fixed 且 verification=pass 必须有 commit`);
      }
      if ((finding.adjacent_tests || []).length > 0 && !ADJACENT_STATUSES.includes(finding.adjacent_status || "pending")) {
        errors.push(`${label}: 有相邻测试时 adjacent_status 非法`);
      }
      if (finding.batch_resolution && (finding.batch_resolution.round !== finding.adjacent_round ||
          !Array.isArray(finding.adjacent_tests) || finding.adjacent_tests.length < 2)) {
        errors.push(`${label}: batch_resolution 必须对应原 batch_pending 轮次与相邻测试`);
      }
    } else if (finding.batch_resolution !== undefined) {
      errors.push(`${label}: batch_resolution 只允许已提升为 pass 的 finding`);
    }
    if (finding.verification === "blocked_by_user_changes") {
      if (finding.decision !== "accepted") errors.push(`${label}: blocked_by_user_changes 必须是 accepted`);
      if (finding.merge_conflict !== true) errors.push(`${label}: blocked_by_user_changes 必须 merge_conflict=true`);
      if (!["fixed", "already_fixed", "prepared"].includes(finding.implementation_status)) {
        errors.push(`${label}: blocked_by_user_changes 缺少 prepared/fixed/already_fixed 实现状态`);
      }
    }
    if (finding.verification === "fail" && !Number.isInteger(finding.verification_attempts)) {
      errors.push(`${label}: verification_attempts 必须是整数`);
    }
    if (finding.unresolved === true && !finding.unresolved_reason) {
      errors.push(`${label}: unresolved 必须记录 unresolved_reason`);
    }
  }
  return errors;
}

function isTerminal(finding) {
  if (finding.verification === "pass" || finding.verification === "batch_pending" || finding.verification === "blocked_by_user_changes") return true;
  return finding.unresolved === true;
}

function coverage(data) {
  const findings = data.findings || [];
  const denominator = findings.length;
  const exemptions = findings.filter(
    (finding) =>
      finding.decision === "needs-evidence" &&
      (finding.severity === "P3" ||
        (finding.severity === "P2" && finding.needs_evidence_clarity === "clear_claim_lacking_env"))
  ).length;
  const numerator = findings.filter(
    (finding) =>
      (finding.decision === "accepted" && finding.reproduced === true) ||
      (finding.decision === "rejected" && finding.reproduction_status === "not-reproduced") ||
      (finding.decision === "deferred" && finding.reproduced === true)
  ).length;
  const adjustedDenominator = denominator - exemptions;
  const raw = denominator === 0 ? null : numerator / denominator;
  const adjusted = adjustedDenominator === 0 ? null : numerator / adjustedDenominator;
  return {
    numerator,
    denominator,
    exemptions,
    adjusted_denominator: adjustedDenominator,
    raw,
    adjusted,
    raw_percent: raw === null ? null : Math.round(raw * 1000) / 10,
    adjusted_percent: adjusted === null ? null : Math.round(adjusted * 1000) / 10,
  };
}

function convergenceReasons(state, config, data, target, options = {}) {
  const reasons = [];
  const findings = data.findings || [];
  const accepted = findings.filter((finding) => finding.decision === "accepted");
  const blocked = accepted.filter((finding) => finding.verification === "blocked_by_user_changes");

  if (target === "converged") {
    for (const finding of accepted) {
      if (finding.verification !== "pass") reasons.push(`${finding.id} 未 verified（${finding.verification}）`);
    }
    if (blocked.length > 0) reasons.push("存在 blocked_by_user_changes，不能标 CONVERGED");
  } else {
    for (const finding of accepted) {
      if (!["pass", "blocked_by_user_changes"].includes(finding.verification)) {
        reasons.push(`${finding.id} 未 verified 或 blocked_by_user_changes（${finding.verification}）`);
      }
    }
    if (blocked.length === 0) reasons.push("CONVERGED_WITH_MANUAL_MERGE 需要至少一个 blocked_by_user_changes");
    for (const finding of blocked) {
      if (finding.merge_conflict !== true) reasons.push(`${finding.id} 缺少 merge_conflict=true`);
    }
  }

  for (const finding of findings) {
    if (["P0", "P1"].includes(finding.severity) && finding.decision === "deferred") {
      reasons.push(`${finding.id} 是范围内 ${finding.severity} deferred，仍未解决`);
    }
    if (["P0", "P1"].includes(finding.severity) && finding.decision === "needs-evidence") {
      reasons.push(`${finding.id} 是范围内 ${finding.severity} needs-evidence`);
    }
    if (
      finding.decision === "needs-evidence" &&
      finding.severity === "P2" &&
      finding.needs_evidence_clarity !== "clear_claim_lacking_env"
    ) {
      reasons.push(`${finding.id} 的 P2 needs-evidence 仍为 ${finding.needs_evidence_clarity}`);
    }
  }

  for (const finding of accepted) {
    if (finding.verification !== "pass") continue;
    if (finding.manual !== true && (!Array.isArray(finding.test_files) || finding.test_files.length === 0)) {
      reasons.push(`${finding.id} 已 verified 但没有正式测试文件`);
    }
    if (finding.implementation_status === "fixed" && (!finding.commit || ["none", "unavailable"].includes(finding.commit))) {
      reasons.push(`${finding.id} 已 verified 但修复没有进入 git 历史`);
    }
    if ((finding.adjacent_tests || []).length > 0 && !["pass", "not_required"].includes(finding.adjacent_status || "pending")) {
      reasons.push(`${finding.id} 的相邻测试批量验证尚未通过（${finding.adjacent_status || "pending"}）`);
    }
  }

  // Re-adjudication can clear a finding's tests without retiring its round gate.
  const batches = new Map((state.adjacent_registry || []).map(entry => [entry.round, { status: "pending" }]));
  for (const { round, adjacent_batch } of state.rounds || []) {
    if (adjacent_batch) batches.set(round, adjacent_batch);
  }
  for (const [round, { status, reason }] of batches) {
    if (status !== "pass") reasons.push(`round ${round} 相邻测试批量验证尚未通过（${status}）${reason ? "：" + reason : ""}`);
  }
  const stopped = state.final_audit?.blocked_attempt;
  if (stopped != null) {
    const batch = state.final_audit.preflight_batches.find(item => item.attempt === stopped);
    reasons.push(`终审 attempt ${stopped} 前全历史相邻测试批测未执行（blocked）：${batch?.reason || "缺少阻塞原因"}`);
  }

  const cov = coverage(data);
  if (cov.adjusted === null) {
    if (!options.ackEmptyCoverage) {
      reasons.push("调整后覆盖率不可计算（分母为 0）；确认没有遗漏候选后用 --ack-empty-coverage");
    }
  } else if (cov.adjusted < 0.8) {
    reasons.push(`调整后覆盖率 ${cov.adjusted_percent}% < 80%`);
  }

  const audit = lastAudit(state);
  if (!audit || audit.status !== "complete") {
    reasons.push("最终审计未完成");
  } else {
    if (audit.full_evidence?.overall_status === "fail") reasons.push("最终审计 Overall Status 未通过");
    if (audit.full_evidence?.status === "fail") reasons.push("最终审计 full 未通过");
    const auditFindings = findings.filter(
      (finding) => finding.source === "final-audit" && finding.audit_attempt === audit.attempt
    );
    if (audit.new_issues > auditFindings.length) {
      reasons.push(
        `最终审计报告了 ${audit.new_issues} 个新问题，但只记录了 ${auditFindings.length} 个 finding 的裁决`
      );
    }
    if (auditFindings.some((finding) => finding.decision === "accepted")) {
      const next = auditReentryTarget(state, config, auditFindings);
      if (next === "report") {
        reasons.push("最终审计仍有 accepted finding，但没有可用的新常规轮/审计预算，不能声称收敛");
      } else if (next === "final_audit") {
        reasons.push("最终审计新 accepted finding 已完成补评，仍须重新终审");
      } else {
        reasons.push("最终审计新 accepted finding 尚未经过新的常规评审轮和重新审计");
      }
    }
  }

  if (state.current_phase !== "report") reasons.push("当前不在 report 阶段");
  if (config && state.rounds_consumed < 2) reasons.push("常规评审轮不足 2 轮");

  return reasons;
}

module.exports = {
  SCHEMA_VERSION,
  MODEL_ROLES,
  modelRole,
  validateRoleModels,
  PHASES,
  TRANSITIONS,
  STATUSES,
  DECISIONS,
  DEFERRED_REVIEW_ACTIONS,
  VERIFICATIONS,
  ADJACENT_STATUSES,
  SEVERITIES,
  CHANGE_ORIGINS,
  needsEvidenceError,
  SOURCES,
  IMPLEMENTATION_STATUSES,
  ROLES,
  FINDING_ID,
  TEMP_ID,
  AUDIT_TEMP_ID,
  EVIDENCE,
  now,
  ensureDir,
  writeTextAtomic,
  writeJsonAtomic,
  readJson,
  readText,
  gitHead,
  roleSlug,
  isRole,
  isPlaceholder,
  assert,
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
};
