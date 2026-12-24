const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { EVIDENCE, FINDING_ID, ROLES } = require("./state");

const DEFAULT_ROOT = "tests/review";
const DEFAULT_LAYOUT = { root: DEFAULT_ROOT, patterns: ["default"] };
// Camel-case suffixes require an uppercase T: contest.js and latest.ts are source files.
const DEFAULT_NAMES = /(?:[._](?:test|spec)|Tests?)\.[A-Za-z0-9]+$/;
const PREFIX_NAMES = /^(?:test|spec)_(.+)\.[a-z0-9]+$/i;
const KINDS = ["candidates", "reproductions", "verifications"];
const SAFE_PART = /^(?!\.{1,2}$)(?!.*\.$)[A-Za-z0-9_.-]+$/;
const RESERVED = new Set([".git", EVIDENCE]);

function parseLayout(root, names, errors) {
  const parts = root.split("/");
  if (/^-/.test(root) || parts.some(part => !SAFE_PART.test(part) || RESERVED.has(part.toLowerCase()))) {
    errors.push("Review test root 必须是项目内专用相对目录，使用字母、数字、点、下划线、连字符和 /");
    return DEFAULT_LAYOUT;
  }
  const patterns = names.split(",").map(item => item.trim());
  if (patterns.some(item => item !== "default" && !/^(?!-)[A-Za-z0-9_.-]*\{name\}[A-Za-z0-9_.-]*\.[A-Za-z0-9]+$/.test(item))) {
    errors.push("Test file patterns 应为 default 或逗号分隔的文件名模板，如 test_{name}.py, {name}Tests.cs");
    return DEFAULT_LAYOUT;
  }
  return { root, patterns };
}

// Match the project envelope first. The review ID inside it stays mandatory.
function* testNames(file, layout) {
  for (const pattern of layout.patterns) {
    if (pattern === "default") {
      const suffix = file.match(DEFAULT_NAMES);
      if (/\.rs$/i.test(file) && file.length > 3) yield file.slice(0, -3);
      if (suffix && suffix.index) yield file.slice(0, suffix.index);
      const prefix = file.match(PREFIX_NAMES);
      if (prefix) yield prefix[1];
    } else {
      const [left, right] = pattern.split("{name}");
      if (file.startsWith(left) && file.endsWith(right) && file.length > left.length + right.length) {
        yield file.slice(left.length, -right.length);
      }
    }
  }
}

const CANDIDATE = new RegExp("^r(\\d+)_(" + Object.keys(ROLES).join("|") + "|finalaudit)_([a-z0-9][a-z0-9_-]*)$", "i");
const REPRODUCTION = /^r(\d+)_f(\d{3})_[a-z0-9][a-z0-9_-]*$/i;
const ADJACENT = /^r(\d+)_f(\d{3})_[a-z0-9][a-z0-9_-]*_adjacent(?:[_-][a-z0-9]+)*$/i;

function matches(name, layout, rule, round, number) {
  for (const stem of testNames(name, layout)) {
    const m = stem.match(rule);
    if (m && (round == null || (m[1] === String(round) && m[2].toLowerCase() === number))) return true;
  }
  return false;
}

function isCandidateTestFile(name, layout = DEFAULT_LAYOUT, round, role) {
  return matches(name, layout, CANDIDATE, round, role?.toLowerCase());
}

function isReproductionTestFile(name, layout = DEFAULT_LAYOUT, round, number) {
  return matches(name, layout, REPRODUCTION, round, number);
}

function isAdjacentTestFile(name, layout = DEFAULT_LAYOUT, id) {
  const m = id?.match(FINDING_ID);
  return (!id || Boolean(m)) && matches(name, layout, ADJACENT, m?.[1], m?.[2]);
}

function isReviewArtifact(file, layout = DEFAULT_LAYOUT) {
  const normalized = file.replace(/\\/g, "/").toLowerCase();
  return [EVIDENCE, layout.root.toLowerCase()].some(dir => normalized === dir || normalized.startsWith(dir + "/"));
}

function isFormalTestFile(name, layout = DEFAULT_LAYOUT) {
  const file = String(name).replace(/\\/g, "/");
  if (path.win32.isAbsolute(file) || file.includes(":") || file.split("/").some(part =>
    !part || part === "." || part === ".." || part.toLowerCase() === ".git") || isReviewArtifact(file, layout)) return false;
  return !testNames(path.posix.basename(file), layout).next().done;
}

// An extension-only rule can describe tests embedded in the production source.
function canContainInlineTests(file, layout = DEFAULT_LAYOUT) {
  const name = path.posix.basename(file);
  if (DEFAULT_NAMES.test(name) || PREFIX_NAMES.test(name)) return false;
  return layout.patterns.some(pattern => pattern === "default" ? /\.rs$/i.test(name) :
    /^\{name\}\.[A-Za-z0-9]+$/.test(pattern) && name.endsWith(pattern.slice(6)));
}

function checkDirectory(project, dir) {
  let current = project;
  for (const part of dir.split("/")) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(dir + " 必须是项目内的普通目录，不能经过链接");
  }
}

function checkLayout(project, layout) {
  for (const kind of KINDS) checkDirectory(project, layout.root + "/" + kind);
  const tracked = execFileSync("git", ["--literal-pathspecs", "ls-files", "-z", "--", layout.root], { cwd: project });
  if (tracked.length) throw new Error("Review test root 包含已跟踪文件，请另选空的专用目录：" + layout.root);
}

// Git status can miss local edits. ls-files -v uses lowercase for assume-unchanged
// and S/s for skip-worktree. Read the index without changing either flag.
function checkIndex(project, paths = [], removing = false) {
  const index = execFileSync("git", ["--no-optional-locks", "ls-files", "-v", "--stage", "-z", "--", ...paths], {
    cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const hidden = /(?:^|\0)[a-zS] [^\t\0]+\t([^\0]+)/.exec(index)?.[1];
  if (hidden) throw new Error(`存在 assume-unchanged 或 skip-worktree 标记，无法确认 ${JSON.stringify(hidden)} 的内容，请保留本地改动并使用干净的完整检出`);
  // Git status misses local files inside uninitialized submodules, even with --ignored.
  for (const [, file] of index.matchAll(/(?:^|\0). 160000 [^\t\0]+\t([^\0]+)/g)) {
    const dir = path.join(project, file);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || (stat.isDirectory() && !fs.readdirSync(dir).length)) continue;
    if (removing || !stat.isDirectory() || !fs.existsSync(path.join(dir, ".git"))) {
      throw new Error("gitlink 路径有本地内容，请保留现场并核对 " + JSON.stringify(file));
    }
  }
}

// Outside evidence, only ignore untracked review files in the three dedicated directories.
function projectClean(project, layout) {
  checkLayout(project, layout);
  const paths = [".", ":(exclude)" + EVIDENCE];
  checkIndex(project, paths);
  const status = execFileSync("git", ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all",
    "--ignore-submodules=none", "--", ...paths], { cwd: project, encoding: "utf8" });
  return status.split("\0").every(line => !line || (line.startsWith("?? ") &&
    KINDS.some(kind => line.slice(3).startsWith(layout.root + "/" + kind + "/"))));
}

function validateAdjacentPaths(paths, layout = DEFAULT_LAYOUT) {
  if (!Array.isArray(paths) || paths.some(file => typeof file !== "string" || !file.startsWith(layout.root + "/verifications/") ||
      !file.split("/").every(part => SAFE_PART.test(part)))) {
    throw new Error("相邻测试必须是 " + layout.root + "/verifications/ 内的规范相对路径");
  }
  if (new Set(paths.map(file => process.platform === "win32" ? file.toLowerCase() : file)).size !== paths.length) throw new Error("相邻测试路径不得重复");
}

function checkAdjacentFiles(project, paths, layout = DEFAULT_LAYOUT, allowMissing = false) {
  validateAdjacentPaths(paths, layout);
  const dir = layout.root + "/verifications";
  checkDirectory(project, dir);
  for (const file of paths) {
    if (path.posix.dirname(file) !== dir) throw new Error("相邻测试必须直接放在 " + dir + "：" + file);
    const entry = fs.lstatSync(path.join(project, file), { throwIfNoEntry: false });
    if (entry ? !entry.isFile() : !allowMissing) throw new Error("adjacent test 不存在或不是普通文件：" + file);
  }
}

function findUntrackedDirectoryLinks(project, root) {
  const found = [];
  const pending = [path.resolve(root)];
  const worktree = path.resolve(root);
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const absolute = path.join(directory, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        let directoryTarget = false;
        try { directoryTarget = fs.statSync(absolute).isDirectory(); } catch { /* a dangling link cannot expose a directory tree */ }
        if (!directoryTarget) continue;
        const relative = path.relative(worktree, absolute).replace(/\\/g, "/");
        let tracked = false;
        try {
          execFileSync("git", ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative], {
            cwd: worktree, stdio: "ignore",
          });
          tracked = true;
        } catch { /* untracked and ignored links are the unsafe cleanup case */ }
        if (!tracked) found.push(relative);
      } else if (stat.isDirectory()) {
        pending.push(absolute);
      }
    }
  }
  return found.sort();
}

module.exports = {
  DEFAULT_ROOT, DEFAULT_LAYOUT, parseLayout, checkDirectory, checkLayout, checkIndex, projectClean, isReviewArtifact, canContainInlineTests,
  isCandidateTestFile, isReproductionTestFile, isAdjacentTestFile, isFormalTestFile, validateAdjacentPaths, checkAdjacentFiles,
  findUntrackedDirectoryLinks,
};
