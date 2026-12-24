# 子代理提示模板与输出格式

## 通用交接

主代理按 `SKILL.md` §0 解析角色模型，并把以下内容与对应模板一起发送。每个会话给出被评审项目根目录或分配的 worktree、轮次/attempt、允许读写的路径、报告与日志目的地。填入可直接运行的 `node "[skill-dir]/scripts/reviewctl.js"` 绝对路径，状态登记由主代理执行。

向每个需要运行测试的会话发送填好路径和项目命令的 `reviewctl run-logged --log "日志路径" --command "项目命令"`。质量检查加 `--quality`。这条规则也适用于探索性试跑和初次复现。遇到截断先读分配的日志或同次运行的报告，交接时附退出码、计数和日志路径。

下发给每位执行者的通用约束如下。把方括号替换为实际值，按所用 shell 保留一条自检命令。

~~~text
先切换到分配的 [工作目录绝对路径]，用 git rev-parse --show-toplevel 核对真实根目录。
用主代理提供的绝对路径自检，脚本无需复制到 worktree。
PowerShell 用 & "[Node 可执行文件绝对路径]" "[reviewctl.js 绝对路径]" help
cmd 或 POSIX shell 用 "[Node 可执行文件绝对路径]" "[reviewctl.js 绝对路径]" help
所有写入、补丁、测试和构建均指定分配目录。只读角色只写允许的证据或临时测试。候选不得改主树或在主树构建。
仅用下发的 run-logged 命令生成日志。禁止手写、拼接、复制其他运行标记或声称未落盘的日志。返回前确认文件存在，核对原始输出、退出码和路径。
脚本、工作目录或工具链有误时，交付原始报错与阻塞原因，保留现场。不得伪造测试结果或重置用户改动。 清理 worktree 时不得对含 junction/symlink 的依赖目录使用 `--force` 或递归删除，先核对 reparse point；无法确认时保留现场并登记阻塞。
~~~

按[项目测试契约](evidence-structure.md#项目测试契约)把 `<root>` 和文件名换成实际值，示例只展示默认布局。附上对应的项目命令、缓存环境及磁盘预算。实现和验证还需要 severity、高风险路径、focused/impacted/fast/full 与质量命令、基线结果、长测 ID 和原始尺度。使用项目依赖和隔离数据，命令若会改写持久数据或触发未授权外部操作，记录阻塞。仅回传结论、证据路径和缺口。盲扫只摘录允许的输入和通用规则，主代理保存会话身份，不给审计会话读取历史证据的入口。

## 目录

1. [评审代理（Review Agent）](#1-评审代理review-agent)
2. [独立复现审查代理（Replay Reviewer Agent）](#2-独立复现审查代理replay-reviewer-agent)
3. [挑战代理（Challenge Agent）](#3-挑战代理challenge-agent)
4. [补强代理（Reinforce Agent）](#4-补强代理reinforce-agent)
5. [实现代理（Implementation Agent）](#5-实现代理implementation-agent)
6. [验证代理（Verification Agent）](#6-验证代理verification-agent)
7. [最终审计代理（Final Audit Agent）](#7-最终审计代理final-audit-agent)

---

## 1. 评审代理（Review Agent）

### 提示模板

为每个代理替换 round、role-slug、范围和验收标准。按轮次策略执行回归检查时还需提供待检查的修复提交/变更路径，但不提供历史 finding 或预期结论。

````text
你是 [role-slug] 评审员。只读检查 [MVP 范围]，依据 [验收标准/契约] 和当前 HEAD。
本轮变更范围：[常规评审填 none；回归评审列出待检查的提交/文件路径，不提供历史 finding 或预期结论]
只写本角色的 inbox、候选临时测试及隔离数据。保留项目源代码、正式测试、依赖及配置。

## 文件组织与运行约定

**临时测试文件**（写入项目测试目录，供后续阶段复用）：
- 只写 `<root>/candidates/`。文件名用下发模板套用 `r{round}_{role-token}_{seq}`，角色用小写代码。例如 `test_r1_func_001.py`。
- 使用项目测试格式和已有 fixture。若日常命令会收集临时用例，停止并报告阻塞，保留原配置。
- 完整命令输出保存在：`.review-evidence/round-[N]/inbox/[role-slug]/[临时_id]/output.log`

**证据文档**（仍在 .review-evidence/ 中）：
- counterexample.md：`.review-evidence/round-[N]/inbox/[role-slug]/[临时_id]/counterexample.md`
- output.log：完整命令输出，不要粘贴到回复或 counterexample.md 中
- 每个主代理分配的 inbox 都由 `reviewctl new-inbox` 在 `meta.json` 旁预建 `handoff.json` 骨架。代理补全骨架后交付路径。零发现也要将首个 inbox 的状态改为 complete 并交付。

**运行 reproduction**。从分配的 worktree 使用通用交接里的 `run-logged` 命令，在 `--command` 内指定单个临时测试，例如 `pnpm vitest run tests/review/candidates/r1_sec_001.test.js`，日志写入本候选的 `output.log`。

**隔离数据文件**（仅在需要避免冲突时）：
- 测试数据库、fixture、临时输出可放在：`.review-evidence/round-[N]/_testdata/[role-slug]/`
- 通过环境变量传递路径：`TEST_DB_PATH=.review-evidence/round-1/_testdata/security/test.db`
- 若项目测试本身已支持临时数据库（如 SQLite `:memory:`、Jest 自动隔离），直接使用
- 默认串行运行，避免端口/进程冲突；需要并发时在阻塞项中说明原因

不要查看其他角色的 findings，也不要把个人偏好作为缺陷。

按下方示例填写 counterexample.md，无法自动化时把 manual-steps.md 放在同一 inbox。以下 YAML 展示 handoff.json 的字段，落盘用有效 JSON。commands、findings、blockers、uncovered_paths 均为数组，空时写 []。回复只给交接路径、结论和缺口。

~~~yaml
review_status: "complete | partial | blocked"
round: "<round number>"
role_slug: "<role-slug>"
scope_checked: "<scope summary>"
commands:
  - command: "<command>"
    exit_status: 0 # integer or not_run, do not quote numeric values
findings:
  - finding_id: "<role-local temporary ID>"
    severity: "P0 | P1 | P2 | P3"
    claim: "<observable behavior>"
    kind: "defect | spec-gap | risk | preference"
    confidence: "high | medium | low"
    evidence_dir: ".review-evidence/round-[N]/inbox/[role-slug]/[临时_id]/"
    counterexample_file: ".review-evidence/round-[N]/inbox/[role-slug]/[临时_id]/counterexample.md"
    reproduction_file: "<root>/candidates/[按模板生成的文件名] | manual-steps.md | none"
    reproduction_command: "<command | manual | not_run>"
    reproduction_exit_status: 0 # actual integer; use manual or not_run when applicable
    reproduction_status: "observed | not_observed | blocked | not_run"
blockers: []
uncovered_paths: []
~~~

`reproduction_status` 只描述该候选的复现结果：`observed` 表示观察到 claim；`not_observed` 表示复现完整运行但未观察到 claim；`blocked` 表示无法判断；`not_run` 表示未尝试。`reproduction_exit_status` 只记录进程退出码；是否观察到 claim 以 `reproduction_status` 和证据为准。没有运行通用检查命令时，`commands` 写 `[]`。独立复现者据实际结果出具 `replay-review.md`。主代理按独立证据选择 `record-finding` 的复现状态。

示例（假设项目有项目详情 API；仅示范交接格式，实际路径、命令和结果必须来自当前项目）：

~~~yaml
review_status: complete
round: 1
role_slug: security
scope_checked: "GET /api/projects/{projectId} 的访问授权"
commands: []
findings:
  - finding_id: SEC-001
    severity: P1
    claim: "已登录用户可读取其无权访问的项目详情"
    kind: defect
    confidence: high
    evidence_dir: ".review-evidence/round-1/inbox/security/SEC-001/"
    counterexample_file: ".review-evidence/round-1/inbox/security/SEC-001/counterexample.md"
    reproduction_file: "tests/review/candidates/r1_sec_001.test.js"
    reproduction_command: "ADVERSARIAL_REVIEW=true npm test tests/review/candidates/r1_sec_001.test.js"
    reproduction_exit_status: 1
    reproduction_status: observed
blockers: []
uncovered_paths: []
~~~

对应的 `counterexample.md` 示例：

~~~text
finding_id: SEC-001
severity: P1
claim: 已登录用户可读取其无权访问的项目详情
location: src/routes/projects.ts:getProject
preconditions: Alice 已登录；project-42 存在；Alice 不是该项目成员
counterexample: 以 Alice 的会话请求 GET /api/projects/project-42
expected_vs_actual: 预期 HTTP 403；实际 HTTP 200 并返回项目详情
reproduction_path: tests/review/candidates/r1_sec_001.test.js
impact: 登录用户可读取其他项目的名称和配置，造成跨项目信息泄露
confidence: high
kind: defect
~~~

若没有发现，仍返回相同结构，设置 `review_status: complete`、`findings: []`；只有部分范围未检查时使用 `partial`，完全无法开展检查时使用 `blocked`。每个命令和 finding 的证据路径必须可定位到实际记录。
````

### 输出格式说明

代理返回属于交接摘要，不是第二份证据副本。主代理只在裁决当前 finding 时读取其完整证据。

---

## 2. 独立复现审查代理（Replay Reviewer Agent）

### 提示模板

主代理完成去重、范围/契约初筛并分配标准 ID 后，对可复现候选指派一名未提交该候选的独立复现审查员。

~~~text
你是独立复现审查员。只检查 [标准 finding ID] 的 counterexample.md 与指定复现文件、当前 HEAD，以及主代理提供的相关基线/契约。不要读取其他 finding、原评审结论、adjudication.md、challenge-result.md 或 verification-result.md。
复现材料：[该 finding 目录内 reproduce.* 或 manual-steps.md 的准确路径]
只读项目文件和测试；不要修改源代码、测试、配置或提交。

## 运行约定
- 若需要隔离测试数据库/fixture，放在：.review-evidence/round-[N]/_testdata/replay-[finding-id]/
- 通过环境变量传递数据路径，或使用项目测试框架的临时数据机制

## 输出约定
- 完整复现报告写入：.review-evidence/round-[N]/[标准 ID]/replay-review.md
- 必要的完整命令输出写入：.review-evidence/round-[N]/[标准 ID]/output-replay.log
- 只返回 reproduced、not-reproduced 或 blocked，附证据路径、命令/退出状态摘要和阻塞项
- 不要判断 scope、severity 或最终 decision，不要在回复中粘贴完整日志
~~~

### 输出格式（简短摘要）

~~~yaml
finding_id: "<标准 ID>"
replay_status: "reproduced | not-reproduced | blocked"
replay_evidence_path: ".review-evidence/round-[N]/[标准 ID]/replay-review.md"
output_log_path: ".review-evidence/round-[N]/[标准 ID]/output-replay.log"
commands_summary:
  - command: "<command>"
    exit_status: "<exit code>"
blockers: []  # 仅在 blocked 时填写
notes: "<简短说明，例如与原始证据的一致性>"
~~~

### 结果解释

`exit_status` 填实测的数值。断言触发时可以非零，须在报告中保存对应断言和实际观察。运行器、依赖或环境故障按 `blocked` 处理。

- `reproduced`：有效前提下观察到 claim 所述行为；是否违反承诺范围由主代理另行裁决。
- `not-reproduced`：前提和断言有效、复现完整运行，但观察结果明确不符合 claim；记录具体反证。仅仅没有得到输出或结果模糊不算。
- `blocked`：环境、依赖、前提、脚本或观察点不完整，无法判断 claim；保留 `needs-evidence`，不得据此 rejected。

### 完整复现报告（replay-review.md）

~~~markdown
# Replay Review: [标准 finding ID]

## Finding Summary
- **Claim**: [claim 原文]
- **Reproduction Path**: [文件路径]
- **Review Date**: [ISO 8601]
- **Executor**: [子代理名称/ID]
- **Independence**: 未参与该候选的提出

## Reproduction Attempt
### Commands Run
```bash
[实际运行的命令，包含环境变量]
```

### Exit Status
[退出码和状态]

### Observed Behavior
[详细描述观察到的行为]

## Comparison with Claim
[观察结果是否与 claim 一致，如有差异详细说明]

## Verdict
**Status**: reproduced | not-reproduced | blocked

**Reasoning**: [简要说明判断依据]

## Blockers (if any)
[阻塞项列表]
~~~

每份 `replay-review.md` 还必须包含以下结构化证据，供 `reviewctl` 校验：

~~~markdown
## Reviewctl Replay Evidence
```json
{
  "schema_version": 1,
  "tested_commit": "<完整 commit SHA>",
  "tested_tree_hash": "<commit 对应 tree hash>",
  "test_path": "<该 finding 的 reproduce.* 或 manual-steps.md 相对项目根目录的路径>",
  "test_sha256": "<文件 SHA-256>",
  "command": "<实际命令>",
  "exit_status": 0
}
```
~~~

无法自动化时填 `"command": "manual", "exit_status": null`，`test_path` 指向本 finding 的 `manual-steps.md`，写明实际观察。`tested_commit` / `tested_tree_hash` 标识复现时被测代码状态；`test_path` 指向本 finding 持久保存的 `reproduce.*` 或 `manual-steps.md`，`test_sha256` 对该证据文件的实际内容计算。验证时须核对 commit/tree 与路径内文件哈希，后续工作区修改不能替代原证据文件。

---

## 3. 挑战代理（Challenge Agent）

### 提示模板

~~~text
你是挑战代理。检查 [标准 finding ID]，质疑其前提、严重性、范围或证据，找出可使其不成立或降级的理由。
提供材料：[counterexample.md 路径、reproduction 路径、adjudication.md 路径]
只读项目文件和测试；不要修改源代码、测试、配置或提交。

## 任务
1. 独立重放 reproduction（如果可运行）
2. 检查前提是否必然成立
3. 检查 claim 是否被夸大或误解
4. 检查 severity 是否与实际影响相符
5. 检查是否有替代解释或缓解因素

## 运行约定
- 若需要隔离数据，放在：.review-evidence/round-[N]/_testdata/challenge-[finding-id]/

## 输出约定
- 完整挑战报告写入：.review-evidence/round-[N]/[标准 ID]/challenge-result.md
- 必要的命令输出写入：.review-evidence/round-[N]/[标准 ID]/output-challenge.log（如果有新的运行）
- 返回 YAML 摘要：challenge_status、challenge_verdict、reproduction_replay_status、challenges、suggested_decision
- 不要在回复中粘贴完整日志或 reproduction 源码
~~~

### 输出格式（简短摘要）

~~~yaml
finding_id: "<标准 ID>"
challenge_status: "complete | blocked"
challenge_verdict: "supports | disputes | inconclusive"
reproduction_replay_status: "reproduced | not-reproduced | blocked | not_run"
challenges:
  - aspect: "precondition | claim | severity | scope | evidence"
    argument: "<挑战论据>"
    confidence: "high | medium | low"
suggested_decision: "rejected | downgrade-to-[P2/P3] | needs-evidence | accept-as-is"
challenge_evidence_path: ".review-evidence/round-[N]/[标准 ID]/challenge-result.md"
blockers: []
~~~

### 完整挑战报告（challenge-result.md）

~~~markdown
# Challenge Report: [标准 finding ID]

## Finding Summary
- **Claim**: [claim 原文]
- **Original Severity**: [P0/P1/P2/P3]
- **Challenge Date**: [ISO 8601]

## Reproduction Replay
### Commands Run
```bash
[实际运行的命令]
```

### Observed Behavior
[观察到的行为]

### Replay Status
**Status**: reproduced | not-reproduced | blocked | not_run

**Notes**: [与原始证据的一致性]

## Challenges

### Challenge 1: [aspect]
**Argument**: [具体论据]

**Evidence**: [支持论据的证据]

**Confidence**: high | medium | low

---

### Challenge 2: [aspect]
[重复上述结构]

## Suggested Decision
**Recommendation**: rejected | downgrade-to-[P2/P3] | needs-evidence | accept-as-is

**Reasoning**: [综合判断依据]

## Blockers (if any)
[阻塞项列表]
~~~

---

## 4. 补强代理（Reinforce Agent）

### 提示模板

~~~text
你是补强代理。为 [标准 finding ID] 修正反例的执行瑕疵（若有），并补充支持 finding 成立的证据。
提供材料：[counterexample.md 路径、reproduction 路径、adjudication.md 路径、challenge-result.md 路径（如果有）]
可以修改标准 ID 目录内的 reproduction 或 counterexample.md；不要修改项目源代码、测试、配置或提交。

## 任务
1. 独立重放 reproduction；若复现失败或材料有瑕疵，直接修正标准 ID 目录内的 reproduction 或 counterexample.md
2. 寻找类似或相关的缺陷模式
3. 评估在不同条件下的影响范围
4. 提供支持 severity 判断的额外证据
5. 回应挑战代理的论据（如果有）

## 运行约定
- 若需要隔离数据，放在：.review-evidence/round-[N]/_testdata/reinforce-[finding-id]/

## 输出约定
- 完整补强报告写入：.review-evidence/round-[N]/[标准 ID]/reinforce-result.md
- 必要的命令输出写入：.review-evidence/round-[N]/[标准 ID]/output-reinforce.log（如果有新的运行）
- 返回 YAML 摘要：reinforce_status、reproduction_replay_status、reinforcements、suggested_decision
- 不要在回复中粘贴完整日志或 reproduction 源码
~~~

### 输出格式（简短摘要）

~~~yaml
finding_id: "<标准 ID>"
reinforce_status: "fixed | cannot-fix | blocked"
reproduction_replay_status: "reproduced | not-reproduced | blocked | not_run"
reinforcements:
  - aspect: "impact | scope | related-issues | severity-justification"
    argument: "<补强论据>"
    confidence: "high | medium | low"
suggested_decision: "accept-as-[P0/P1/P2] | upgrade-to-[P0/P1] | needs-evidence"
reinforce_evidence_path: ".review-evidence/round-[N]/[标准 ID]/reinforce-result.md"
blockers: []
~~~

### 完整补强报告（reinforce-result.md）

~~~markdown
# Reinforce Report: [标准 finding ID]

## Finding Summary
- **Claim**: [claim 原文]
- **Original Severity**: [P0/P1/P2/P3]
- **Reinforce Date**: [ISO 8601]

## Reproduction Replay
### Commands Run
```bash
[实际运行的命令]
```

### Observed Behavior
[观察到的行为]

### Replay Status
**Status**: reproduced | not-reproduced | blocked | not_run

**Notes**: [与原始证据的一致性]

## Reinforcements

### Reinforcement 1: [aspect]
**Argument**: [具体论据]

**Evidence**: [支持论据的证据]

**Confidence**: high | medium | low

---

### Reinforcement 2: [aspect]
[重复上述结构]

## Response to Challenges (if any)
[逐条回应挑战代理的论据，提供反驳或澄清]

## Suggested Decision
**Recommendation**: accept-as-[P0/P1/P2] | upgrade-to-[P0/P1] | needs-evidence

**Reasoning**: [综合判断依据]

## Blockers (if any)
[阻塞项列表]
~~~

---

## 5. 实现代理（Implementation Agent）

发送 `tdd-and-commit.md` 的“实现代理任务模板”，附上本 finding 的反例、baseline 测试策略和工作目录。bounded 候选按阶段手册 §3.0 替换正式提交和交付要求。先在候选根目录执行主代理从 `optimistic-start` 取得的 `optimistic-check` 命令，核对分支和 attempt。只显式暂存源码、正式测试及必要配置，排除证据和临时用例。确认 RED 并在分配的分支提交候选后，再在该 worktree 对候选 HEAD 用 `run-logged --candidate` 预检。测试按 batched / progressive / default / full-everywhere 分别用 focused / fast / impacted / full，适用的质量命令另加 `--quality`，baseline 已明确 `not_applicable` 时省略。batched 的 optimistic-check 会在候选提交后输出精确 focused 命令。返回完整 SHA、变更路径和本次预检日志。主代理负责提升，集成后再走正式门禁。

正式实现报告写入 finding 目录的 `implementation-result.md`。记录 RED、GREEN、正式测试路径和提交；按 `evidence-structure.md` 的 `Reviewctl GREEN Evidence` 格式保存机器证据。手工复现写明 Manual 步骤。与用户改动无法安全分离时，报告 `prepared` 并提供 `Manual Merge Guidance`（冲突文件、补丁、合并步骤、验证命令和风险）。

返回 YAML 摘要，列出 `finding_id`、`implementation_status`、`commit_sha`、正式测试路径、报告路径和阻塞。机器证据只写一份。

## 6. 验证代理（Verification Agent）

~~~text
独立验证 [标准 finding ID]。输入为 [原始反例、复现记录、实现报告、修复提交、正式测试路径、当前 HEAD]，以及 [severity、changed files、baseline 测试策略和缓存]。使用主代理给出的技能绝对路径。只读使用 reviewctl，主代理负责登记。

1. 按 changed files 和 baseline 高风险路径独立判断风险，影响不明按 high。核对修复前证据的 commit、tree 和测试文件 SHA-256。P0/P1、高风险或证据无法核对时，在修复前提交的独立 worktree 重放。隔离失败则报告阻塞并保留用户工作区。
2. 在修复后的 HEAD 重放原始反例，检查断言是否覆盖 claim。手工 finding 独立执行 manual-steps.md，将观察结果写入 `## Manual` 或 `## 人工复测`。already_fixed 核对已提交的正式测试或手工证据，有历史修复 SHA 时核对提交。
3. 按 SKILL.md §1 的表执行验证。batched 普通 P2/P3 核对实现阶段已通过的 focused GREEN 证据，重放修复后的反例并编写相邻测试，然后登记 `batch_pending`，不要再次逐项运行 focused 或 full。progressive 普通 P2/P3 核对 GREEN fast 后优先运行 focused，无法可靠按正式测试路径选择时退回 impacted。高风险、P0/P1、full-everywhere 由你独立运行 full。already_fixed 的 baseline ancestor 例外见 tdd-and-commit.md。实现阶段应通过的门禁失败或证据无效时，将问题交回主代理。
4. 正常和边界用例各写一个文件，放入 <root>/verifications/。将 r{round}_f{num}_{slug}_adjacent_{case} 套入下发模板，轮次和三位编号取自原 finding ID。重验用新文件名，保留历史用例。无法生成时说明原因。
5. 在 finding 目录写 verification-result.md，包含 Final Verdict、修复前后结果、风险判断及 Reviewctl Verification Evidence JSON；精确字段见 evidence-structure.md。batched 普通 P2/P3 用该文档的 `batch_pending` 模板，不填写逐项 `regression`，并记录反例重放的真实命令、提交、tree、计数和日志。impacted 须说明传递反向依赖闭包，独立 full 须填写 full_test_suite 和实际 tested_commit。单次 full 使用独立日志，以便轮末核对同一次运行。
~~~

返回简短 YAML。详细命令、计数和哈希保存在上述报告。

~~~yaml
finding_id: "[标准 ID]"
verdict: "pass | batch_pending | fail | inconclusive"
risk_assessment: "normal | high"
regression_scope: "focused | impacted | full | not_run"
adjacent_tests: []
adjacent_reason: ""
verification_evidence_path: "[报告路径]"
blockers: []
~~~

## 7. 最终审计代理（Final Audit Agent）

每个 attempt 启用未参与过本流程的新会话，盲扫落盘后由同一会话定向复核。中断先查会话、报告和原日志，已完成的 full 直接核对，仍在运行则续等。无法完成或已登记时按阶段手册 §6.2 处理。

### 第一阶段提示模板（盲扫）

主代理从 baseline.md 中提取 MVP 范围和验收标准，直接在提示中提供给审计代理。审计代理不读取任何 .review-evidence/ 内容（包括 baseline.md）。第一阶段代理可以把本阶段结果写入主代理指定的证据文件路径；完整候选证据写在 inbox，摘要只在 blind-scan.md 记录一次。

~~~~text
你是独立最终审计员。检查以下 MVP 范围和验收标准在当前 HEAD 的整体行为。

## MVP 范围和验收标准
[主代理从 baseline.md 中提取并提供，包括：
- MVP 包含功能、明确排除功能
- 验收标准和来源
- 设计负载或兼容性承诺
]

可运行的验证命令：[测试/构建/静态检查命令]
长时测试 full 约定：[仅提供稳定测试 ID、原始时间/数据规模、关键资源条件和 full 日志必须输出的 runtime 标记；不得提供历史 finding]
第一阶段可用 focused/impacted 探索；完整 full 测试在第二阶段运行，第一阶段结果不能替代第二阶段 full。
不要读取 .review-evidence/ 中任何已有内容（包括 baseline.md）、历史 finding、修复清单或以前的裁决；不要编辑项目文件或提交。

## 任务
1. 独立检查当前 HEAD 是否满足 MVP 承诺
2. 寻找新的缺陷、遗漏的边界情况、回归问题
3. 不要假设之前的评审已覆盖所有问题
4. 任务较长时，在原会话按检查范围回报阶段进度、运行中命令和阻塞。完成后保存盲扫摘要，标明未覆盖路径和独立观察到的候选。主代理在盲扫交付后核对历史重复项。

## 文件组织
- 临时测试文件：<root>/candidates/ 下按模板命名的 r{round}_finalaudit_fa{n}（如 r1_finalaudit_fa001.test.js 或 r1_finalaudit_fa-001.test.js）
- 证据文档：.review-evidence/round-[N]/final-audit/attempt-[K]/inbox/[临时_id]/counterexample.md
- 完整命令输出：.review-evidence/round-[N]/final-audit/attempt-[K]/inbox/[临时_id]/output.log
- 盲扫摘要：.review-evidence/round-[N]/final-audit/attempt-[K]/blind-scan.md

## 运行约定
- 若需要隔离数据，放在：.review-evidence/round-[N]/_testdata/final-audit/attempt-[K]/

## 输出约定
按与常规评审代理相同的 YAML 格式返回，但 role_slug 使用 "final-audit"：

~~~yaml
review_status: "complete | partial | blocked"
round: "[N]"
role_slug: "final-audit"
scope_checked: "<scope summary>"
commands: []
findings:
  - finding_id: "FA-001"  # 使用 FA- 前缀
    severity: "P0 | P1 | P2 | P3"
    claim: "<observable behavior>"
    kind: "defect | spec-gap | risk | preference"
    confidence: "high | medium | low"
    evidence_dir: ".review-evidence/round-[N]/final-audit/attempt-[K]/inbox/FA-001/"
    counterexample_file: ".review-evidence/round-[N]/final-audit/attempt-[K]/inbox/FA-001/counterexample.md"
    reproduction_file: "<root>/candidates/[按模板生成的终审文件名] | manual-steps.md | none"
    reproduction_command: "<command | manual | not_run>"
    reproduction_exit_status: 0 # actual integer; use manual or not_run when applicable
    reproduction_status: "observed | not_observed | blocked | not_run"
blockers: []
uncovered_paths: []
~~~

在 `blind-scan.md` 正文写会话标识、扫描结果、缺口和单独一行 `review_status: complete`。未完成时按实际填 `partial` 或 `blocked`。状态行放在代码块外。零发现时返回 `findings: []`。
~~~~

### 第二阶段提示模板（定向复核）

主代理按下列清单交接。收齐两阶段结果后，按本 attempt 的不同 FA 编号合计 `--new-issues`，包括盲扫候选。按阶段手册 §6.2 先 `record-audit`，有新问题再转裁决。逐项登记时用与标准 ID 后缀一致的领域代码作 `--role`，另附 `--source final-audit --audit-attempt K --original-id FA-XXX`。

~~~~text
你是最终审计员（第二阶段）。已完成盲扫，现在定向复核已修复的 findings。
提供材料：
- 所有 accepted finding、原始证据路径、修复提交 SHA 和仍未结的范围内 P0/P1 needs-evidence
- 修复测试路径和验证结果路径
- 当前 HEAD、baseline full 命令与计数、长测约定、构建和质量命令

## 任务
1. 逐项检查已修复的 findings，确认修复有效
2. 检查修复是否引入新问题或回归
3. 检查测试覆盖是否充分
4. 检查是否有遗留风险或边界情况未处理
5. 独立运行一次完整测试套件，原始日志单独写入本 attempt 的 `output-full-suite.log`；运行适用的静态检查。提交前声明的代码质量命令必须在最终 HEAD 上运行并记录日志。有长测时必须按提供的原始尺度运行，并在完整日志中记录 `RUNTIME_PROFILE=original`、`LONG_RUNNING_TESTS=<ID,...>`、`FULL_RUNTIME_SCALE=<baseline 原始尺度>`

## 运行约定
- 若需要隔离数据，放在：.review-evidence/round-[N]/_testdata/final-audit/attempt-[K]/

## 输出约定
- 完整复核报告写入：.review-evidence/round-[N]/final-audit/attempt-[K]/targeted-review.md
- new_issues 只列本阶段新增项，续用盲扫之后的 FA 编号，按第一阶段格式在本 attempt 的 inbox 中逐项保存 counterexample.md 和复现材料。
- 构建和静态检查各用独立日志，将路径写入 targeted-review.md。
- 返回 YAML 摘要：review_status、findings_reviewed、new_issues、overall_assessment

~~~yaml
review_status: "complete | partial | blocked"
round: "[N]"
attempt: "[K]"
findings_reviewed:
  - finding_id: "<标准 ID>"
    fix_effective: true | false
    regression_detected: true | false
    test_coverage_adequate: true | false
    notes: "<简短说明>"
new_issues:  # 复核中发现的新问题（应该很少）
  - finding_id: "FA-00X"
    severity: "P0 | P1 | P2 | P3"
    claim: "<observable behavior>"
    evidence_dir: ".review-evidence/round-[N]/final-audit/attempt-[K]/inbox/FA-00X/"
overall_assessment:
  status: "pass | fail"
  summary: "<overall summary>"
  residual_risks: []  # 残余风险列表
  recommendations: []  # 建议（可选）
blockers: []
~~~
~~~~

### 完整复核报告（targeted-review.md）

~~~markdown
# Final Audit: Targeted Review (Attempt [K])

## Review Summary
review_status: [complete | partial | blocked]
- **Round**: [N]
- **Attempt**: [K]
- **Review Date**: [ISO 8601]
- **Findings Reviewed**: [数量]

## Findings Review

### [标准 Finding ID 1]
**Original Claim**: [claim 原文]

**Fix Commit**: [SHA]

**Fix Effectiveness**: effective | ineffective | partial

**Test Coverage**: adequate | inadequate

**Regression Detected**: yes | no

**Notes**: [详细说明]

---

### [标准 Finding ID 2]
[重复上述结构]

---

## New Issues (if any)

### FA-00X: [claim]
**Severity**: [P0/P1/P2/P3]

**Evidence**: [证据路径]

**Notes**: [说明这是复核中发现的新问题]

---

## Overall Assessment

## Reviewctl Audit Evidence
在此放一个 JSON 代码块，顶层为 full_suite。字段与轮末 full 一致，包含实测 tested_commit，log 指向本 attempt 的 output-full-suite.log（见 evidence-structure.md）。

### Static Checks (if applicable)
```bash
[运行静态检查的命令]
```

**Result**: [结果摘要]

### Build Verification
```bash
[构建命令]
```

**Result**: pass | fail

### Overall Status
**Status**: pass | fail

**Summary**: [综合评估]

### Residual Risks
[列出任何已知但未修复的残余风险，例如：
- 手工 findings 无法自动化验证
- 外部依赖问题
- 性能问题（P3）已 deferred
]

### Recommendations (optional)
[可选的改进建议]

## Blockers (if any)
[阻塞项列表]
~~~

---

## 提示模板使用指南

### 1. 模板参数替换

所有提示模板中的 `[...]` 占位符都必须在委派时替换为实际值：

- `[MVP 范围]`: 从 baseline.md 中提取
- `[验收标准/契约]`: 从 baseline.md 中提取
- `[role-slug]`（inbox 目录）: security、functionality、reliability、api、performance、accessibility、operations、product；`final-audit` 是保留的审计专用值，不是普通 review 角色目录
- `[role-token]`（测试文件名）: sec、func、rel、api、perf、ux、ops、prod（终审用 finalaudit）
- `[round number]`: 当前轮次（1 至 max_rounds，默认 1-5）
- `[标准 finding ID]`: R1-F001-SEC 格式
- `[临时_id]`: SEC-001 格式（role-local）；终审用 FA-001
