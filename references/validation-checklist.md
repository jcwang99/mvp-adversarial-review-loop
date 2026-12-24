# reviewctl 校验清单

从被评审项目的 Git 根目录调用本次技能的 `scripts/reviewctl.js`。先读 `status --json` 的 `current_phase`、`active_finding`、`next_action` 和本次结果。`validate` 在 stderr 逐项列错。可能截断时使用 `validate --json > <新的临时文件>`，读取 `errors`、`warnings` 和 `coverage`。校验有错仍返回非零。不要改写 state、findings 或生成报告来消除报错。

## 按阶段登记

| 当前阶段 | 进入下一阶段前 |
|---|---|
| baseline | `init --max-rounds N --user-confirmed [--clean-rounds K]`。完成 baseline 与 full。progressive 保存 `baseline-full.json` 以备轮末复用。 |
| review | 每个 `new-inbox` 返回目录交付 `handoff.json`，零发现用 `findings: []`。3–6 个角色，至少 3 个实际检查。直接 `advance --to adjudication`。 |
| adjudication | 核对来源和独立重放。`record-finding` 登记标准 ID。上一轮及更早的 deferred 逐条 `record-deferred-review --id ID --action continue\|include\|reject --reason TEXT`。include/reject 同步原裁决，reject 需要新反证。 |
| repair | 从裁决或验证阶段用 `advance --to repair --finding ID` 选待修项。已在 repair 且当前项终结时用 `next-finding --finding ID`。提交前 `guard-commit`，提交后 `record-implementation`，再 `advance --to verification`。 |
| verification | 主代理用 `record-verification` 登记独立验证结果，再转移阶段。失败重修须重新登记实现，阻塞按[阶段手册 §4](phase-playbooks.md)处理。全部终结后 `advance --to round_decision`。 |
| round_decision | progressive 先查 full 复用。执行本轮相邻计划。首次达阈值、到上限或终审补评完成后执行终审聚合计划，再 `advance --to final_audit`。空计划跳过。登记 `fail` 后先 `advance --to adjudication`，补记并裁决失败候选，再关轮重测。 |
| final_audit | 盲扫落盘后同会话定向复核并独立 full。`record-audit` 后按输出显式 `advance --to adjudication` 或 `advance --to report`。部分结果无法补齐时登记 failed。 |
| report | 只在此阶段 `finalize`。证据不足时用 `finalize --status incomplete --reason TEXT`，收尾后报告由 state 中的 SHA-256 指纹保护。 |

## 候选和观察

关轮时 CLI 按 handoff 的唯一临时 ID 统计 raw。每个 ID 归入标准 finding 或 `screening.json` 去重、筛除。`replay_eligible = raw - duplicates - screened_out`，含常规轮所有标准 finding。新增数只计本轮未 rejected 的 P0/P1/P2。跨轮复核沿用旧 ID，终审候选按 attempt 单独核对。无候选的背景观察用 `screening-log.md` 中的 `- Awareness: R2 内容及依据`，不会抵消已有候选。

## 证据字段

报告使用精确的二级标题和单个 JSON 代码块。完整示例见[证据结构](evidence-structure.md)。`record-finding`、`record-implementation`、`record-verification` 会一次列出可独立判断的问题及模板位置。阶段、身份或文件解析失败时先处理这些前提。

- **Reviewctl Replay Evidence** 在 `replay-review.md` 正文写唯一一行 `**Status**: reproduced` 或 `**Status**: not-reproduced`，须与登记结果一致。JSON 记录 `tested_commit`、`tested_tree_hash`、`test_path`、`test_sha256`、`command` 和数值 `exit_status`。人工项将本 finding 的 `manual-steps.md` 与哈希配对，使用 `"command":"manual","exit_status":null`。纯 Markdown 人工修复在守卫和实施登记时均加 `--manual`。
- **Reviewctl GREEN Evidence** 记录 `quality_checks` 与 `full_suite`。progressive 普通 P2/P3 可用 `fast_suite`，附 `fast_profile` 与 `risk_assessment`。命令复制 baseline 对应值。记录实际 `status`、`exit_status`、`run_location`、`log`、测试计数和增减原因。`workspace_clean_before/after` 均须是布尔值 true，不能用未隔离的改动冒充干净工作区。在实现报告正文用独立的 `RED` 和 `GREEN` 标记描述复现和修复后的实跑结果，附各自日志。
- **核对 tree**。测试前后 `tree_hash_before` 和 `tree_hash_after` 相同。提交守卫比对 `git write-tree`，登记 fixed 比对 `git rev-parse "<修复提交>^{tree}"`。格式化改变被测内容时重新验证受影响的门禁。
- **Reviewctl Verification Evidence** 使用当前 HEAD。`regression` 记录实际范围、命令、日志、提交、tree 和计数。impacted 附影响路径、目标和依赖闭包。full 附 `full_test_suite`，两处字段须一致。无法生成两个相邻测试时写 `--adjacent-reason`。
- **Reviewctl Audit Evidence** 盲扫和定向复核两份报告的正文各写一行 `review_status: complete`，未完成按阶段手册处理。核对本次 `inbox/FA-XXX/` 目录数与 `--new-issues` 一致。再在 `targeted-review.md` 记录本 attempt 的 `full_suite`、`tested_commit` 和独立日志 `output-full-suite.log`，另写唯一的 `Overall Status`。

## 测试日志和相邻批测

1. 每次执行用 `run-logged --log <新路径> --command "<完整命令>"`，质量检查加 `--quality`。登记时引用 `.review-evidence/` 内的原始日志，核对开头的 `COMMAND=`（质量用 `QUALITY_COMMAND=`）、末尾的 `EXIT_CODE=` 和配对的 `REVIEWCTL_BEGIN/END`。终端截断读原日志。不同 finding 的实现、质量检查和独立验证各用自己的日志。复制或改名仍属同次运行。轮末复用 full 走 `record-round-regression --reuse`。计数按实际用例核对。
2. `adjacent-plan --scope round` 对应 `record-adjacent-batch`，`--scope all` 对应 `record-final-adjacent-batch --attempt K`。检查 `test_paths` 和 `groups`，所有已执行批测都用 `run-adjacent --scope round|all --out .review-evidence/NEW-DIR` 实跑，按[阶段手册 §5.3](phase-playbooks.md#53-相邻批测与终审前聚合)传 `--runs` 和 `--counts`，单组也一样。只有尚未执行的 `inconclusive` 和 `blocked` 可只传 `--reason`。CLI 自动写 `adjacent-batch.md`，禁止把生成报告传给 `--log`。
3. 按[项目测试契约](evidence-structure.md#项目测试契约)填写 `Review test root`、`Test file patterns` 和相邻命令。`{test_paths}` 传相对路径，`{test_stems}` 传去掉最后一个扩展名的文件名。需逐个选取目标时在 `Adjacent selector flag` 填单个重复选项。无法一一映射时使用项目脚本。混合项目按后缀分别配置。无法执行时登记 `--status blocked --reason TEXT`，可重测或 `advance --to report` 后以 `incomplete` 收尾。测试失败先裁决。
