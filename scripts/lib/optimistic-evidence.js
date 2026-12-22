const fs = require("node:fs");
const path = require("node:path");
const { EVIDENCE } = require("./state");
const { sha256File } = require("./test-policy");

// info/exclude and repository config are shared by linked worktrees. Only
// create an ignore file inside a new, candidate-local evidence directory.
const IGNORE = EVIDENCE + "/.gitignore";
const CONTENTS = "*\n";
function installIgnore(worktree) {
  const dir = path.join(worktree, EVIDENCE);
  if (fs.existsSync(dir)) return false;
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(worktree, IGNORE), CONTENTS, { flag: "wx" });
  return true;
}

function isOriginalIgnore(worktree, file) {
  return file === IGNORE && fs.lstatSync(path.join(worktree, file)).isFile() &&
    fs.readFileSync(path.join(worktree, file), "utf8") === CONTENTS;
}

function archivedAttempts(previous) {
  const history = previous?.archived_attempts || [];
  // Unregistered attempts and legacy candidates have no trusted digest to carry over.
  if (previous?.log_sha256 === undefined) return history;
  const { attempt, quality_status, log_sha256 } = previous;
  return [...history, { attempt, quality_status, log_sha256 }];
}

function checkAttempt(project, entry, record) {
  const logs = record.quality_status === "not_applicable" ? ["test"] : ["test", "quality"];
  const errors = [];
  if (!Array.isArray(record.log_sha256) || record.log_sha256.length !== logs.length) {
    return [entry.finding_id + " 候选预检归档哈希数量与日志不符"];
  }
  for (const [i, name] of logs.entries()) {
    const file = `${EVIDENCE}/optimistic/${entry.finding_id}/attempt-${record.attempt}/${name}.log`;
    const absolute = path.join(project, file);
    if ((record === entry && entry[name + "_log"] !== file) || !fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile() ||
        sha256File(absolute) !== record.log_sha256[i]) {
      errors.push("候选预检归档缺失或与登记时不一致：" + file);
    }
  }
  return errors;
}

function archiveErrors(project, entry) {
  const { archived_attempts: history = [] } = entry;
  if (!Array.isArray(history)) return [entry.finding_id + " 候选预检归档 archived_attempts 必须是数组"];
  const errors = [];
  let last = 0;
  for (const record of history) {
    if (!Number.isSafeInteger(record?.attempt) || record.attempt <= last || record.attempt >= entry.attempt ||
        !["pass", "not_applicable"].includes(record.quality_status)) {
      errors.push(entry.finding_id + " 候选预检归档的历史 attempt 或质量状态非法");
      continue;
    }
    last = record.attempt;
    errors.push(...checkAttempt(project, entry, record));
  }
  if (entry.log_sha256 !== undefined) errors.push(...checkAttempt(project, entry, entry));
  return errors;
}

module.exports = { installIgnore, isOriginalIgnore, archivedAttempts, archiveErrors };
