const path = require("node:path");
const { validateAdjacentPaths } = require("./test-layout");

// Leave room for cmd.exe's wrapper. Keep the plan identical on every OS.
const MAX_COMMAND_LENGTH = 7600;
const PLACEHOLDER = /\{test_(?:paths|stems)\}$/;

const CARGO = /^(?:cargo(?:\.exe)?|"[^"]*[\\/]cargo(?:\.exe)?"|\S+[\\/]cargo(?:\.exe)?)\s+(?:\+\S+\s+)?test\b/i;

// Baselines can specify a default, explicit suffixes only, or both. Never
// inherit a flag from another runner (e.g. Cargo's --test into Vitest).
function parseAdjacentRunners(scope, policy, errors) {
  const runners = new Map();
  for (const line of scope.split("\n")) {
    if (!/^\s*-\s*Adjacent (test command|selector flag)\b/i.test(line)) continue;
    const match = /^\s*-\s*Adjacent (test command|selector flag)(?:\s+(\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*))?\s*:\s*(.*?)\s*$/i.exec(line);
    if (!match) {
      errors.push("baseline.md 相邻命令或选项格式错误，例如 - Adjacent test command .spec.ts: npx vitest run {test_paths}");
      continue;
    }
    const suffix = match[2] || "";
    const key = match[1].toLowerCase() === "test command" ? "adjacentCommand" : "selectorFlag";
    if (!runners.has(suffix)) runners.set(suffix, {});
    const runner = runners.get(suffix);
    if (Object.hasOwn(runner, key)) errors.push("baseline.md 重复定义 Adjacent " + match[1] + " " + suffix);
    runner[key] = match[3].replace(/^`|`$/g, "");
  }
  if (runners.size > 1 && !runners.get("")?.adjacentCommand && !runners.get("")?.selectorFlag) runners.delete("");
  if (!runners.size) errors.push("baseline.md 缺少 Adjacent test command");
  for (const [suffix, { adjacentCommand: template = "", selectorFlag }] of runners) {
    const placeholders = template.match(/\{[^{}]*\}/g) || [];
    if (!template || template === policy.fullCommand || placeholders.length !== 1 ||
        !/\S[ \t]+\{test_(?:paths|stems)\}$/.test(template) || /[|;&<>`*?\0\r\n]|(?:^|\s)#|--passWithNoTests/i.test(template) ||
        template.replace(/\\/g, "/").toLowerCase().includes(policy.layout.root.toLowerCase() + "/verifications")) {
      errors.push(`Adjacent test command ${suffix} 必须独立配置，以唯一的 {test_paths} 或 {test_stems} 结尾，不能扫描目录或吞掉失败`);
    }
    if (selectorFlag && !/^--?[a-z][a-z0-9-]*$/i.test(selectorFlag)) {
      errors.push(`Adjacent selector flag ${suffix} 必须是单个选项，如 --test`);
    }
    if (CARGO.test(template) && (/\s--test(?:\s|=)/.test(template) || selectorFlag !== "--test" || placeholders[0] !== "{test_stems}")) {
      errors.push("cargo test --test 接受目标名，请用 cargo test {test_stems} 和 Adjacent selector flag: --test，或使用项目适配脚本");
    }
  }
  return runners;
}

function selectorArguments(policy, paths) {
  const stems = policy.adjacentCommand.endsWith("{test_stems}");
  const selectors = paths.map(file => stems ? path.posix.parse(file).name : file);
  if (CARGO.test(policy.adjacentCommand) && paths.some((file, i) => !/\.rs$/i.test(file) || selectors[i].includes("."))) {
    throw new Error("cargo test 只能选择已注册的 Rust 目标，请按后缀配置 Adjacent test command 或使用项目适配脚本");
  }
  if (selectors.some(value => !value || value.startsWith("-"))) throw new Error("相邻测试选择器不得为空或以 - 开头");
  if (new Set(selectors).size !== selectors.length) throw new Error("相邻测试选择器重复，请使用 {test_paths} 及项目适配脚本");
  return selectors.map(value => policy.selectorFlag ? policy.selectorFlag + " " + value : value);
}

function expandAdjacentCommand(policy, paths) {
  validateAdjacentPaths(paths, policy.layout);
  return policy.adjacentCommand.replace(PLACEHOLDER, selectorArguments(policy, paths).join(" "));
}

function adjacentGroups(policy, paths, { chunk = true } = {}) {
  validateAdjacentPaths(paths, policy.layout);
  const runners = policy.adjacentRunners || new Map([["", policy]]);
  const suffixes = [...runners.keys()].sort((a, b) => b.length - a.length);
  const groups = new Map();
  for (const file of paths) {
    const suffix = suffixes.find(key => file.endsWith(key));
    if (suffix === undefined) throw new Error(`未配置匹配 ${file} 的 Adjacent test command，请补充对应后缀`);
    const runner = runners.get(suffix);
    // Combine identical templates so colliding stems cannot hide across groups.
    const key = JSON.stringify([runner.adjacentCommand, runner.selectorFlag || ""]);
    if (!groups.has(key)) groups.set(key, { runner, files: [] });
    groups.get(key).files.push(file);
  }
  const result = [];
  const limit = chunk ? MAX_COMMAND_LENGTH : Infinity;
  for (const { runner, files } of groups.values()) {
    // Check stem collisions across the entire runner before splitting it.
    const args = selectorArguments(runner, files);
    const prefix = runner.adjacentCommand.replace(PLACEHOLDER, "");
    let group;
    for (const [i, arg] of args.entries()) {
      if (prefix.length + arg.length > limit) {
        throw new Error(`单个相邻测试命令已超过 ${limit} 字符，请缩短命令或使用项目适配脚本：${files[i]}`);
      }
      if (!group || group.command.length + 1 + arg.length > limit) {
        group = { command: prefix + arg, test_paths: [] };
        result.push(group);
      } else {
        group.command += " " + arg;
      }
      group.test_paths.push(files[i]);
    }
  }
  return result;
}

module.exports = { parseAdjacentRunners, adjacentGroups, expandAdjacentCommand };
