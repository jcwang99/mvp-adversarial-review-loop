const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const { EVIDENCE, gitHead } = require("./state");
const { DEFAULT_ROOT, DEFAULT_LAYOUT, parseLayout, projectClean, validateAdjacentPaths, checkAdjacentFiles, isFormalTestFile } = require("./test-layout");
const { gitFileMatchesHead } = require("./staged-baseline");
const { parseAdjacentRunners, adjacentGroups, expandAdjacentCommand } = require("./adjacent-plan");

const ROUND_FULL_TIERS = new Set(["progressive", "batched"]);

function usesRoundFullGate(policyOrMode) {
  const mode = typeof policyOrMode === "string" ? policyOrMode : policyOrMode?.tieringMode;
  return ROUND_FULL_TIERS.has(mode);
}

function section(markdown, title) {
  const lines = String(markdown).replace(/\r/g, "").split("\n");
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `## ${title}`.toLowerCase());
  if (start < 0) return "";
  const result = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index].trim())) break;
    result.push(lines[index]);
  }
  return result.join("\n");
}

function bullet(sectionText, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = sectionText.match(new RegExp(`^[ \\t]*-[ \\t]*${escaped}:[ \\t]*(.*?)[ \\t]*$`, "im"));
  return match ? match[1].trim().replace(/^`|`$/g, "") : "";
}

function layoutFromScope(scope, errors) {
  const field = (label, fallback) => {
    const lines = scope.split("\n").filter(line => new RegExp("^\\s*-\\s*" + label + ":", "i").test(line));
    if (lines.length > 1) errors.push("baseline.md 重复定义 " + label);
    return lines.length ? bullet(scope, label) : fallback;
  };
  return parseLayout(field("Review test root", DEFAULT_ROOT), field("Test file patterns", "default"), errors);
}

// Filename checks don't need to re-read potentially large baseline test logs.
function readLayout(project) {
  const file = path.join(project, EVIDENCE, "baseline.md");
  if (!fs.existsSync(file)) return DEFAULT_LAYOUT;
  const errors = [];
  const layout = layoutFromScope(section(fs.readFileSync(file, "utf8"), "Test Scope / Regression Policy"), errors);
  if (errors.length) throw new Error(errors.join("; "));
  return layout;
}

function parseBaselinePolicy(project) {
  const errors = [];
  const filename = path.join(project, EVIDENCE, "baseline.md");
  if (!fs.existsSync(filename)) {
    return { policy: null, errors: ["缺少 .review-evidence/baseline.md"] };
  }
  const text = fs.readFileSync(filename, "utf8");
  const scope = section(text, "Test Scope / Regression Policy");
  if (!scope) return { policy: null, errors: ["baseline.md 缺少 Test Scope / Regression Policy 小节"] };

  const policy = {
    tieringMode: bullet(scope, "Tiering mode").toLowerCase(),
    baselineResult: bullet(scope, "Baseline full result").toLowerCase(),
    baselineLog: bullet(scope, "Baseline full log"),
    focusedCommand: bullet(scope, "Focused test command"),
    impactedCommand: bullet(scope, "Impacted test command"),
    fastCommand: bullet(scope, "Fast test command"),
    fastProfile: bullet(scope, "Fast test profile").toLowerCase(),
    longRunningPolicy: bullet(scope, "Long-running test policy"),
    longRunningTests: bullet(scope, "Long-running test inventory"),
    fullScale: bullet(scope, "Full runtime scale"),
    fastProfileSemantics: bullet(scope, "Fast profile semantics"),
    scalingEvidence: bullet(scope, "Time/volume scaling evidence"),
    qualityCommand: bullet(scope, "Code quality command"),
    qualityPolicy: bullet(scope, "Code quality policy"),
    qualityResult: bullet(scope, "Baseline code quality result").toLowerCase(),
    qualityLog: bullet(scope, "Baseline code quality log"),
    optimisticRepairPolicy: (bullet(scope, "Optimistic repair policy") || "off").toLowerCase(),
    optimisticMaxWorktrees: Number(bullet(scope, "Optimistic max active worktrees") || "1"),
    optimisticEligibleSeverities: (bullet(scope, "Optimistic eligible severities") || "P2,P3")
      .split(",").map((value) => value.trim()).filter(Boolean),
    fullCommand: bullet(scope, "Full test command"),
    layout: layoutFromScope(scope, errors),
    adjacentCommand: bullet(scope, "Adjacent test command"),
    selectorFlag: bullet(scope, "Adjacent selector flag"),
  };
  const baselineTestValues = bullet(scope, "Expected test count").split("/").map((value) => /^\d+$/.test(value.trim()) ? Number(value) : NaN);
  policy.baselineTestCounts = {
    total: baselineTestValues[0],
    passed: baselineTestValues[1],
    failed: baselineTestValues[2],
    skipped: baselineTestValues[3],
  };
  policy.expectedTestCount = policy.baselineTestCounts.total;
  if (!["default", "full-everywhere", "progressive", "batched"].includes(policy.tieringMode)) {
    errors.push("baseline.md 的 Tiering mode 必须是 default、batched、progressive 或 full-everywhere");
  }
  if (policy.baselineResult !== "pass") {
    errors.push("baseline full result 必须为 pass 才能进入 review");
  }
  if (!policy.longRunningTests || /\[|\]|TODO/i.test(policy.longRunningTests)) {
    errors.push("baseline.md 必须登记 Long-running test inventory；无长测时填写 none");
  }
  const hasLongRunningTests = policy.longRunningTests && policy.longRunningTests.toLowerCase() !== "none";
  if (hasLongRunningTests) {
    const ids = policy.longRunningTests.split(",").map((value) => value.trim());
    if (ids.some((id) => !id) || new Set(ids).size !== ids.length) errors.push("Long-running test inventory 必须是无空项、无重复项的稳定测试 ID 清单");
  }
  if (hasLongRunningTests && (!policy.fullScale || /\[|\]|TODO|not_applicable/i.test(policy.fullScale))) {
    errors.push("存在长时测试时必须填写 Full runtime scale 的原始时间、数据量和关键资源条件");
  }
  if (!hasLongRunningTests && (!policy.fullScale || /\[|\]|TODO/i.test(policy.fullScale))) {
    errors.push("无长时测试时 Full runtime scale 必须填写 not_applicable 或说明完整套件尺度");
  }
  if (baselineTestValues.length !== 4 || !Object.values(policy.baselineTestCounts).every((value) => Number.isSafeInteger(value) && value >= 0) || policy.expectedTestCount < 1) {
    errors.push("baseline.md 的 Expected test count 必须依次记录 total / passed / failed / skipped");
  } else if (policy.baselineTestCounts.passed < 1 || policy.baselineTestCounts.failed !== 0 || policy.baselineTestCounts.passed + policy.baselineTestCounts.failed + policy.baselineTestCounts.skipped !== policy.expectedTestCount) {
    errors.push("baseline.md 的测试计数必须满足 passed>0、failed=0 且 passed + failed + skipped = total");
  }
  // Ignore pytest's ::test_name[param] suffix only while checking template brackets.
  const missingCommand = value => !value || /TODO|<[^>]+>/i.test(value) ||
    /\[|\]/.test(value.replace(/::[^\s[\]]+\[[^\]]*\]/g, ""));
  for (const [label, value] of [
    ["Focused test command", policy.focusedCommand],
    ["Impacted test command", policy.impactedCommand],
    ["Full test command", policy.fullCommand],
  ]) {
    if (missingCommand(value)) errors.push(`baseline.md 的 ${label} 未填写有效命令`);
  }
  if (policy.baselineLog) {
    const logPath = resolveEvidencePath(project, policy.baselineLog, errors, "Baseline full log");
    if (logPath && !hasRunMarkers(logPath, policy.fullCommand, 0)) errors.push("baseline full log 的 COMMAND 与完整命令不符或缺少唯一的 EXIT_CODE=0");
    if (logPath && hasLongRunningTests) {
      const log = fs.readFileSync(logPath, "utf8");
      const ids = policy.longRunningTests.split(",").map((value) => value.trim()).filter(Boolean).sort().join(",");
      if (!log.replace(/\r/g, "").split("\n").includes("RUNTIME_PROFILE=original")) errors.push("baseline full log 必须记录 RUNTIME_PROFILE=original");
      if (!log.replace(/\r/g, "").split("\n").includes(`LONG_RUNNING_TESTS=${ids}`)) errors.push("baseline full log 必须记录完整的 LONG_RUNNING_TESTS 清单");
      if (!log.replace(/\r/g, "").split("\n").includes(`FULL_RUNTIME_SCALE=${policy.fullScale}`)) errors.push("baseline full log 必须记录与 baseline 一致的 FULL_RUNTIME_SCALE");
    }
  } else {
    errors.push("baseline.md 缺少 Baseline full log");
  }
  if (!policy.qualityCommand || /\[|\]|TODO|<[^>]+>/i.test(policy.qualityCommand)) {
    errors.push("baseline.md 必须填写 Code quality command；无适用工具时填写 not_applicable: 原因");
  }
  if (!policy.qualityPolicy || /\[|\]|TODO|<[^>]+>/i.test(policy.qualityPolicy)) {
    errors.push("baseline.md 必须填写 Code quality policy");
  }
  const qualityNotApplicable = /^not_applicable\s*:/i.test(policy.qualityCommand);
  if (!["pass", "not_applicable"].includes(policy.qualityResult)) {
    errors.push("Baseline code quality result 必须是 pass 或 not_applicable");
  } else if (qualityNotApplicable && policy.qualityResult !== "not_applicable") {
    errors.push("Code quality command 为 not_applicable 时，Baseline code quality result 必须为 not_applicable");
  } else if (!qualityNotApplicable && policy.qualityResult !== "pass") {
    errors.push("存在 Code quality command 时，Baseline code quality result 必须为 pass");
  }
  if (policy.qualityResult === "not_applicable" && !qualityNotApplicable) {
    errors.push("not_applicable 必须在 Code quality command 中写明原因");
  }
  if (policy.qualityResult === "pass") {
    if (!policy.qualityLog || /\[|\]|TODO|<[^>]+>/i.test(policy.qualityLog)) {
      errors.push("Baseline code quality result=pass 时必须填写 Baseline code quality log");
    } else {
      const qualityLogPath = resolveEvidencePath(project, policy.qualityLog, errors, "Baseline code quality log");
      if (qualityLogPath && !hasRunMarkers(qualityLogPath, policy.qualityCommand, 0, "QUALITY_COMMAND")) {
        errors.push("baseline code quality log 必须记录唯一、精确的 QUALITY_COMMAND 和 EXIT_CODE=0");
      }
    }
  }
  if (!["off", "bounded"].includes(policy.optimisticRepairPolicy)) {
    errors.push("Optimistic repair policy 必须是 off 或 bounded");
  }
  if (!Number.isSafeInteger(policy.optimisticMaxWorktrees) || policy.optimisticMaxWorktrees < 1 || policy.optimisticMaxWorktrees > 2) {
    errors.push("Optimistic max active worktrees 必须是 1 或 2");
  }
  if (!policy.optimisticEligibleSeverities.length || policy.optimisticEligibleSeverities.some((value) => !["P2", "P3"].includes(value))) {
    errors.push("Optimistic eligible severities 只能包含 P2、P3");
  }
  if (/\|\|\s*true|--passWithNoTests/i.test(policy.fullCommand)) {
    errors.push("baseline Full test command 不得吞掉失败或允许零测试通过");
  }
  if (usesRoundFullGate(policy)) {
    // A progressive project may keep a legacy focused command without a selector.
    // It remains unavailable for focused evidence and falls back to impacted.
    if (policy.focusedCommand && /\{/.test(policy.focusedCommand)) {
      const placeholders = policy.focusedCommand.match(/\{[^{}]*\}/g) || [];
      if (missingCommand(policy.focusedCommand) || placeholders.length !== 1 || !/\S[ \t]+\{test_(?:paths|stems)\}$/.test(policy.focusedCommand) ||
          policy.focusedCommand === policy.fullCommand || /[|;&<>`*?%$!()[\]'"\0\r\n]|(?:^|\s)#|--passWithNoTests/i.test(policy.focusedCommand) ||
          policy.focusedCommand.replace(/\\/g, "/").toLowerCase().includes(policy.layout.root.toLowerCase() + "/verifications")) {
        errors.push("Focused test command 必须独立配置，以唯一的 {test_paths} 或 {test_stems} 结尾，且不得扫描目录或吞掉失败");
      }
    }
    if (policy.tieringMode === "progressive") {
      if (missingCommand(policy.fastCommand)) {
        errors.push("progressive 模式必须填写有效的 Fast test command");
      } else if (policy.fastCommand.trim() === policy.fullCommand.trim() || /\|\|\s*true|--passWithNoTests/i.test(policy.fastCommand)) {
        errors.push("Fast test command 必须与 Full test command 不同，且不得吞掉失败或允许零测试通过");
      }
      if (!["none", "reduced-data", "accelerated-time", "virtual-clock", "tmpfs", "mixed"].includes(policy.fastProfile)) {
        errors.push("progressive 模式必须填写有效的 Fast test profile");
      }
      if (!policy.longRunningPolicy || /\[|\]|TODO/i.test(policy.longRunningPolicy)) {
        errors.push("progressive 模式必须填写 Long-running test policy");
      }
      if (!policy.scalingEvidence || /\[|\]|TODO/i.test(policy.scalingEvidence)) {
        errors.push("progressive 模式必须填写 Time/volume scaling evidence");
      }
      if (policy.fastProfile !== "none" && (!policy.fastProfileSemantics || /\[|\]|TODO|not_applicable/i.test(policy.fastProfileSemantics))) {
        errors.push("缩放 fast profile 必须填写 Fast profile semantics，说明保留契约和未覆盖语义");
      }
    } else {
      const placeholders = String(policy.focusedCommand || "").match(/\{[^{}]*\}/g) || [];
      if (missingCommand(policy.focusedCommand) || placeholders.length !== 1 || !/\S[ \t]+\{test_(?:paths|stems)\}$/.test(policy.focusedCommand) ||
          policy.focusedCommand === policy.fullCommand || /[|;&<>`*?%$!()[\]'"\0\r\n]|(?:^|\s)#|--passWithNoTests/i.test(policy.focusedCommand) ||
          policy.focusedCommand.replace(/\\/g, "/").toLowerCase().includes(policy.layout.root.toLowerCase() + "/verifications")) {
        errors.push("batched 模式必须配置以唯一 {test_paths} 或 {test_stems} 结尾的安全 Focused test command");
      }
    }
  }
  policy.adjacentRunners = parseAdjacentRunners(scope, policy, errors);
  return { policy, errors };
}

function hasExactCommand(log, command) {
  // Inconclusive runs can have a command but no exit status.
  return matchesLogMarkers(String(log), "COMMAND", command, null);
}

function roundAdjacentPaths(state, round) {
  return state.adjacent_registry.filter((entry) => entry.round === round).map((entry) => entry.test_path).sort();
}

function isAdjacentReportName(file) {
  return /^adjacent-batch(?:-attempt-\d+)?\.md$/i.test(path.basename(file));
}

function batchRuns(batch) {
  if (batch.status === "blocked" || (batch.status === "inconclusive" && !Array.isArray(batch.runs) &&
      !["command", "log", "exit_status", "test_count", "failed_count"].some(key => key in batch))) return [];
  return Array.isArray(batch.runs) ? batch.runs : [batch];
}

function validateBatchResult(batch, paths, state, errors) {
  if (batch.interruption !== undefined && (typeof batch.interruption !== "string" || !batch.interruption.trim() ||
      !Array.isArray(batch.runs) || batch.status !== "fail" || typeof batch.reason !== "string" || !batch.reason.trim())) {
    errors.push("中断的批测清单仅可用于登记已知失败，需 --status fail 和 --reason 说明中断原因");
  }
  if (batch.status === "blocked") {
    if (typeof batch.reason !== "string" || !batch.reason.trim()) errors.push("blocked 必须提供 --reason");
    if (["command", "log", "log_sha256", "test_count", "failed_count", "exit_status", "runs", "failures", "batch_id"].some(k => k in batch)) {
      errors.push("blocked 只登记阻塞原因和批测范围，不能声称已有运行结果");
    }
    return;
  }
  if (batch.status === "inconclusive" && batch.runs === undefined &&
      !["command", "log", "exit_status", "test_count", "failed_count"].some(key => key in batch)) {
    if (typeof batch.reason !== "string" || !batch.reason.trim()) errors.push("未运行的 inconclusive 批测必须提供 --reason");
    if (batch.failures?.length) errors.push("未运行的 inconclusive 批测不能登记失败 finding");
    return;
  }
  if (batch.runs !== undefined) {
    if (!Array.isArray(batch.runs) || !batch.runs.length || !Array.isArray(batch.failures)) {
      errors.push("分组批测必须提供 runs 和 failures 数组");
      return;
    }
    const failedOwners = new Set();
    for (const run of batch.runs) {
      if (!run || !Array.isArray(run.test_paths)) {
        errors.push("分组批测缺少 test_paths");
        continue;
      }
      const failed = run.failed_count > 0;
      const owners = state.adjacent_registry.filter(entry => run.test_paths.includes(entry.test_path)).map(entry => entry.finding_id);
      if (failed) for (const id of owners) failedOwners.add(id);
      // A test failure takes precedence over a different runner's outage.
      // Retain the incomplete run and require its reason before adjudication.
      const interrupted = batch.status === "fail" && (run.exit_status !== 0 || run.test_count < run.test_paths.length);
      const status = failed ? "fail" : batch.status === "inconclusive" || interrupted ? "inconclusive" : "pass";
      validateSingleResult({ ...run, status, reason: batch.reason,
        failures: failed ? batch.failures.filter(id => owners.includes(id)) : [] }, run.test_paths, state, errors);
    }
    const expected = failedOwners.size ? "fail" : batch.status === "inconclusive" ? "inconclusive" : "pass";
    if (batch.status !== expected || batch.failures.some(id => !failedOwners.has(id))) {
      errors.push("批测 status 和 --failed-finding 必须与各组失败结果一致");
    }
    return;
  }
  validateSingleResult(batch, paths, state, errors);
}

function validateSingleResult(batch, paths, state, errors) {
  const { status, exit_status: exit, test_count: total, failed_count: failed, failures } = batch;
  if (![total, failed, exit].every(n => Number.isSafeInteger(n) && n >= 0) || failed > total) {
    errors.push("相邻批测计数或退出码非法");
  }
  if (!Array.isArray(failures)) return errors.push("批测 failures 必须是数组");
  if (status === "pass") {
    if (exit !== 0 || failed !== 0 || total < paths.length || failures.length) errors.push("pass 必须退出码为 0、零失败且覆盖全部测试文件");
  } else if (status === "fail") {
    if (exit === 0 || failed < 1 || !failures.length || failures.some(id =>
      !state.adjacent_registry.some(entry => entry.finding_id === id && paths.includes(entry.test_path)))) {
      errors.push("fail 必须有非零退出码、失败计数和失败测试原所属 --failed-finding");
    }
  } else if (status === "inconclusive") {
    if (failed !== 0 || failures.length) errors.push("有明确测试失败时必须登记 --status fail 并回裁决，不能登记 inconclusive");
    if (typeof batch.reason !== "string" || !batch.reason.trim()) errors.push("inconclusive 必须提供 --reason");
  } else errors.push("批测 status 必须是 pass、fail 或 inconclusive");
}

function adjacentReportText(batch) {
  const prefix = batch.attempt ? "Final " : "";
  return `# ${prefix}Adjacent Test Batch\n\n## Reviewctl ${prefix}Adjacent Batch Evidence\n\n\`\`\`json\n${JSON.stringify(batch, null, 2)}\n\`\`\`\n`;
}

// An interruption can leave the live record in the last archive with either
// the old or the newly written report. Resume only an exact pending retry.
function adjacentArchives(report, live, pending) {
  const dir = path.dirname(report);
  const files = [];
  let highest = 0n;
  for (const name of fs.readdirSync(dir)) {
    const match = /^adjacent-batch-attempt-(\d+)\.md$/.exec(name);
    if (!match) continue;
    files.push(path.join(dir, name));
    const sequence = BigInt(match[1]);
    if (sequence > highest) highest = sequence;
  }
  const archive = n => path.join(dir, `adjacent-batch-attempt-${n}.md`);
  const tail = archive(highest);
  let copiedReport = null, replaced = false;
  if (highest > 0n && fs.lstatSync(tail, { throwIfNoEntry: false })?.isFile() &&
      fs.lstatSync(report, { throwIfNoEntry: false })?.isFile()) {
    const archived = fs.readFileSync(tail);
    const current = fs.readFileSync(report);
    if (current.equals(archived)) copiedReport = tail;
    else if (pending && live && current.equals(Buffer.from(adjacentReportText(pending))) &&
        archived.equals(Buffer.from(adjacentReportText(live)))) {
      copiedReport = tail;
      replaced = true;
    }
  }
  return { files, copiedReport, replaced, next: archive(highest + 1n) };
}

// Retries replace the live entry. A preflight can move to another round while
// keeping its attempt number, leaving its numbered archives in the old round.
function* archivedBatches(project, state, errors, pending) {
  const preflights = state.final_audit.preflight_batches;
  const attempts = [null, ...preflights.map(item => item.attempt)];
  for (const round of state.rounds) {
    for (const attempt of attempts) {
      const report = adjacentReportPath(project, round.round, attempt);
      if (!fs.existsSync(path.dirname(report))) continue;
      const live = attempt ? preflights.find(item => item.attempt === attempt && item.round === round.round) : round.adjacent_batch;
      const retry = round.round === state.current_round && (pending?.attempt ?? null) === attempt ? pending : null;
      const { files, copiedReport } = adjacentArchives(report, live, retry);
      const heading = attempt ? "Reviewctl Final Adjacent Batch Evidence" : "Reviewctl Adjacent Batch Evidence";
      for (const file of files) {
        const parsed = parseJsonSection(fs.readFileSync(file, "utf8"), heading, file);
        errors.push(...parsed.errors);
        // The live entry still indexes all its logs, including against pending runs.
        if (file === copiedReport && live && JSON.stringify(parsed.value) === JSON.stringify(live)) continue;
        if (parsed.value) yield parsed.value;
      }
    }
  }
}

// One index per validation. Distinct unmarked logs may have identical bytes.
function logIndex(project) {
  const files = new Set();
  const runs = new Set();
  return (log, checkFile) => {
    if (!log) return false;
    const file = resolveEvidencePath(project, log, [], "log");
    if (checkFile) checkFile(file);
    if (!file) return false;
    const { dev, ino } = fs.statSync(file, { bigint: true });
    const key = `${dev}:${ino}`;
    const id = logFooterId(file);
    const duplicate = files.has(key) || (id && runs.has(id));
    files.add(key);
    if (id) runs.add(id);
    return duplicate;
  };
}

function validateAdjacentHistory(project, state, errors, pending = null) {
  const live = [...state.final_audit.preflight_batches, ...state.rounds.map(round => round.adjacent_batch)].filter(Boolean);
  if (!live.length && !pending) return;
  const index = logIndex(project);
  // Check raw evidence even while a round is open or a preflight awaits retry.
  // Its plan and HEAD can legitimately be stale at this point.
  for (const batch of [...archivedBatches(project, state, errors, pending), ...live, ...(pending ? [pending] : [])]) {
    for (const run of batchRuns(batch)) {
      if (!run?.log || typeof run.log !== "string") {
        errors.push("相邻批测缺少原始日志");
        continue;
      }
      const duplicate = index(run.log, file => {
        if (batch === pending) return; // validateAdjacentLog checks new evidence.
        if (!file || sha256File(file) !== run.log_sha256) {
          errors.push("重跑必须保留上次原始日志，文件缺失或日志哈希不匹配：" + run.log);
        }
      });
      if (duplicate) errors.push(`相邻批测必须使用本次独立运行的日志，重跑请使用新的 --log 路径：${run.log}`);
    }
  }
}

function validateAdjacentLog(project, batch, state, round = batch.round ?? state.current_round) {
  const errors = [];
  for (const run of batchRuns(batch)) {
    if (!run || typeof run.log !== "string") {
      errors.push("相邻批测缺少原始日志");
      continue;
    }
    errors.push(...validateRunLog(project, run, round, batch.attempt, !batch.runs && batch.status === "inconclusive",
      batch.runs ? batch.batch_id : null));
  }
  return errors;
}

function validateRunLog(project, batch, round, attempt, inconclusive, batchId) {
  const errors = [];
  const logPath = resolveEvidencePath(project, batch.log, errors, "adjacent batch log");
  if (!logPath) return errors;
  const report = adjacentReportPath(project, round, attempt);
  if (isAdjacentReportName(logPath) || sameEvidenceFile(project, report, logPath)) {
    return ["--log 应指向 run-logged 的独立原始日志（如 adjacent.log），不能用 CLI 自动生成的 adjacent-batch.md 或其归档"];
  }
  if (sha256File(logPath) !== batch.log_sha256) errors.push("adjacent batch 原始日志哈希不匹配：" + batch.log);
  if (inconclusive) {
    if (!hasExactCommand(fs.readFileSync(logPath, "utf8"), batch.command)) errors.push("adjacent batch log COMMAND 与展开后的命令不一致");
  } else if (!hasRunMarkers(logPath, batch.command, batch.exit_status, "COMMAND", { batchId })) {
    errors.push("adjacent batch log 必须记录唯一、精确的 COMMAND 和 EXIT_CODE，run-adjacent 生成的日志须通过 --runs 原清单登记");
  }
  return errors;
}

function adjacentReportPath(project, round, attempt) {
  const dir = path.join(project, EVIDENCE, `round-${round}`);
  return path.join(dir, ...(attempt ? ["final-audit", `attempt-${attempt}`] : []), "adjacent-batch.md");
}

function validateAdjacentPromotions(project, state, data, errors) {
  const seen = new Set();
  for (const promotion of Array.isArray(state.adjacent_promotions) ? state.adjacent_promotions : []) {
    if (!promotion || typeof promotion.test_path !== "string") {
      errors.push("相邻测试升级记录缺少 test_path");
      continue;
    }
    const owner = state.adjacent_registry.find((item) => item.test_path === promotion.test_path);
    const target = data.findings.find((item) => item.id === promotion.finding_id);
    if (!promotion.invalidated_at) {
      if (seen.has(promotion.test_path)) errors.push(`相邻测试重复升级：${promotion.test_path}`);
      seen.add(promotion.test_path);
    }
    const verified = target?.decision === "accepted" && target.verification === "pass" &&
      target.test_files?.includes(promotion.formal_test);
    if (!owner || !target || (!promotion.invalidated_at && !verified)) {
      errors.push(`相邻测试升级缺少已验证 finding 的正式回归测试：${promotion.test_path}`);
      continue;
    }
    if (!promotion.reason || !/^[0-9a-f]{64}$/i.test(promotion.test_sha256 || "")) errors.push(`相邻测试升级缺少覆盖理由或源测试哈希：${promotion.test_path}`);
    try {
      checkAdjacentFiles(project, [promotion.test_path], readLayout(project), true);
    } catch (error) {
      errors.push(error.message);
      continue;
    }
    const source = path.resolve(project, promotion.test_path);
    if (fs.existsSync(source) && sha256File(source) !== promotion.test_sha256) errors.push(`相邻测试升级源文件哈希不匹配：${promotion.test_path}`);
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", promotion.commit, "HEAD"], { cwd: project, stdio: "ignore" });
      if (sha256GitFile(project, promotion.commit, promotion.formal_test) !== promotion.formal_sha256) errors.push(`相邻测试升级正式文件哈希不匹配：${promotion.test_path}`);
    } catch (error) {
      errors.push(`相邻测试升级提交无效：${error.message}`);
    }
  }
}

function resolveEvidencePath(project, filename, errors, label) {
  const normalized = String(filename || "").replace(/\\/g, "/");
  const absolute = path.resolve(project, normalized);
  const relative = path.relative(path.resolve(project), absolute).replace(/\\/g, "/");
  if (relative !== EVIDENCE && !relative.startsWith(`${EVIDENCE}/`)) {
    errors.push(`${label} 必须位于 ${EVIDENCE}/ 内`);
    return null;
  }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    errors.push(`${label} 不存在或不是普通文件：${filename}`);
    return null;
  }
  try {
    const evidenceRoot = fs.realpathSync(path.join(project, EVIDENCE));
    const realFile = fs.realpathSync(absolute);
    const realRelative = path.relative(evidenceRoot, realFile);
    if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      errors.push(`${label} 的真实路径越出 ${EVIDENCE}/`);
      return null;
    }
  } catch {
    errors.push(`${label} 无法解析真实路径：${filename}`);
    return null;
  }
  return absolute;
}

function sameEvidenceFile(project, first, second) {
  if (typeof first !== "string" || typeof second !== "string") return false;
  try {
    const left = fs.statSync(path.resolve(project, first), { bigint: true });
    const right = fs.statSync(path.resolve(project, second), { bigint: true });
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false; // Missing evidence is reported by resolveEvidencePath.
  }
}

// Copies of a run-logged file retain its random ID. Read only the footer,
// even for large suites and commands with thousands of selectors.
function runId(project, file) {
  const filename = resolveEvidencePath(project, file, [], "log");
  return filename && logFooterId(filename);
}

function logFooterId(filename) {
  const fd = fs.openSync(filename, "r");
  try {
    const tail = Buffer.alloc(64);
    const size = fs.readSync(fd, tail, 0, tail.length, Math.max(0, fs.fstatSync(fd).size - tail.length));
    return /(?:^|\n)REVIEWCTL_END=([a-f0-9]{32})\r?\n$/.exec(tail.toString("utf8", 0, size))?.[1];
  } finally {
    fs.closeSync(fd);
  }
}

function sameRunLog(project, first, second) {
  if (typeof first !== "string" || typeof second !== "string") return false;
  if (sameEvidenceFile(project, first, second)) return true;
  const id = runId(project, first);
  return !!id && id === runId(project, second);
}

function focusedSuiteLogs(focusedSuite) {
  const logs = [focusedSuite?.log];
  if (Array.isArray(focusedSuite?.path_runs)) {
    for (const pathRun of focusedSuite.path_runs) logs.push(pathRun?.log);
  }
  return logs.filter(log => typeof log === "string" && log.trim());
}

// Inspect only registered reports. An agent can copy a run to the expected
// destination, so compare the runner ID as well as path aliases.
function* findingLogs(project, data, { pendingFix, pendingAttempt } = {}) {
  for (const item of data?.findings || []) {
    if (!item.evidence_dir) continue;
    function report(name, heading) {
      const file = resolveEvidencePath(project, path.join(item.evidence_dir, name), [], name);
      return file && parseJsonSection(fs.readFileSync(file, "utf8"), heading, name).value;
    }
    if (item === pendingFix || item.implementation_status === "fixed") {
      const green = report("implementation-result.md", "Reviewctl GREEN Evidence");
      yield green?.full_suite?.log;
      yield green?.fast_suite?.log;
      for (const log of focusedSuiteLogs(green?.focused_suite)) yield log;
      if (green?.quality_checks?.status === "pass") yield green.quality_checks.log;
    }
    const attempts = item.verification_attempts || 0;
    for (let n = 1; n <= attempts + Number(item === pendingAttempt); n++) {
      const name = n > attempts ? "verification-result.md" : `verification-attempt-${n}.md`;
      const attempt = report(name, "Reviewctl Verification Evidence");
      // A blocked attempt may have no log. Full runs name the same log twice.
      for (const log of new Set([
        attempt?.regression?.log,
        attempt?.full_test_suite?.log,
        attempt?.counterexample_replay?.log,
      ])) {
        if (typeof log === "string" && log.trim()) yield log;
      }
    }
    if (item.verification === "pass") {
      const verification = report("verification-result.md", "Reviewctl Verification Evidence");
      yield verification?.regression?.log;
      yield verification?.counterexample_replay?.log;
    }
  }
}

function validateFindingLogs(project, state, data, policy, errors, pending) {
  if (!data.findings.length) return;
  const index = logIndex(project);
  index(policy?.baselineLog);
  index(policy?.qualityLog);
  for (const round of state?.rounds || []) {
    for (const gate of [round.regression_gate, ...round.regression_gate_attempts]) {
      // --reuse deliberately references an existing baseline, verification or round run.
      if (!gate?.reused_from) index(gate?.run?.log);
    }
  }
  for (const log of findingLogs(project, data, pending)) {
    if (index(log)) errors.push(`每项实现和验证必须使用独立运行的日志，发现重复引用：${log}`);
  }
}

function hasRunMarkers(logPath, command, exitStatus, commandKey = "COMMAND", options) {
  return matchesLogMarkers(fs.readFileSync(logPath, "utf8"), commandKey, command, `EXIT_CODE=${exitStatus}`, options);
}

function matchesLogMarkers(log, commandKey, command, exitLine, { candidate = false, batchId = null, requireRunner = false } = {}) {
  const lines = log.split(/\r?\n/);
  const expected = `${commandKey}=${command}`;
  const marker = lines.findIndex((line) => /^REVIEWCTL_(?:BEGIN|END)=/.test(line));
  if (marker !== -1) {
    // Only the runner's header and footer count. Candidate metadata occupies lines 2 and 3.
    const id = /^REVIEWCTL_BEGIN=([0-9a-f]{32})$/.exec(lines[marker])?.[1];
    if (!id || lines[0] !== expected || marker !== (candidate ? 3 : batchId ? 2 : 1)) return false;
    if (batchId && lines[1] !== "ADJACENT_BATCH=" + batchId) return false;
    if (candidate && (!/^(?:QUALITY_)?TREE_HASH=/.test(lines[1]) || !lines[2].startsWith("CANDIDATE_REF="))) return false;
    if (exitLine === null) return true;
    return lines.at(-3) === exitLine && lines.at(-2) === `REVIEWCTL_END=${id}` && lines.at(-1) === "";
  }

  if (candidate || batchId || requireRunner) return false;
  // Unmarked historical and manual logs require unique, exact markers.
  const commandMarker = commandKey === "QUALITY_COMMAND" ? /^\s*QUALITY_COMMAND\s*=/ : /^\s*COMMAND\s*=/;
  const commands = lines.filter((line) => commandMarker.test(line));
  if (commands.length !== 1 || commands[0] !== expected) return false;
  if (exitLine === null) return true;
  const exits = lines.filter((line) => /^\s*EXIT_CODE\s*=/.test(line));
  return exits.length === 1 && exits[0] === exitLine;
}

function parseJsonSection(markdown, heading, label) {
  const errors = [];
  const content = section(markdown, heading);
  if (!content) return { value: null, errors: [`缺少 ${label} 小节`] };
  // A pasted Markdown snippet inside a JSON string is not a closing fence.
  const blocks = [...content.matchAll(/^[ \t]*(`{3}|~{3})json[ \t]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gim)];
  if (blocks.length !== 1) return { value: null, errors: [`${label} 必须恰有一个 JSON 代码块`] };
  try {
    const value = JSON.parse(blocks[0][2]);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON 根值必须是对象");
    return { value, errors };
  } catch (error) {
    return { value: null, errors: [`${label} JSON 无效：${error.message}`] };
  }
}

function isTreeHash(value) {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

function sha256File(filename) {
  return crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
}

function sha256GitFile(project, commit, filename) {
  return crypto.createHash("sha256").update(execFileSync("git", ["show", `${commit}:${filename.replace(/\\/g, "/")}`], { cwd: project })).digest("hex");
}

function validateRunWorkspace(run, label, expectedTreeHash, errors) {
  const before = run.tree_hash_before;
  const after = run.tree_hash_after;
  if (!isTreeHash(before) || !isTreeHash(after) || before.toLowerCase() !== after.toLowerCase() ||
      (expectedTreeHash !== null && after.toLowerCase() !== String(expectedTreeHash).toLowerCase())) {
    errors.push(`${label} tree hash 必须前后一致并匹配 index/commit tree，预期 ${expectedTreeHash ?? "有效 tree"}，tree_hash_before=${before}，tree_hash_after=${after}`);
  }
  if (!(run.run_location === "main-workspace" || (typeof run.run_location === "string" && /^worktree:.+/.test(run.run_location.trim())))) {
    errors.push(`${label} run_location 必须是 main-workspace 或 worktree:<path>`);
  }
  for (const key of ["workspace_clean_before", "workspace_clean_after"]) {
    if (run[key] !== true) errors.push(`${label} ${key} 必须为 true，实际 ${JSON.stringify(run[key])}`);
  }
}

function validateFullRun(project, run, policy, label, expectedTreeHash = null) {
  const errors = [];
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`${label} 缺少结构化 full 测试证据`];
  if (run.status !== "pass") errors.push(`${label} status 必须为 pass`);
  if (typeof run.command !== "string" || run.command !== policy.fullCommand) {
    errors.push(`${label} command 必须与 baseline Full test command 完全一致，预期 ${JSON.stringify(policy.fullCommand)}，实际 ${JSON.stringify(run.command)}`);
  }
  if (/\|\|\s*true|--passWithNoTests/i.test(String(run.command || ""))) {
    errors.push(`${label} command 不得吞掉失败或允许零测试通过`);
  }
  if (run.exit_status !== 0) errors.push(`${label} exit_status 必须为数值 0`);

  if (policy.longRunningTests && policy.longRunningTests.toLowerCase() !== "none") {
    const expectedIds = policy.longRunningTests.split(",").map((value) => value.trim()).filter(Boolean).sort();
    const actualIds = Array.isArray(run.long_running_test_ids) ? run.long_running_test_ids.slice().sort() : [];
    if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) errors.push(`${label} long_running_test_ids 必须与 baseline inventory 完全一致`);
    if (run.runtime_profile !== "original") errors.push(`${label} runtime_profile 必须为 original`);
    if (run.runtime_scale !== policy.fullScale) errors.push(`${label} runtime_scale 必须与 baseline Full runtime scale 完全一致`);
    if (!(typeof run.runtime_scale_evidence === "string" && run.runtime_scale_evidence.trim())) errors.push(`${label} 必须提供 runtime_scale_evidence`);
  }

  validateRunWorkspace(run, label, expectedTreeHash, errors);

  const counts = run.test_counts;
  const invalid = ["total", "passed", "failed", "skipped"].filter(key =>
    !Number.isSafeInteger(counts?.[key]) || counts[key] < 0);
  if (invalid.length) errors.push(`${label} test_counts 缺少非负整数或格式不符：${invalid.join(", ")}`);
  if (counts?.passed === 0) errors.push(`${label} test_counts.passed 至少一个测试必须实际通过`);
  if (!invalid.includes("failed") && counts.failed !== 0) errors.push(`${label} test_counts.failed 必须为 0`);
  if (!invalid.length && counts.passed + counts.failed + counts.skipped !== counts.total) {
    errors.push(`${label} test_counts 的 passed + failed + skipped 必须等于 total`);
  }
  // Missing counts do not prevent checking deltas and their explanations.
  for (const [field, key, base] of [
    ["total", "expected_test_count_delta", policy.expectedTestCount],
    ["skipped", "expected_skipped_count_delta", policy.baselineTestCounts.skipped],
  ]) {
    const delta = run[key];
    if (!Number.isSafeInteger(delta)) {
      errors.push(`${label} ${key} 必须是整数，无变化填 0`);
      continue;
    }
    if (Number.isSafeInteger(counts?.[field]) && counts[field] !== base + delta) {
      errors.push(`${label} test_counts.${field} 必须等于 baseline ${base} 加 ${key} (${delta})`);
    }
    const reason = key + "_reason";
    if (delta !== 0 && !(typeof run[reason] === "string" && run[reason].trim())) {
      errors.push(`${label} ${field} 数量变化必须说明 ${reason}`);
    }
  }

  const logPath = resolveEvidencePath(project, run.log, errors, `${label} log`);
  if (logPath && !hasRunMarkers(logPath, policy.fullCommand, 0)) errors.push(`${label} log 的 COMMAND 与完整命令不符或缺少唯一的 EXIT_CODE=0`);
  if (logPath && policy.longRunningTests && policy.longRunningTests.toLowerCase() !== "none") {
    const log = fs.readFileSync(logPath, "utf8").replace(/\r/g, "").split("\n");
    const ids = policy.longRunningTests.split(",").map((value) => value.trim()).filter(Boolean).sort().join(",");
    if (!log.includes("RUNTIME_PROFILE=original")) errors.push(`${label} log 必须记录 RUNTIME_PROFILE=original`);
    if (!log.includes(`LONG_RUNNING_TESTS=${ids}`)) errors.push(`${label} log 必须记录完整的 LONG_RUNNING_TESTS 清单`);
    if (!log.includes(`FULL_RUNTIME_SCALE=${policy.fullScale}`)) errors.push(`${label} log 必须记录与 baseline 一致的 FULL_RUNTIME_SCALE`);
  }
  return errors;
}

function validateQualityRun(project, run, policy, label, expectedTreeHash = null) {
  const errors = [];
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`${label} 缺少结构化代码质量证据`];
  if (policy.qualityResult === "not_applicable") {
    if (run.status !== "not_applicable") errors.push(`${label} status 必须为 not_applicable`);
    if (run.exit_status != null) errors.push(`${label} not_applicable 不应记录进程 exit_status`);
    if (run.command !== policy.qualityCommand) errors.push(`${label} command 必须与 baseline Code quality command 完全一致，预期 ${JSON.stringify(policy.qualityCommand)}，实际 ${JSON.stringify(run.command)}`);
    if (!(typeof run.reason === "string" && run.reason.trim())) errors.push(`${label} not_applicable 必须说明原因`);
    return errors;
  }
  if (run.status !== "pass") errors.push(`${label} status 必须为 pass`);
  if (typeof run.command !== "string" || run.command !== policy.qualityCommand) {
    errors.push(`${label} command 必须与 baseline Code quality command 完全一致，预期 ${JSON.stringify(policy.qualityCommand)}，实际 ${JSON.stringify(run.command)}`);
  }
  if (run.exit_status !== 0) errors.push(`${label} exit_status 必须为数值 0`);
  validateRunWorkspace(run, label, expectedTreeHash, errors);
  const logPath = resolveEvidencePath(project, run.log, errors, `${label} log`);
  if (logPath && !hasRunMarkers(logPath, policy.qualityCommand, 0, "QUALITY_COMMAND")) {
    errors.push(`${label} log 必须记录唯一、精确的 QUALITY_COMMAND 和 EXIT_CODE=0`);
  }
  return errors;
}

function validateFastRun(project, run, policy, label, expectedTreeHash = null) {
  const errors = [];
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`${label} 缺少结构化快速测试证据`];
  if (run.status !== "pass") errors.push(`${label} status 必须为 pass`);
  if (typeof run.command !== "string" || run.command !== policy.fastCommand) errors.push(`${label} command 必须与 baseline Fast test command 完全一致，预期 ${JSON.stringify(policy.fastCommand)}，实际 ${JSON.stringify(run.command)}`);
  if (run.fast_profile !== policy.fastProfile) errors.push(`${label} fast_profile 必须与 baseline Fast test profile 一致`);
  if (policy.fastProfile !== "none") {
    if (!(typeof run.scaling_notes === "string" && run.scaling_notes.trim())) errors.push(`${label} 使用缩放 profile 时必须记录 scaling_notes`);
    if (!(typeof run.retained_contracts === "string" && run.retained_contracts.trim())) errors.push(`${label} 必须记录 retained_contracts`);
    if (!(typeof run.uncovered_semantics === "string" && run.uncovered_semantics.trim())) errors.push(`${label} 必须记录 uncovered_semantics`);
  }
  if (/\|\|\s*true|--passWithNoTests/i.test(String(run.command || ""))) errors.push(`${label} command 不得吞掉失败或允许零测试通过`);
  if (run.exit_status !== 0) errors.push(`${label} exit_status 必须为数值 0`);
  validateRunWorkspace(run, label, expectedTreeHash, errors);
  const counts = run.test_counts;
  if (!counts || !["total", "passed", "failed", "skipped"].every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0) || counts.passed < 1 || counts.failed !== 0 || counts.passed + counts.failed + counts.skipped !== counts.total) {
    errors.push(`${label} test_counts 必须有效、至少运行一个测试且零失败`);
  }
  const logPath = resolveEvidencePath(project, run.log, errors, `${label} log`);
  if (logPath && !hasRunMarkers(logPath, policy.fastCommand, 0)) errors.push(`${label} log 必须记录精确命令和 EXIT_CODE=0`);
  return errors;
}

function gitTree(project, ref) {
  return execFileSync("git", ["rev-parse", `${ref}^{tree}`], { cwd: project, encoding: "utf8" }).trim();
}

function gitCommitIsAncestor(project, commit, descendant = "HEAD") {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, descendant], {
      cwd: project,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

// One read-only validation shares Git answers across phases. Never persist them
// or share them with the next validation, even in the same Node process.
function commitChecks(project) {
  const once = read => {
    const results = new Map();
    return ref => {
      if (!results.has(ref)) results.set(ref, read(ref));
      return results.get(ref);
    };
  };
  return {
    tree: once(ref => gitTree(project, ref)),
    inHistory: once(ref => gitCommitIsAncestor(project, ref)),
    isCommit: once(ref => {
      try {
        return execFileSync("git", ["cat-file", "-t", ref], {
          cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        }).trim() === "commit";
      } catch {
        return false;
      }
    }),
  };
}

function indexTree(project) {
  return execFileSync("git", ["write-tree"], { cwd: project, encoding: "utf8" }).trim();
}

function safeIndexTree(project) {
  try {
    return indexTree(project);
  } catch {
    return null;
  }
}

function validateTestedCommit(git, testedCommit, expectedTree, label, errors, failedAuditHead = null) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(testedCommit)) {
    errors.push(label + " 必须记录完整的 tested_commit SHA");
    return;
  }
  const validCommit = testedCommit === failedAuditHead ? git.isCommit(testedCommit) : git.inHistory(testedCommit);
  if (!validCommit) {
    errors.push(label + " tested_commit 无效或不在 HEAD 历史中");
  } else if (git.tree(testedCommit).toLowerCase() !== String(expectedTree).toLowerCase()) {
    errors.push(label + " tree hash 与 tested_commit 不一致");
  }
}

function gitHasRegularFileAtCommit(project, commit, filename) {
  try {
    const output = execFileSync("git", ["--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", filename], {
      cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    return output.split("\0").some(record => {
      const match = /^(100644|100755) blob [0-9a-f]+\t(.+)$/i.exec(record);
      return Boolean(match && match[2] === filename);
    });
  } catch {
    return false;
  }
}

function hasRegularWorkingTest(project, filename) {
  const parts = filename.split("/");
  let current = project;
  try {
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    }
    const file = path.join(current, parts.at(-1));
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && gitFileMatchesHead(project, filename);
  } catch {
    return false;
  }
}

function expandFocusedCommand(template, paths, errors) {
  const placeholders = String(template || "").match(/\{[^{}]*\}/g) || [];
  if (placeholders.length !== 1 || !/\S[ \t]+\{test_(?:paths|stems)\}$/.test(String(template || ""))) {
    errors.push("focused 验证要求 baseline Focused test command 以唯一的 {test_paths} 或 {test_stems} 结尾");
    return null;
  }
  const placeholder = placeholders[0];
  const selectors = paths.map(value => placeholder === "{test_stems}" ? path.posix.parse(value).name : value);
  if (selectors.some(value => !value || value.startsWith("-") || /[|;&<>`*?%$!()[\]{}'"\0\r\n]/u.test(value))) {
    errors.push("focused 测试选择器为空、以 - 开头或含有命令解释字符");
    return null;
  }
  const selectorKeys = selectors.map(value => process.platform === "win32" ? value.toLowerCase() : value);
  if (new Set(selectorKeys).size !== selectorKeys.length) {
    errors.push("focused {test_stems} 选择器发生重名冲突，请使用 {test_paths} 精确选择路径");
    return null;
  }
  return template.replace(placeholder, selectors.map(value => JSON.stringify(value)).join(" "));
}

function validateBatchPendingEvidence(project, finding, filename, {
  round = finding.adjacent_round,
  adjacentTests = finding.adjacent_tests || [],
  verifiedBy = finding.verified_by,
  historical = false,
  requireRunner = !historical,
  baseline = parseBaselinePolicy(project),
} = {}) {
  const errors = [...baseline.errors];
  if (!baseline.policy) return errors;
  if (baseline.policy.tieringMode !== "batched") errors.push("batch_pending 只适用于 batched 模式");
  if (!['P2', 'P3'].includes(finding.severity) || finding.manual === true || finding.reproduced_by === "main-agent" ||
      verifiedBy !== "agent" || finding.implementation_status !== "fixed") {
    errors.push("batch_pending 只适用于独立验证的普通风险 P2/P3 fixed 自动化 finding");
  }
  if (!Array.isArray(adjacentTests) || adjacentTests.length < 2) errors.push("batch_pending 必须提供至少 2 个相邻测试");
  if (!fs.existsSync(filename)) return [...errors, "缺少 verification-result.md"];
  const parsed = parseJsonSection(fs.readFileSync(filename, "utf8"), "Reviewctl Verification Evidence", "batch_pending evidence");
  errors.push(...parsed.errors);
  const evidence = parsed.value;
  if (!evidence) return errors;
  if (evidence.schema_version !== 1) errors.push("batch_pending evidence schema_version 必须为 1");
  if (evidence.verdict !== "batch_pending") errors.push("batch_pending evidence verdict 必须为 batch_pending");
  if (evidence.regression !== undefined || evidence.full_test_suite !== undefined) {
    errors.push("batch_pending evidence 不能伪造逐项 regression 或 full suite 运行");
  }
  if (evidence.risk_assessment !== "normal") errors.push("batch_pending 只允许 risk_assessment=normal");
  const implementationPath = path.join(path.dirname(filename), "implementation-result.md");
  let greenTree = null;
  try {
    if (finding.commit) greenTree = gitTree(project, finding.commit);
  } catch (error) {
    errors.push(`batch_pending 无法读取修复提交的 GREEN tree：${error.message}`);
  }
  const implementation = parseImplementationEvidence(project, implementationPath, greenTree, {
    finding,
    baseline,
    requireRunner,
  });
  errors.push(...implementation.errors.map(error => `batch_pending GREEN evidence：${error}`));
  if (implementation.evidence?.risk_assessment !== "normal") errors.push("batch_pending 要求 GREEN risk_assessment=normal");
  if (implementation.focusedRun?.status !== "pass") errors.push("batch_pending 要求 finding 正式测试的 GREEN focused_suite 通过");
  if (evidence.implementation_full_suite_status !== "not_run" || evidence.implementation_focused_suite_status !== "pass") {
    errors.push("batch_pending 必须记录 implementation_full_suite_status=not_run 和 implementation_focused_suite_status=pass");
  }
  const batch = evidence.batch_pending;
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
    errors.push("batch_pending evidence 缺少 batch_pending 对象");
    return errors;
  }
  if (batch.round !== round || !Number.isInteger(round) || batch.implementation_commit !== finding.commit) {
    errors.push("batch_pending evidence 必须绑定当前轮次和 finding 修复提交");
  }
  if (!Array.isArray(batch.adjacent_tests) || JSON.stringify([...batch.adjacent_tests].sort()) !==
      JSON.stringify([...(adjacentTests || [])].sort())) {
    errors.push("batch_pending evidence adjacent_tests 必须与登记路径完全一致");
  }
  const replay = evidence.counterexample_replay;
  if (!replay || typeof replay !== "object" || Array.isArray(replay)) {
    errors.push("batch_pending evidence 缺少 counterexample_replay 实跑证据");
    return errors;
  }
  const replayFile = path.join(path.dirname(filename), "replay-review.md");
  const original = fs.existsSync(replayFile)
    ? parseJsonSection(fs.readFileSync(replayFile, "utf8"), "Reviewctl Replay Evidence", "replay evidence").value
    : null;
  if (replay.status !== "pass" || replay.exit_status !== 0 || typeof replay.command !== "string" || !replay.command.trim()) {
    errors.push("counterexample_replay 必须记录 pass、精确命令和 exit_status=0");
  }
  const expectedPath = original?.test_path;
  if (!expectedPath || replay.test_path !== expectedPath) errors.push("counterexample_replay 必须重放 replay-review.md 登记的同一复现文件");
  if (original?.command && replay.command !== original.command) errors.push("counterexample_replay.command 必须与 replay-review.md 登记的复现命令一致");
  if (original?.test_sha256 && replay.test_sha256 !== original.test_sha256) errors.push("counterexample_replay.test_sha256 必须与 replay-review.md 登记的哈希一致");
  const reproduction = path.resolve(project, String(replay.test_path || ""));
  const evidenceDir = path.resolve(path.dirname(filename));
  const relativeReproduction = path.relative(path.resolve(project), reproduction);
  let stat = null;
  try {
    stat = fs.lstatSync(reproduction, { throwIfNoEntry: false });
  } catch {
    // Evidence paths are untrusted input. Invalid paths such as NUL-containing
    // strings should become validation errors instead of aborting the report.
  }
  if (relativeReproduction === ".." || relativeReproduction.startsWith(`..${path.sep}`) || path.isAbsolute(relativeReproduction) ||
      path.dirname(reproduction) !== evidenceDir || !/^reproduce\..+$/i.test(path.basename(reproduction)) ||
      !stat?.isFile() || stat.isSymbolicLink()) {
    errors.push("counterexample_replay.test_path 必须是本 finding 的 reproduce.* 普通文件");
  } else if (!/^[a-f0-9]{64}$/i.test(replay.test_sha256 || "") || sha256File(reproduction) !== replay.test_sha256) {
    errors.push("counterexample_replay.test_sha256 与复现文件内容不匹配");
  }
  const git = baseline.git ?? commitChecks(project);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(replay.tested_commit || "") || !git.inHistory(replay.tested_commit)) {
    errors.push("counterexample_replay.tested_commit 无效或不在当前 HEAD 历史中");
  } else {
    const tree = git.tree(replay.tested_commit);
    if (tree !== replay.tree_hash_before || tree !== replay.tree_hash_after) errors.push("counterexample_replay tree hash 必须稳定并匹配 tested_commit");
    if (finding.commit && !gitCommitIsAncestor(project, finding.commit, replay.tested_commit)) errors.push("counterexample_replay tested_commit 必须包含 finding 修复提交");
    if (!historical && replay.tested_commit !== gitHead(project)) errors.push("counterexample_replay 必须在登记时当前 HEAD 重放");
  }
  const counts = replay.test_counts;
  if (!counts || !["total", "passed", "failed", "skipped"].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0) ||
      counts.passed < 1 || counts.failed !== 0 || counts.passed + counts.failed + counts.skipped !== counts.total) {
    errors.push("counterexample_replay test_counts 必须至少通过一个测试且零失败");
  }
  const log = resolveEvidencePath(project, replay.log, errors, "counterexample replay log");
  if (log && !hasRunMarkers(log, replay.command, 0, "COMMAND", { requireRunner })) {
    errors.push("counterexample replay log 必须包含 run-logged 回执、精确命令和 EXIT_CODE=0");
  }
  return errors;
}

function batchResolutionReceipt(project, finding, state, round) {
  const entry = state.rounds.find(item => item.round === round);
  const full = entry?.regression_gate;
  const adjacent = entry?.adjacent_batch;
  if (!full || full.status !== "pass" || !adjacent || adjacent.status !== "pass") return null;
  if (!full.run || full.tested_commit !== adjacent.tested_commit || full.tree_hash !== adjacent.tree_hash ||
      full.tested_commit !== gitHead(project)) return null;
  const adjacentReport = adjacentReportPath(project, round);
  const verificationReport = path.join(project, finding.evidence_dir, "verification-result.md");
  const implementationReport = path.join(project, finding.evidence_dir, "implementation-result.md");
  return {
    round,
    tested_commit: full.tested_commit,
    tree_hash: full.tree_hash,
    adjacent_tests: [...(finding.adjacent_tests || [])].sort(),
    adjacent_test_paths: [...(adjacent.test_paths || [])].sort(),
    adjacent_log_sha256: adjacent.log_sha256,
    full_log_sha256: full.log_sha256,
    adjacent_report_sha256: fs.existsSync(adjacentReport) ? sha256File(adjacentReport) : null,
    verification_report_sha256: fs.existsSync(verificationReport) ? sha256File(verificationReport) : null,
    implementation_report_sha256: fs.existsSync(implementationReport) ? sha256File(implementationReport) : null,
  };
}

function batchGatesReady(full, adjacent, currentHead, currentTree) {
  return Boolean(full?.status === "pass" && adjacent?.status === "pass" && full.run &&
    full.tested_commit === currentHead && adjacent.tested_commit === currentHead &&
    full.tested_commit === adjacent.tested_commit && full.tree_hash === adjacent.tree_hash &&
    full.tree_hash === currentTree);
}

function validateBatchResolution(project, finding, state, { baseline = parseBaselinePolicy(project) } = {}) {
  const errors = [];
  const receipt = finding.batch_resolution;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return ["batch_pending finding 升级 pass 时缺少 batch_resolution receipt"];
  const entry = state.rounds.find(item => item.round === receipt.round);
  if (!entry || receipt.round !== finding.adjacent_round) {
    errors.push(`${finding.id}: batch_resolution 必须对应 finding 原始相邻批测轮次`);
  }
  if (!finding.commit || !gitCommitIsAncestor(project, finding.commit, receipt.tested_commit)) {
    errors.push(`${finding.id}: batch_resolution tested_commit 必须包含该 finding 的修复提交`);
  }

  // Re-entry can replace live gates after a new repair. A resolution receipt
  // remains bound to the full gate that originally promoted this finding.
  const fullCandidates = entry
    ? [entry.regression_gate, ...(Array.isArray(entry.regression_gate_attempts) ? entry.regression_gate_attempts : [])]
    : [];
  const full = fullCandidates.find(gate => gate?.status === "pass" && gate.run &&
    gate.tested_commit === receipt.tested_commit && gate.tree_hash === receipt.tree_hash &&
    gate.log_sha256 === receipt.full_log_sha256);
  if (!full) {
    errors.push(`${finding.id}: batch_resolution 找不到匹配的轮末 full gate 历史记录`);
  } else {
    const fullErrors = [];
    validateRoundRegression(project, { ...entry, regression_gate: full }, fullErrors, { requireCurrentHead: false, baseline });
    errors.push(...fullErrors.map(error => `${finding.id}: batch_resolution full gate：${error}`));
  }

  // Retries replace the live adjacent report. Locate the report by its receipt
  // hash in the current file or in the numbered archives.
  let adjacent = null;
  let adjacentReport = null;
  if (entry && /^[a-f0-9]{64}$/i.test(receipt.adjacent_report_sha256 || "")) {
    const report = adjacentReportPath(project, receipt.round);
    const dir = path.dirname(report);
    const candidates = [report];
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (/^adjacent-batch-attempt-\d+\.md$/.test(name)) candidates.push(path.join(dir, name));
      }
    }
    for (const filename of candidates) {
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink() || sha256File(filename) !== receipt.adjacent_report_sha256) continue;
      const parsed = parseJsonSection(fs.readFileSync(filename, "utf8"), "Reviewctl Adjacent Batch Evidence", filename);
      errors.push(...parsed.errors.map(error => `${finding.id}: batch_resolution adjacent report：${error}`));
      if (parsed.value) {
        adjacent = parsed.value;
        adjacentReport = filename;
        break;
      }
    }
  }
  if (!adjacent || !adjacentReport || adjacent.status !== "pass" ||
      adjacent.tested_commit !== receipt.tested_commit || adjacent.tree_hash !== receipt.tree_hash ||
      adjacent.log_sha256 !== receipt.adjacent_log_sha256) {
    errors.push(`${finding.id}: batch_resolution 找不到匹配的 adjacent gate 报告或其提交、tree、日志哈希不一致`);
  } else if (baseline.policy) {
    const paths = Array.isArray(receipt.adjacent_test_paths) ? receipt.adjacent_test_paths : [];
    const reportPaths = Array.isArray(adjacent.test_paths) ? adjacent.test_paths : [];
    const findingPaths = Array.isArray(receipt.adjacent_tests) ? receipt.adjacent_tests : [];
    if (!paths.length || !Array.isArray(adjacent.test_paths) ||
        JSON.stringify([...reportPaths].sort()) !== JSON.stringify([...paths].sort())) {
      errors.push(`${finding.id}: batch_resolution adjacent report 测试路径与轮级 receipt 不一致`);
    }
    if (findingPaths.some(file => !paths.includes(file))) {
      errors.push(`${finding.id}: batch_resolution finding 相邻测试不属于轮级聚合`);
    }
    const gateErrors = [];
    validateBatchFiles(project, state, baseline.policy, paths, adjacent, `round ${receipt.round} batch_resolution adjacent`, gateErrors);
    validateTestedCommit(commitChecks(project), adjacent.tested_commit, adjacent.tree_hash,
      `round ${receipt.round} batch_resolution adjacent`, gateErrors);
    validateBatchResult(adjacent, paths, state, gateErrors);
    gateErrors.push(...validateAdjacentLog(project, adjacent, state, receipt.round));
    errors.push(...gateErrors.map(error => `${finding.id}: batch_resolution adjacent gate：${error}`));
  }
  const findingAdjacentTests = Array.isArray(finding.adjacent_tests) ? finding.adjacent_tests : [];
  if (!Array.isArray(receipt.adjacent_tests) ||
      receipt.adjacent_tests.join("\n") !== [...findingAdjacentTests].sort().join("\n")) {
    errors.push(`${finding.id}: batch_resolution adjacent_tests 与 finding 不一致`);
  }
  const verificationReport = path.join(project, finding.evidence_dir, "verification-result.md");
  if (!fs.existsSync(verificationReport) || !/^[a-f0-9]{64}$/i.test(receipt.verification_report_sha256 || "") ||
      receipt.verification_report_sha256 !== sha256File(verificationReport)) {
    errors.push(`${finding.id}: batch_resolution verification report hash 不匹配`);
  }
  const hasImplementationReceipt = Object.prototype.hasOwnProperty.call(receipt, "implementation_report_sha256");
  const implementationReport = path.join(project, finding.evidence_dir, "implementation-result.md");
  if (hasImplementationReceipt && (!fs.existsSync(implementationReport) ||
      !/^[a-f0-9]{64}$/i.test(receipt.implementation_report_sha256 || "") ||
      receipt.implementation_report_sha256 !== sha256File(implementationReport))) {
    errors.push(`${finding.id}: batch_resolution implementation report hash 不匹配`);
  }
  errors.push(...validateBatchPendingEvidence(project, finding, verificationReport, {
    round: finding.adjacent_round, adjacentTests: finding.adjacent_tests || [], verifiedBy: finding.verified_by,
    historical: true, requireRunner: hasImplementationReceipt, baseline,
  }));
  return errors;
}

function validateFocusedSuite(project, run, finding, policy, label, expectedTreeHash = null, { requireRunner = true } = {}) {
  const errors = [];
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`${label} 缺少结构化 focused 测试证据`];
  const expectedPaths = Array.isArray(finding?.test_files)
    ? finding.test_files.map(value => String(value).replaceAll("\\", "/")).sort() : [];
  if (Object.prototype.hasOwnProperty.call(run, "path_runs")) {
    if (run.status !== "pass") errors.push(`${label} status 必须为 pass`);
    if (!expectedPaths.length || !Array.isArray(run.test_paths) ||
        JSON.stringify([...run.test_paths].sort()) !== JSON.stringify(expectedPaths) ||
        run.test_paths.some(value => typeof value !== "string" || value !== value.replaceAll("\\", "/") || !isFormalTestFile(value, policy.layout))) {
      errors.push(`${label} test_paths 必须且只能包含 finding 已登记的正式测试路径`);
    }
    if (!Array.isArray(run.path_runs)) {
      errors.push(`${label} path_runs 必须为逐路径 focused 运行证据数组`);
      return errors;
    }
    const aggregateKeys = new Set(["status", "test_paths", "path_runs"]);
    for (const key of Object.keys(run)) {
      if (!aggregateKeys.has(key)) errors.push(`${label} 多路径聚合对象不允许顶层字段 ${key}`);
    }
    if (run.path_runs.length !== expectedPaths.length) errors.push(`${label} path_runs 必须为每个登记路径提供且仅提供一条运行证据`);
    const seen = new Set();
    for (let index = 0; index < run.path_runs.length; index++) {
      const pathRun = run.path_runs[index];
      const onlyPath = Array.isArray(pathRun?.test_paths) && pathRun.test_paths.length === 1
        ? pathRun.test_paths[0] : null;
      if (!onlyPath) {
        errors.push(`${label} path_runs[${index}] 必须且只能运行一个 test_path`);
        continue;
      }
      if (seen.has(onlyPath)) errors.push(`${label} path_runs 不得重复测试路径：${onlyPath}`);
      seen.add(onlyPath);
      if (!expectedPaths.includes(onlyPath)) errors.push(`${label} path_runs 包含未登记测试路径：${onlyPath}`);
      errors.push(...validateFocusedSuite(project, pathRun, { ...finding, test_files: [onlyPath] }, policy,
        `${label} path_runs[${index}] (${onlyPath})`, expectedTreeHash, { requireRunner }));
    }
    if (JSON.stringify([...seen].sort()) !== JSON.stringify(expectedPaths)) {
      errors.push(`${label} path_runs 路径必须与 finding.test_files 一一对应`);
    }
    return errors;
  }
  if (run.status !== "pass") errors.push(`${label} status 必须为 pass`);
  if (run.exit_status !== 0) errors.push(`${label} exit_status 必须为数值 0`);
  if (requireRunner && finding?.commit && run.tested_commit !== finding.commit) {
    errors.push(`${label} tested_commit 必须与 finding 修复提交一致`);
  }
  const paths = run.test_paths;
  if (!expectedPaths.length || !Array.isArray(paths) || JSON.stringify([...paths].sort()) !== JSON.stringify(expectedPaths) ||
      paths.some(value => typeof value !== "string" || value !== value.replaceAll("\\", "/") || !isFormalTestFile(value, policy.layout))) {
    errors.push(`${label} test_paths 必须且只能包含 finding 已登记的正式测试路径`);
  } else {
    if (paths.length > 1 && requireRunner) {
      errors.push(`${label} 多路径 focused suite 必须用 path_runs 为每个正式测试路径提供独立运行回执`);
    }
    for (const file of paths) {
      if (!finding.commit || !gitHasRegularFileAtCommit(project, finding.commit, file)) {
        errors.push(`${label} test path 必须是修复提交中的普通测试文件：${file}`);
      }
      if (finding.commit === gitHead(project) && !hasRegularWorkingTest(project, file)) {
        errors.push(`${label} test path 工作区内容必须与修复提交和 index 一致：${file}`);
      }
    }
    const expanded = expandFocusedCommand(policy.focusedCommand, paths, errors);
    if (expanded && run.command !== expanded) errors.push(`${label} command 必须与 baseline Focused test command 及 test_paths 展开结果一致`);
  }
  if (typeof run.command !== "string" || !run.command.trim() || /\|\|\s*true|--passWithNoTests/i.test(String(run.command || ""))) {
    errors.push(`${label} command 无效、吞掉失败或允许零测试通过`);
  }
  validateRunWorkspace(run, label, expectedTreeHash, errors);
  const counts = run.test_counts;
  if (!counts || !["total", "passed", "failed", "skipped"].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0) ||
      counts.passed < 1 || counts.failed !== 0 || counts.passed + counts.failed + counts.skipped !== counts.total) {
    errors.push(`${label} test_counts 必须至少通过一个测试且零失败`);
  }
  const logPath = resolveEvidencePath(project, run.log, errors, `${label} log`);
  if (logPath && !hasRunMarkers(logPath, run.command, 0, "COMMAND", { requireRunner })) {
    errors.push(`${label} log 必须包含 run-logged 回执、精确命令和 EXIT_CODE=0`);
  }
  return errors;
}

function validateBatchPlan(policy, paths, batch, label, errors) {
  if (batch.status === "blocked" || (batch.status === "inconclusive" && !Array.isArray(batch.runs) &&
      !["command", "log", "exit_status", "test_count", "failed_count"].some(key => key in batch))) return;
  // Historical single-command evidence predates the portable length limit.
  const groups = adjacentGroups(policy, paths, { chunk: batch.runs !== undefined });
  const runs = batchRuns(batch);
  const interrupted = batch.interruption && batch.status === "fail" && Array.isArray(batch.runs);
  if ((!interrupted && runs.length !== groups.length) || !runs.length || runs.length > groups.length ||
      runs.some((run, i) => run?.command !== groups[i].command ||
        (batch.runs && JSON.stringify(run?.test_paths) !== JSON.stringify(groups[i].test_paths)))) {
    errors.push(label + ": adjacent batch command 必须精确运行登记路径，混合项目请用 run-adjacent 和 --runs");
  }
}

function validateBatchFiles(project, state, policy, paths, batch, label, errors) {
  const cleaned = state.current_phase === "report" || ["converged", "converged_with_manual_merge", "incomplete"].includes(state.overall_status);
  const finalizedIncomplete = state.overall_status === "incomplete" &&
    fs.existsSync(path.join(project, EVIDENCE, "final-report.md"));
  try {
    validateBatchPlan(policy, paths, batch, label, errors);
    checkAdjacentFiles(project, paths, policy?.layout, cleaned);
    for (const file of paths) {
      const absolute = path.resolve(project, file);
      const hash = batch.test_hashes?.[file];
      if (!finalizedIncomplete && (!/^[0-9a-f]{64}$/i.test(hash) ||
          (fs.existsSync(absolute) && sha256File(absolute) !== hash.toLowerCase()))) {
        errors.push(label + ": adjacent test hash 不匹配：" + file);
      }
    }
  } catch (error) {
    errors.push(label + ": " + error.message);
  }
}

// A standalone batch check needs the same history check as project validation.
function batchChecks(project, state, errors, git = commitChecks(project), failedAuditHead = null) {
  validateAdjacentHistory(project, state, errors);
  return { git, failedAuditHead };
}

function validateAdjacentBatch(project, round, state, data, errors, policy = parseBaselinePolicy(project).policy,
    { git, failedAuditHead } = batchChecks(project, state, errors)) {
  const batch = round?.adjacent_batch;
  const expectedPaths = roundAdjacentPaths(state, round.round);
  if (!expectedPaths.length) {
    if (batch) errors.push(`round ${round.round}: 批测缺少对应相邻测试登记`);
    return;
  }
  if (!policy?.adjacentCommand && !policy?.adjacentRunners?.size) {
    errors.push(`round ${round.round}: baseline.md 缺少 Adjacent test command`);
    return;
  }
  const evidencePath = adjacentReportPath(project, round.round);
  if (!fs.existsSync(evidencePath)) {
    errors.push(`round ${round.round}: 缺少 adjacent-batch.md`);
    return;
  }
  const parsed = parseJsonSection(fs.readFileSync(evidencePath, "utf8"), "Reviewctl Adjacent Batch Evidence", "Reviewctl Adjacent Batch Evidence");
  errors.push(...parsed.errors.map((error) => `round ${round.round}: ${error}`));
  if (parsed.value && JSON.stringify(parsed.value) !== JSON.stringify(batch)) {
    errors.push(`round ${round.round}: adjacent-batch.md 与 state.json 证据不一致`);
  }
  if (!batch || !["pass", "fail", "inconclusive", "blocked"].includes(batch.status)) {
    errors.push(`round ${round.round}: 相邻测试批测尚未记录`);
    return;
  }
  if (!Array.isArray(batch.test_paths) || JSON.stringify([...batch.test_paths].sort()) !== JSON.stringify(expectedPaths)) {
    errors.push(`round ${round.round}: adjacent_batch.test_paths 必须精确覆盖本轮所有相邻测试`);
  }
  validateBatchFiles(project, state, policy, expectedPaths, batch, "round " + round.round, errors);
  validateTestedCommit(git, batch.tested_commit, batch.tree_hash, `round ${round.round}: adjacent batch`, errors, failedAuditHead);
  const resultErrors = [];
  validateBatchResult(batch, expectedPaths, state, resultErrors);
  errors.push(...resultErrors.map(error => `round ${round.round}: ${error}`));
  if (["pass", "blocked"].includes(batch.status) && round.round === state.current_round && state.current_phase === "round_decision") {
    const head = gitHead(project);
    if (batch.tested_commit !== head) errors.push(`round ${round.round}: 相邻批测已过期，必须在当前 HEAD 重跑`);
  }
  errors.push(...validateAdjacentLog(project, batch, state, round.round));
}

function validateRoundRegression(project, round, errors, { requireCurrentHead = true, baseline = parseBaselinePolicy(project), failedAuditHead = null } = {}) {
  const gate = round?.regression_gate;
  if (!gate) {
    errors.push(`round ${round?.round}: 缺少 progressive full regression gate`);
    return;
  }
  if (!gate.run || !["pass", "fail", "inconclusive"].includes(gate.status)) {
    errors.push(`round ${round.round}: progressive regression gate 证据无效`);
    return;
  }
  if (gate.status === "pass" && gate.run.status !== "pass") errors.push(`round ${round.round}: pass gate 必须对应 status=pass 的 full 运行`);
  if (gate.status === "fail" && gate.run.status !== "fail") errors.push(`round ${round.round}: fail gate 必须对应 status=fail 的 full 运行`);
  if (gate.status === "inconclusive" && !["inconclusive", "not_run"].includes(gate.run.status)) errors.push(`round ${round.round}: inconclusive gate 的 full status 必须是 inconclusive 或 not_run`);
  if (gate.evidence_file) {
    const evidenceErrors = [];
    const evidencePath = resolveEvidencePath(project, gate.evidence_file, evidenceErrors, `round ${round.round} regression evidence`);
    errors.push(...evidenceErrors);
    if (evidencePath && sha256File(evidencePath).toLowerCase() !== String(gate.evidence_sha256 || "").toLowerCase()) {
      errors.push(`round ${round.round}: regression evidence 文件哈希不匹配`);
    }
  } else if (gate.status !== "inconclusive" || gate.evidence_sha256 !== null) {
    errors.push(`round ${round.round}: 只有无运行结果的 inconclusive gate 可省略证据文件`);
  }
  errors.push(...baseline.errors);
  if (!baseline.policy) return;
  if (gate.command !== baseline.policy.fullCommand) errors.push(`round ${round.round}: regression gate 命令必须匹配 baseline full command`);
  if (gate.run.command !== baseline.policy.fullCommand) errors.push(`round ${round.round}: regression gate run.command 必须匹配 baseline full command`);
  if (gate.status !== "inconclusive" && (!isTreeHash(gate.tree_hash) || gate.tree_hash !== gate.run.tree_hash_after || gate.run.tree_hash_before !== gate.tree_hash)) {
    errors.push(`round ${round.round}: regression gate tree hash 不一致`);
  }
  if ((gate.status !== "inconclusive" || gate.run.tested_commit) && gate.run.tested_commit !== gate.tested_commit) errors.push(`round ${round.round}: regression gate tested_commit 不一致`);
  if (gate.status !== "inconclusive" || gate.run.tested_commit) {
    // A recorded failure still documents the original commit after an amend.
    const historicalCommit = gate.status === "fail" && !requireCurrentHead ? gate.tested_commit : failedAuditHead;
    validateTestedCommit(baseline.git ?? commitChecks(project), gate.tested_commit, gate.tree_hash, `round ${round.round}: regression gate`, errors, historicalCommit);
    if (requireCurrentHead && gitHead(project) !== gate.tested_commit) errors.push(`round ${round.round}: regression gate 已过期，必须在当前 HEAD 重跑`);
  }
  if (gate.status === "pass") {
    errors.push(...validateFullRun(project, gate.run, baseline.policy, `round ${round.round} full regression`, gate.tree_hash));
    const log = resolveEvidencePath(project, gate.run.log, errors, "full regression log");
    if (log && sha256File(log) !== gate.log_sha256) errors.push("full regression log hash 不匹配");
    if (!gate.reused_from && sameRunLog(project, gate.run.log, baseline.policy.baselineLog)) {
      errors.push("轮末实跑 full 必须有独立的日志，引用基线运行请使用 --reuse");
    }
    if (gate.reused_from) {
      if (requireCurrentHead) {
        if (sha256File(path.join(project, EVIDENCE, "baseline.md")) !== gate.baseline_sha256) errors.push("baseline 已变更，必须重新运行 full");
      }
    }
  } else if (gate.status === "fail") {
    if (!Number.isSafeInteger(gate.run.exit_status) || gate.run.exit_status === 0) errors.push(`round ${round.round}: fail regression gate 必须记录非零退出码`);
    const logPath = resolveEvidencePath(project, gate.run.log, errors, `round ${round.round} regression log`);
    if (logPath && !hasRunMarkers(logPath, gate.command, gate.run.exit_status)) errors.push(`round ${round.round}: fail regression log 必须记录精确命令和非零退出码`);
    if (logPath && sha256File(logPath).toLowerCase() !== String(gate.log_sha256 || "").toLowerCase()) errors.push(`round ${round.round}: fail regression log hash 不匹配`);
  } else {
    if (!(typeof gate.reason === "string" && gate.reason.trim())) errors.push(`round ${round.round}: inconclusive regression gate 必须说明原因`);
    if (gate.run.log) {
      const logPath = resolveEvidencePath(project, gate.run.log, errors, `round ${round.round} regression log`);
      if (logPath && !hasExactCommand(fs.readFileSync(logPath, "utf8"), gate.command)) errors.push(`round ${round.round}: inconclusive regression log 命令不匹配`);
      if (logPath && gate.log_sha256 && sha256File(logPath).toLowerCase() !== gate.log_sha256.toLowerCase()) errors.push(`round ${round.round}: inconclusive regression log hash 不匹配`);
    }
  }
}

function adjacentTestPaths(state, project) {
  const promoted = new Set();
  for (const promotion of state.adjacent_promotions) {
    if (promotion.invalidated_at) continue;
    // Keep the historical promotion. Select the original whenever its formal
    // replacement cannot be confirmed against both HEAD and the checkout.
    if (!gitFileMatchesHead(project, promotion.formal_test)) continue;
    try {
      if (sha256GitFile(project, "HEAD", promotion.formal_test) === promotion.formal_sha256) promoted.add(promotion.test_path);
    } catch {
      // A file that disappears during planning still needs its original test.
    }
  }
  return state.adjacent_registry.filter((entry) => !promoted.has(entry.test_path)).map((entry) => entry.test_path).sort();
}

function validateFinalAdjacentBatch(project, state, data, errors, attempt = state.final_audit_attempt + 1,
    policy = parseBaselinePolicy(project).policy, { git, failedAuditHead } = batchChecks(project, state, errors), allowBlocked = false) {
  const batches = state.final_audit?.preflight_batches;
  const batch = (Array.isArray(batches) ? batches : []).find((item) => item?.attempt === attempt);
  // Freeze the selection, including an empty plan. A later change to a formal
  // replacement affects the next audit, never a preflight that already ran.
  const started = state.final_audit_attempt === attempt && ["final_audit", "report"].includes(state.current_phase);
  const paths = started ? state.final_audit.started_paths : adjacentTestPaths(state, project);
  const registered = started && new Set(state.adjacent_registry.map(entry => entry.test_path));
  if (!Array.isArray(paths) || (started && paths.some(file => !registered.has(file)))) {
    errors.push("final audit attempt " + attempt + ": 历史批测路径未登记");
    return;
  }
  if (!paths.length) return paths;
  if (!batch) {
    errors.push(`final audit attempt ${attempt}: 缺少终审前全历史相邻测试批测`);
    return;
  }
  const audit = state.final_audit.attempts.find(item => item.attempt === attempt);
  if (batch.round !== (audit?.round ?? state.current_round)) errors.push(`final audit attempt ${attempt}: 必须在当前轮结束后执行聚合批测`);
  const evidencePath = adjacentReportPath(project, batch.round, attempt);
  if (!fs.existsSync(evidencePath)) errors.push(`final audit attempt ${attempt}: 缺少 adjacent-batch.md`);
  else {
    const parsed = parseJsonSection(fs.readFileSync(evidencePath, "utf8"), "Reviewctl Final Adjacent Batch Evidence", "Reviewctl Final Adjacent Batch Evidence");
    errors.push(...parsed.errors);
    if (JSON.stringify(parsed.value) !== JSON.stringify(batch)) errors.push(`final audit attempt ${attempt}: adjacent-batch.md 与 state.json 不一致`);
  }
  if (!Array.isArray(batch.test_paths) || JSON.stringify([...batch.test_paths].sort()) !== JSON.stringify(paths)) {
    errors.push(`final audit attempt ${attempt}: test_paths 必须覆盖所有已完成轮次的相邻测试`);
  }
  validateBatchFiles(project, state, policy, paths, batch, "final audit attempt " + attempt, errors);
  const expected = started ? state.final_audit.started_head : gitHead(project);
  if (batch.tested_commit !== expected) errors.push(started ? "历史聚合批测必须对应当时的审计提交" : `final audit attempt ${attempt}: 聚合批测已过期，tested_commit 必须是当前 HEAD`);
  validateTestedCommit(git, batch.tested_commit, batch.tree_hash, `final audit attempt ${attempt}`, errors, failedAuditHead);
  const resultErrors = [];
  validateBatchResult(batch, paths, state, resultErrors);
  errors.push(...resultErrors.map(error => `final audit attempt ${attempt}: ${error}`));
  errors.push(...validateAdjacentLog(project, batch, state));
  if (batch.status !== "pass" && !(allowBlocked && batch.status === "blocked")) {
    errors.push(`final audit attempt ${attempt}: 全历史相邻测试批测尚未通过（${batch.status}）`);
  }
  return paths;
}

function parseImplementationEvidence(project, filename, expectedTreeHash = null, {
  finding = null,
  baseline = parseBaselinePolicy(project),
  requireRunner = true,
} = {}) {
  const errors = [];
  if (!fs.existsSync(filename)) return { run: null, policy: null, errors: ["缺少 implementation-result.md"] };
  errors.push(...baseline.errors);
  if (!baseline.policy) return { run: null, policy: null, errors };
  const report = fs.readFileSync(filename, "utf8");
  const parsed = parseJsonSection(report, "Reviewctl GREEN Evidence", "Reviewctl GREEN Evidence");
  errors.push(...parsed.errors);
  const evidence = parsed.value;
  const run = evidence?.full_suite || null;
  const fastRun = evidence?.fast_suite || null;
  const focusedRun = evidence?.focused_suite || null;
  const qualityRun = evidence?.quality_checks || null;
  errors.push(...validateQualityRun(project, qualityRun, baseline.policy, "GREEN quality evidence", expectedTreeHash));
  if (baseline.policy.tieringMode === "progressive") {
    if (!["normal", "high"].includes(evidence?.risk_assessment)) errors.push("progressive GREEN evidence 必须记录 risk_assessment=normal|high");
    const requireFull = finding?.reproduced_by === "main-agent" ||
      evidence?.risk_assessment === "high" || ["P0", "P1"].includes(finding?.severity);
    if (run) errors.push(...validateFullRun(project, run, baseline.policy, "GREEN full evidence", expectedTreeHash));
    else if (requireFull) errors.push("P0/P1 或高风险 finding 必须提供 GREEN full_suite");
    else errors.push(...validateFastRun(project, fastRun, baseline.policy, "GREEN fast evidence", expectedTreeHash));
  } else if (baseline.policy.tieringMode === "batched") {
    if (!["normal", "high"].includes(evidence?.risk_assessment)) errors.push("batched GREEN evidence 必须记录 risk_assessment=normal|high");
    const requireFull = finding?.reproduced_by === "main-agent" || evidence?.risk_assessment === "high" ||
      ["P0", "P1"].includes(finding?.severity) || finding?.manual === true;
    if (requireFull) {
      if (run) errors.push(...validateFullRun(project, run, baseline.policy, "GREEN full evidence", expectedTreeHash));
      else errors.push("P0/P1、高风险、主代理复现或手工 finding 必须提供 GREEN full_suite");
    } else {
      if (run) errors.push("普通风险 batched finding 使用 focused_suite 验证 GREEN，full 留给轮末门禁");
      errors.push(...validateFocusedSuite(project, focusedRun, finding, baseline.policy, "GREEN focused evidence", expectedTreeHash,
        { requireRunner }));
    }
    if (evidence?.risk_assessment === "high" && !(typeof evidence.risk_reason === "string" && evidence.risk_reason.trim())) {
      errors.push("batched high risk_assessment 必须填写 risk_reason");
    }
  } else {
    if (run) errors.push(...validateFullRun(project, run, baseline.policy, "GREEN full evidence", expectedTreeHash));
    else errors.push("Reviewctl GREEN Evidence 缺少 full_suite 对象");
  }
  if ([run?.log, fastRun?.log, ...focusedSuiteLogs(focusedRun)]
    .some(log => sameRunLog(project, log, baseline.policy.baselineLog))) {
    errors.push("GREEN 必须使用本次独立运行的日志，不能复用 baseline full");
  }
  return { run, fastRun, focusedRun, qualityRun, evidence, policy: baseline.policy, errors };
}

function validateVerificationEvidence(project, finding, config, filename, expectedHeadTree = null, { historical = false, baseline = parseBaselinePolicy(project) } = {}) {
  const errors = [];
  errors.push(...baseline.errors);
  if (!baseline.policy) return errors;
  if (!fs.existsSync(filename)) return [...errors, "缺少 verification-result.md"];

  const report = fs.readFileSync(filename, "utf8");
  const parsed = parseJsonSection(report, "Reviewctl Verification Evidence", "Reviewctl Verification Evidence");
  errors.push(...parsed.errors);
  const evidence = parsed.value;
  if (!evidence) return errors;
  const git = baseline.git ?? commitChecks(project);
  if (evidence.schema_version !== 1) errors.push("Reviewctl Verification Evidence schema_version 必须为 1");
  if (evidence.verdict !== "pass") errors.push("Reviewctl Verification Evidence verdict 必须为 pass");
  const regression = evidence.regression;
  const verifiedCommit = regression?.scope === "full" ? evidence.full_test_suite?.tested_commit : regression?.tested_commit;
  if (!historical && verifiedCommit !== gitHead(project)) errors.push("验证 tested_commit 必须是当前 HEAD");
  if (historical && finding.commit && !["none", "unavailable"].includes(finding.commit) &&
      (!verifiedCommit || !gitCommitIsAncestor(project, finding.commit, verifiedCommit))) {
    errors.push("历史验证 tested_commit 必须包含 finding 的修复 commit");
  }
  if (!expectedHeadTree) {
    try {
      if (!verifiedCommit) throw new Error("缺少 tested_commit");
      expectedHeadTree = git.tree(verifiedCommit);
    } catch (error) {
      errors.push("无法读取被验证 commit tree：" + error.message);
    }
  }
  if (!regression || !["focused", "impacted", "full"].includes(regression.scope)) {
    errors.push("regression.scope 必须是 focused、impacted 或 full");
  }
  if (!regression || regression.status !== "pass") errors.push("regression.status 必须为 pass");
  if (!regression || typeof regression.command !== "string" || !regression.command.trim()) {
    errors.push("regression.command 不能为空");
  }
  if (regression) {
    if (regression.exit_status !== 0) errors.push("regression.exit_status 必须为数值 0");
    if (/\|\|\s*true|--passWithNoTests/i.test(String(regression.command || ""))) {
      errors.push("regression.command 不得吞掉失败或允许零测试通过");
    }
    if (regression.scope === "impacted") {
      if (regression.command !== baseline.policy.impactedCommand) {
        errors.push("impacted regression.command 必须与 baseline Impacted test command 一致");
      }
      if (regression.dependency_closure !== "transitive_reverse") {
        errors.push("impacted 必须声明已覆盖直接依赖方的传递反向依赖闭包");
      }
      for (const field of ["changed_paths", "impacted_targets"]) {
        const values = regression[field];
        if (!Array.isArray(values) || !values.length || !values.every(value => typeof value === "string" && value.trim())) {
          errors.push(`impacted ${field} 必须是非空字符串列表`);
        }
      }
      if (typeof regression.impact_basis !== "string" || !regression.impact_basis.trim()) errors.push("impacted 缺少 impact_basis");
      if (!isTreeHash(regression.tree_hash_before) || regression.tree_hash_before !== regression.tree_hash_after ||
          regression.tree_hash_after.toLowerCase() !== String(expectedHeadTree || "").toLowerCase()) {
        errors.push("impacted regression tree hash 必须在测试前后稳定并匹配当前 HEAD");
      }
      validateTestedCommit(git, regression.tested_commit, expectedHeadTree, "impacted regression", errors);
      const counts = regression.test_counts;
      if (!counts || !["total", "passed", "failed", "skipped"].every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0) ||
          counts.passed < 1 || counts.failed !== 0 || counts.passed + counts.failed + counts.skipped !== counts.total) {
        errors.push("impacted test_counts 无效或包含失败/零测试，regression.test_counts 须含非负整数 total/passed/failed/skipped");
      }
      const regressionLog = resolveEvidencePath(project, regression.log, errors, "impacted regression log");
      if (regressionLog && !hasRunMarkers(regressionLog, baseline.policy.impactedCommand, 0)) errors.push("impacted regression log 的 COMMAND 与命令不符或缺少唯一的 EXIT_CODE=0");
    }
    if (regression.scope === "focused") {
      const paths = regression.test_paths;
      if (!Array.isArray(paths) || !paths.length || !paths.every(value => typeof value === "string" && value.trim()) ||
          new Set(paths.map(value => process.platform === "win32" ? value.toLowerCase() : value)).size !== paths.length) {
        errors.push("focused test_paths 必须是非空且无重复的相对路径列表");
      } else {
        const normalized = paths.map(value => value.replaceAll(String.fromCharCode(92), "/"));
        const expected = Array.isArray(finding.test_files) ? [...finding.test_files].map(value => value.replaceAll(String.fromCharCode(92), "/")).sort() : [];
        if (normalized.some((value, index) => value !== paths[index] || !isFormalTestFile(value, baseline.policy.layout)) ||
            normalized.slice().sort().join("\n") !== expected.join("\n")) {
          errors.push("focused test_paths 必须且只能包含 finding 已登记的正式回归测试相对路径");
        }
        for (const file of normalized) {
          if (!gitHasRegularFileAtCommit(project, regression.tested_commit, file)) {
            errors.push("focused test path 必须是 tested_commit 中已跟踪的普通测试文件：" + file);
          }
          if (!historical && regression.tested_commit === gitHead(project) && !hasRegularWorkingTest(project, file)) {
            errors.push("focused test path 工作区内容必须与 tested_commit 和 index 一致：" + file);
          }
        }
        const expanded = expandFocusedCommand(baseline.policy.focusedCommand, normalized, errors);
        if (expanded && regression.command !== expanded) errors.push("focused regression.command 必须与 baseline Focused test command 及 test_paths 展开结果一致");
      }
      if (!isTreeHash(regression.tree_hash_before) || regression.tree_hash_before !== regression.tree_hash_after ||
          regression.tree_hash_after.toLowerCase() !== String(expectedHeadTree || "").toLowerCase()) {
        errors.push("focused regression tree hash 必须在测试前后稳定并匹配当前 HEAD");
      }
      validateTestedCommit(git, regression.tested_commit, expectedHeadTree, "focused regression", errors);
      const counts = regression.test_counts;
      if (!counts || !["total", "passed", "failed", "skipped"].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0) ||
          counts.passed < 1 || counts.failed !== 0 || counts.passed + counts.failed + counts.skipped !== counts.total) {
        errors.push("focused test_counts 无效或包含失败/零测试，须含 total/passed/failed/skipped");
      }
      const regressionLog = resolveEvidencePath(project, regression.log, errors, "focused regression log");
      if (regressionLog && !hasRunMarkers(regressionLog, regression.command, 0)) errors.push("focused regression log 的 COMMAND 与命令不符或缺少唯一的 EXIT_CODE=0");
    }
    if (regression.scope === "full" && regression.command !== baseline.policy.fullCommand) {
      errors.push("full regression.command 必须与 baseline Full test command 一致");
    }
  }
  if (!['normal', 'high'].includes(evidence.risk_assessment)) {
    errors.push("risk_assessment 必须是 normal 或 high");
  }
  if (evidence.risk_assessment === "high" && !(typeof evidence.risk_reason === "string" && evidence.risk_reason.trim())) {
    errors.push("high risk_assessment 必须填写 risk_reason");
  }

  const verificationFull = evidence.full_test_suite;
  if (verificationFull) {
    errors.push(...validateFullRun(project, verificationFull, baseline.policy, "verification full evidence (full_test_suite)", expectedHeadTree));
    validateTestedCommit(git, verificationFull.tested_commit, verificationFull.tree_hash_after, "verification full evidence", errors);
    if (regression?.log !== verificationFull.log) errors.push("regression.log 必须与 verification full log 一致");
  }
  if (sameRunLog(project, regression?.log, baseline.policy.baselineLog)) {
    errors.push("verification 必须有独立运行的日志，不能引用 baseline full 日志");
  }
  if (baseline.policy.tieringMode === "full-everywhere" && regression?.scope !== "full") {
    errors.push("full-everywhere 要求 verification regression.scope=full");
  }
  if (regression?.scope === "full") {
    if (!verificationFull || regression.command !== verificationFull.command) {
      errors.push("regression.scope=full 时必须提供同一命令的 verification full evidence (full_test_suite)");
    } else {
      for (const key of ["tested_commit", "tree_hash_before", "tree_hash_after"]) {
        if (key in regression && (typeof regression[key] !== "string" ||
            regression[key].toLowerCase() !== String(verificationFull[key]).toLowerCase())) {
          errors.push(`regression.${key} 必须与 full_test_suite 一致`);
        }
      }
      if ("test_counts" in regression && ["total", "passed", "failed", "skipped"].some(
        key => regression.test_counts?.[key] !== verificationFull.test_counts?.[key])) {
        errors.push("regression.test_counts 必须与 full_test_suite 一致");
      }
    }
  }
  if (verificationFull && regression?.scope !== "full") {
    errors.push("提供 verification full evidence 时 regression.scope 必须为 full");
  }

  const mainVerification = finding.verified_by === "main-agent";
  let verificationHighRisk = finding.manual === true || finding.reproduced_by === "main-agent" ||
    mainVerification || evidence.risk_assessment === "high";
  if (finding.implementation_status === "fixed") {
    if (!finding.commit || finding.commit === "none") errors.push("fixed finding 缺少修复 commit，无法核对 GREEN tree");
    else {
      try {
        const fixTree = git.tree(finding.commit);
        const implementationPath = path.join(path.dirname(filename), "implementation-result.md");
        const impl = parseImplementationEvidence(project, implementationPath, fixTree, { finding, baseline });
        errors.push(...impl.errors);
        if ([impl.run?.log, impl.fastRun?.log, ...focusedSuiteLogs(impl.focusedRun)]
          .some(log => sameRunLog(project, regression?.log, log))) {
          errors.push("verification 必须有独立运行的日志，不能引用实现者的 GREEN 日志");
        }
        const implementationHighRisk = finding.manual === true || finding.reproduced_by === "main-agent" ||
          impl.evidence?.risk_assessment === "high";
        verificationHighRisk ||= impl.evidence?.risk_assessment === "high";
        const canDeferImplementationFull = ["progressive", "batched"].includes(baseline.policy.tieringMode) &&
          ["P2", "P3"].includes(finding.severity) && !implementationHighRisk && !verificationHighRisk;
        if (canDeferImplementationFull && !impl.run) {
          // The verifier may be assigned after commit. Pre-commit risks are checked by parseImplementationEvidence.
          const greenStatus = baseline.policy.tieringMode === "batched"
            ? evidence.implementation_focused_suite_status === "pass"
            : evidence.implementation_fast_suite_status === "pass";
          if (evidence.implementation_full_suite_status !== "not_run" || !greenStatus) {
            const field = baseline.policy.tieringMode === "batched" ? "implementation_focused_suite_status" : "implementation_fast_suite_status";
            errors.push(`延后 GREEN full 至轮末时必须记录 implementation_full_suite_status=not_run 和 ${field}=pass`);
          }
        } else if (evidence.implementation_full_suite_status !== "pass") errors.push("implementation_full_suite_status 必须为 pass");
      } catch (error) {
        errors.push(`无法核对修复 commit 的 GREEN 证据：${error.message}`);
      }
    }
  }

  const severityRequiresFull = ["P0", "P1"].includes(finding.severity) || verificationHighRisk;
  const tieringRequiresFull = baseline.policy.tieringMode === "full-everywhere" ||
    (baseline.policy.tieringMode === "batched" && finding.implementation_status === "already_fixed");
  if (mainVerification && regression?.scope !== "full") errors.push("主代理验证必须运行 full");
  const canFocusVerification = ["progressive", "batched"].includes(baseline.policy.tieringMode) &&
    ["P2", "P3"].includes(finding.severity) && evidence.risk_assessment === "normal" &&
    !finding.manual && !verificationHighRisk && !mainVerification && finding.implementation_status === "fixed";
  if (regression?.scope === "focused" &&
      !canFocusVerification) {
    errors.push("focused 仅适用于 progressive/batched 模式下由独立代理验证的普通风险 P2/P3 fixed 自动化 finding；手工、高风险或主代理验证须运行 full");
  }
  if (baseline.policy.tieringMode === "batched" && canFocusVerification && regression?.scope !== "focused") {
    errors.push("batched 普通风险 fixed finding 必须运行其正式测试路径的 focused 回归；轮末 full 和相邻测试另行批测");
  }

  if (finding.implementation_status === "already_fixed" && !verificationFull) {
    const fullRequired = severityRequiresFull || tieringRequiresFull;
    const mainAgentFullRequired = fullRequired || mainVerification;
    const exception = evidence.already_fixed_baseline_exception;
    let validException = false;
    if (!fullRequired && exception && finding.commit && finding.commit !== "none" &&
        baseline.policy.baselineResult === "pass" && config?.baseline_head) {
      validException = gitCommitIsAncestor(project, finding.commit, config.baseline_head);
    }
    if (mainAgentFullRequired) {
      errors.push("P0/P1、高风险、full-everywhere 或 batched already_fixed finding 必须由验证阶段重跑 full");
    } else if (validException) {
      if (exception.baseline_head_ancestor !== true || exception.baseline_full_pass !== true) {
        errors.push("already_fixed baseline exception 必须记录 ancestry 与 baseline full pass 两项事实");
      }
    } else {
      errors.push("already_fixed 默认必须运行 verification full；仅普通风险的 baseline ancestor finding 可例外");
    }
  } else if (finding.implementation_status === "fixed") {
    if ((severityRequiresFull || tieringRequiresFull || mainVerification) && !verificationFull) {
      errors.push("P0/P1、高风险、full-everywhere 或 batched already_fixed finding 必须由验证阶段重跑 full");
    }
  }

  if ((finding.implementation_status === "fixed" || finding.implementation_status === "already_fixed") &&
      evidence.verdict !== "pass") errors.push("只有完整证据满足条件时才能记录 pass");
  return errors;
}

module.exports = {
  parseBaselinePolicy,
  readLayout,
  resolveEvidencePath,
  parseJsonSection,
  parseImplementationEvidence,
  validateFullRun,
  validateQualityRun,
  validateFastRun,
  validateFocusedSuite,
  expandFocusedCommand,
  validateBatchPendingEvidence,
  batchResolutionReceipt,
  batchGatesReady,
  validateBatchResolution,
  usesRoundFullGate,
  validateVerificationEvidence,
  validateAdjacentBatch,
  validateRoundRegression,
  validateFinalAdjacentBatch,
  adjacentTestPaths,
  validateAdjacentPaths,
  expandAdjacentCommand,
  adjacentGroups,
  roundAdjacentPaths,
  hasExactCommand,
  hasRunMarkers,
  sameEvidenceFile,
  sameRunLog,
  findingLogs,
  validateFindingLogs,
  validateBatchResult,
  validateBatchPlan,
  batchRuns,
  validateAdjacentLog,
  validateAdjacentHistory,
  batchChecks,
  adjacentReportPath,
  adjacentReportText,
  adjacentArchives,
  isAdjacentReportName,
  validateAdjacentPromotions,
  sha256File,
  sha256GitFile,
  gitTree,
  gitCommitIsAncestor,
  commitChecks,
  indexTree,
  safeIndexTree,
};
