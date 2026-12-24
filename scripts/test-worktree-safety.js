const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { findUntrackedDirectoryLinks } = require("./lib/test-layout");

test("worktree cleanup scan finds directory junctions without walking or changing their targets", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-worktree-safety-"));
  const worktree = path.join(root, "worktree");
  const external = path.join(root, "external");
  const link = path.join(worktree, "node_modules");
  fs.mkdirSync(worktree);
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "keep.txt"), "preserve\n");
  try {
    fs.symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(findUntrackedDirectoryLinks(worktree, worktree), ["node_modules"]);
    assert.equal(fs.readFileSync(path.join(external, "keep.txt"), "utf8"), "preserve\n");
  } finally {
    if (fs.existsSync(link)) {
      try { fs.rmdirSync(link); } catch { fs.unlinkSync(link); }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
