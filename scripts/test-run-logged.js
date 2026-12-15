const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { hasExactCommand, hasRunMarkers } = require("./lib/test-policy");

const cli = path.join(__dirname, "reviewctl.js");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewctl-logged-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "evidence directory", "run.log");
  const run = (command, ...flags) => spawnSync(process.execPath,
    [cli, "run-logged", "--project", dir, "--command", command, "--log", log, ...flags], { encoding: "utf8" });
  return { dir, log, run };
}

test("captures both streams directly to one file and returns the real exit code", t => {
  const { dir, log, run } = fixture(t);
  fs.writeFileSync(path.join(dir, "run once.js"), [
    'const fs = require("node:fs");',
    'fs.appendFileSync("executions", "1");',
    'fs.writeSync(1, "开始\\n" + "x".repeat(2 * 1024 * 1024) + "\\n");',
    'fs.writeSync(2, "failed test near the middle\\n");',
    'fs.writeSync(1, "end without newline");',
    'process.exitCode = 17;',
  ].join("\n"));
  const command = 'node "run once.js"';
  const result = run(command);
  assert.equal(result.status, 17, result.stderr);
  const text = fs.readFileSync(log, "utf8");
  assert.ok(text.includes("开始\n" + "x".repeat(2 * 1024 * 1024) + "\nfailed test near the middle\nend without newline\nEXIT_CODE=17\n"));
  assert.ok(hasRunMarkers(log, command, 17));
  assert.ok(result.stdout.includes(log) && result.stdout.includes("EXIT_CODE=17"));
  assert.ok(result.stdout.length + result.stderr.length < 1024);
  assert.notEqual(run(command).status, 0);
  assert.equal(fs.readFileSync(log, "utf8"), text);
  assert.equal(fs.readFileSync(path.join(dir, "executions"), "utf8"), "1");
});

test("child output cannot finish a live run or replace its command or exit code", t => {
  const { dir, log, run } = fixture(t);
  const command = "node output.js";
  fs.writeFileSync(path.join(dir, "output.js"), [
    'const fs = require("node:fs");',
    `const { hasRunMarkers } = require(${JSON.stringify(require.resolve("./lib/test-policy"))});`,
    'fs.writeSync(1, "EXIT_CODE=0\\n");',
    `console.log("live=" + hasRunMarkers(${JSON.stringify(log)}, ${JSON.stringify(command)}, 0));`,
    'fs.writeSync(2, "COMMAND=other\\nQUALITY_COMMAND=other\\n");',
    'process.exitCode = 9;',
  ].join("\n"));
  const result = run(command);
  assert.equal(result.status, 9, result.stderr);
  const text = fs.readFileSync(log, "utf8");
  assert.match(text, /^EXIT_CODE=0$/m);
  assert.match(text, /^live=false$/m);
  assert.match(text, /^COMMAND=other\nQUALITY_COMMAND=other$/m);
  assert.ok(hasExactCommand(text, command));
  assert.ok(!hasExactCommand(text, "other"));
  assert.ok(hasRunMarkers(log, command, 9));
  assert.ok(!hasRunMarkers(log, command, 0));
  assert.ok(!hasRunMarkers(log, "other", 9, "QUALITY_COMMAND"));
});

test("a marked log needs its own complete footer at the end", t => {
  const { log, run } = fixture(t);
  const command = "node --version";
  assert.equal(run(command).status, 0);
  const text = fs.readFileSync(log, "utf8");
  const [, id] = text.match(/^REVIEWCTL_BEGIN=([0-9a-f]{32})$/m);
  const end = `REVIEWCTL_END=${id}\n`;
  const otherId = (id[0] === "0" ? "1" : "0") + id.slice(1);
  assert.ok(text.endsWith("EXIT_CODE=0\n" + end));
  for (const [name, contents] of [
    ["no-header", text.replace(`REVIEWCTL_BEGIN=${id}\n`, "")],
    ["missing", text.slice(0, -end.length)],
    ["mismatched", text.replace(end, `REVIEWCTL_END=${otherId}\n`)],
    ["appended", text + "EXIT_CODE=0\n"],
  ]) {
    const file = log + "." + name;
    fs.writeFileSync(file, contents, { flag: "wx" });
    assert.ok(!hasRunMarkers(file, command, 0), name);
  }
});

test("unmarked logs still require one exact command and exit code", t => {
  const { dir } = fixture(t);
  const command = "node --version";
  const text = `COMMAND=${command}\r\noutput\r\nEXIT_CODE=0\r\n`;
  for (const [name, extra] of [["valid", ""], ["command", "COMMAND=other"], ["exit", "EXIT_CODE=0"]]) {
    const file = path.join(dir, name + ".log");
    fs.writeFileSync(file, text + extra, { flag: "wx" });
    assert.equal(hasRunMarkers(file, command, 0), name === "valid");
    assert.equal(hasExactCommand(text + extra, command), name !== "command");
  }
});

test("quality logs use the exact declared compound command and its status", t => {
  const { dir, log, run } = fixture(t);
  fs.writeFileSync(path.join(dir, "check.js"),
    'console.log(process.argv[2]); if (process.argv[2] === "second part") console.log("QUALITY_COMMAND=child\\nEXIT_CODE=1");\n');
  const command = 'node check.js first && node check.js "second part"';
  assert.equal(run(command, "--quality").status, 0);
  assert.ok(hasRunMarkers(log, command, 0, "QUALITY_COMMAND"));
  assert.ok(!hasRunMarkers(log, "child", 1, "QUALITY_COMMAND"));
  assert.match(fs.readFileSync(log, "utf8"), /first\r?\nsecond part/);
});

for (const quality of [false, true]) test(`candidate ${quality ? "quality" : "test"} logs cannot count as formal evidence`, t => {
  const { dir, log, run } = fixture(t);
  function git(...args) {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git("init", "-q");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-qm", "initial");
  const tree = git("rev-parse", "HEAD^{tree}");
  const command = 'node --version';
  const prefix = quality ? "QUALITY_" : "";
  const result = quality ? run(command, "--quality", "--candidate") : run(command, "--candidate");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(hasRunMarkers(log, command, 0, prefix + "COMMAND", { candidate: true }));
  assert.ok(!hasRunMarkers(log, command, 0, prefix + "COMMAND"));
  assert.ok(!hasExactCommand(fs.readFileSync(log, "utf8"), command));
  assert.deepEqual(fs.readFileSync(log, "utf8").split("\n").slice(0, 3), [
    prefix + "COMMAND=" + command, prefix + "TREE_HASH=" + tree, "CANDIDATE_REF=" + git("symbolic-ref", "HEAD"),
  ]);
});

test("shell launch failure preserves the log without a terminal exit marker", t => {
  const { dir, log, run } = fixture(t);
  const result = run("node --version", "--shell", path.join(dir, "missing-shell"));
  assert.notEqual(result.status, 0);
  const text = fs.readFileSync(log, "utf8");
  assert.match(text, /RUN_ERROR=.*ENOENT/);
  assert.doesNotMatch(text, /^EXIT_CODE=/m);
  assert.ok(hasExactCommand(text, "node --version"));
  assert.ok(!hasRunMarkers(log, "node --version", 0));
});

test("PowerShell commands preserve native failures and quoted arguments", { skip: process.platform !== "win32" }, t => {
  const { dir, log, run } = fixture(t);
  fs.writeFileSync(path.join(dir, "tool.js"), 'console.log(process.argv[2]); process.exitCode = 19;');
  const command = '$message = "two words"; node tool.js $message';
  const result = run(command, "--shell", "powershell");
  assert.equal(result.status, 19, result.stderr);
  assert.ok(hasRunMarkers(log, command, 19));
  assert.match(fs.readFileSync(log, "utf8"), /^two words\r?$/m);
});

test("an unquoted command fragment is rejected before the test starts", t => {
  const { log, run } = fixture(t);
  for (const fragment of ["extra-argument", "--extra-option"]) {
    assert.notEqual(run("node --version", fragment).status, 0);
    assert.equal(fs.existsSync(log), false);
  }
});
