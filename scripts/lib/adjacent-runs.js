const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { randomBytes } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { issueReceipt, verifiedDigest } = require("./run-receipts");
const { EVIDENCE, gitHead, roundEntry } = require("./state");
const { checkAdjacentFiles, checkDirectory, projectClean } = require("./test-layout");
const policy = require("./test-policy");

function gitDir(project) {
  return execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: project, encoding: "utf8" }).trim();
}

function snapshot(project, paths) {
  const tested_commit = gitHead(project);
  return {
    tested_commit,
    tree_hash: policy.gitTree(project, tested_commit),
    test_hashes: Object.fromEntries(paths.map(file => [file, policy.sha256File(path.resolve(project, file))])),
  };
}

// Keep one invocation, exit status and immutable log per runner. Counts come
// from the operator's inspection of each framework's output, never file count.
function executePlan(project, state, baseline, plan, out, shell, runLogged) {
  const { scope, test_paths: paths, groups } = plan;
  if (!paths.length) throw new Error("相邻计划为空，无需运行");
  const relative = path.relative(project, path.resolve(project, out)).replace(/\\/g, "/");
  if (!relative.startsWith(EVIDENCE + "/") || relative.split("/").some(part => !part || part === ".." || part.includes(":"))) {
    throw new Error("--out 必须是 .review-evidence/ 下的新目录");
  }
  checkDirectory(project, relative);
  const dir = path.join(project, relative);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  const before = snapshot(project, paths);
  const id = randomBytes(16).toString("hex");
  const gate_revision = roundEntry(state, state.current_round)?.gate_revision ?? 0;
  const runs = [];
  const check = () => {
    checkAdjacentFiles(project, paths, baseline.layout);
    if (!projectClean(project, baseline.layout) || !isDeepStrictEqual(before, snapshot(project, paths))) {
      throw new Error("相邻批测要求干净的工作区、相同的 HEAD 和未变的测试文件，核对后另选新目录重跑");
    }
  };
  check();
  let interruption;
  try {
    for (const group of groups) {
      const log = relative + "/group-" + (runs.length + 1) + ".log";
      const exit_status = runLogged({ project, command: group.command, log, shell }, [], id);
      runs.push({ ...group, exit_status, log, log_sha256: policy.sha256File(path.join(project, log)) });
      check();
    }
  } catch (error) {
    if (!runs.length) throw error;
    // A failed post-check invalidates a pass, even for the last group. Keep
    // completed logs so an earlier test failure can still reach adjudication.
    interruption = error.message;
  }
  const manifest = { id, scope, gate_revision, round: state.current_round, attempt: scope === "all" ? state.final_audit_attempt + 1 : null,
    ...before, runs, interruption };
  fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  issueReceipt(gitDir(project), manifest.id, path.join(dir, "runs.json"));
  console.log("RUNS=" + relative + "/runs.json");
  if (interruption) throw new Error("批测中断，已保存有退出码的分组。如有测试失败，恢复原快照后按 fail 登记并说明原因。" + interruption);
  process.exitCode = runs.find(run => run.exit_status !== 0)?.exit_status ?? 0;
}

function readRuns(project, filename, counts, scope, round, attempt, current) {
  const errors = [];
  const file = policy.resolveEvidencePath(project, filename, errors, "--runs");
  if (!file) throw new Error(errors.join("; "));
  let result;
  try { result = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { throw new Error("--runs 无法读取原始 JSON 清单：" + error.message); }
  if (!verifiedDigest(gitDir(project), result?.id, file)) {
    throw new Error("--runs 无对应工作树的运行回执或内容已变更，请用 run-adjacent 生成原始清单");
  }
  if (result?.scope !== scope || result.round !== round.round || result.attempt !== attempt ||
      !Object.entries(current).every(([key, value]) => isDeepStrictEqual(result[key], value))) {
    throw new Error("--runs 的范围、轮次、attempt、HEAD、tree 或测试哈希已不匹配，须重跑");
  }
  if (result.gate_revision !== (round.gate_revision ?? 0)) {
    throw new Error("清单早于上次未通过的门禁，完成裁决或恢复环境后请在新目录重跑 run-adjacent");
  }
  const pairs = counts.split(",");
  if (!Array.isArray(result.runs) || pairs.length !== result.runs.length || pairs.some(pair => !/^\d+\/\d+$/.test(pair))) {
    throw new Error("--counts 须按 runs 顺序为每组填写测试总数/失败数，例如 35/0,4/0,4/0");
  }
  const runs = result.runs.map(({ command, test_paths, log, log_sha256, exit_status }, i) => {
    const [test_count, failed_count] = pairs[i].split("/").map(Number);
    return { command, test_paths, log, log_sha256, exit_status, test_count, failed_count };
  });
  return { runs, batch_id: result.id, ...(result.interruption && { interruption: result.interruption }) };
}

module.exports = { snapshot, executePlan, readRuns };
