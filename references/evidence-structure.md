# 证据目录与状态记录

本文件只定义审计材料的存放方式和可恢复状态。角色、裁决、反例门槛与轮次判断以 SKILL.md 和 phase-playbooks.md 为准；修复和提交以 tdd-and-commit.md 为准。

## 目录布局

`init` 创建顶层配置、台账、模板和生成视图。以下为运行过程中逐步形成的目录示例。

~~~
.review-evidence/
├── review-config.json                      # 轮次、角色模型、用户确认记录
├── state.json                              # 当前阶段、轮次、审计尝试、授权记录
├── findings.json                           # finding 生命周期
├── render.json                             # 生成视图的 hash
├── baseline.md
├── run-state.md                            # 由 reviewctl 生成，禁止手改
├── findings-index.md                       # 由 reviewctl 生成，禁止手改
├── screening-log.md
└── round-1/
    ├── _testdata/                          # 可选：需要隔离的测试数据
    │   ├── security/                       # 评审角色的测试数据（如 SQLite DB、fixture）
    │   │   ├── test.db
    │   │   └── fixtures/
    │   ├── replay-R1-F001-SEC/             # 独立复现审查的测试数据
    │   ├── challenge-R1-F001-SEC/          # 挑战代理的反例变体数据
    │   ├── verify-R1-F001-SEC/             # 修复验证的变体测试数据
    │   ├── impl-R1-F001-SEC/               # 实现代理的修复前后对比数据
    │   └── final-audit/
    │       └── attempt-1/                  # 最终审计的测试数据
    ├── inbox/
    │   ├── security/
    │   │   └── SEC-001/
    │   │       ├── meta.json                # reviewctl new-inbox 创建
    │   │       ├── handoff.json             # reviewctl 预建骨架，代理补全结构化交接
    │   │       ├── counterexample.md
    │   │       └── output.log              # 完整命令输出
    │   ├── functionality/
    │   │   └── FUNC-001/
    │   │       ├── meta.json
    │   │       ├── handoff.json
    │   │       ├── counterexample.md
    │   │       └── manual-steps.md
    │   ├── reliability/
    │   │   └── REL-001/
    │   │       ├── meta.json
    │   │       ├── handoff.json
    │   │       ├── counterexample.md
    │   │       └── output.log
    │   └── api/
    │       └── API-001/
    │           ├── meta.json
    │           ├── handoff.json
    │           ├── counterexample.md
    │           └── output.log
    ├── final-audit/
    │   └── attempt-1/
    │       ├── adjacent-batch.md           # 本次终审前全历史聚合证据；重跑保留编号历史
    │       ├── blind-scan.md
    │       ├── targeted-review.md
    │       └── inbox/
    │           └── FA-001/
    │               ├── counterexample.md
    │               └── output.log
    └── R1-F001-SEC/
        ├── original-id.txt
        ├── counterexample.md
        ├── adjudication.md
        ├── replay-review.md
        ├── challenge-result.md
        ├── implementation-result.md
        ├── verification-result.md
        └── output.log                      # 可选：完整命令输出

tests/                                      # 项目测试目录
├── auth.test.js                            # 项目正式测试文件
├── api.test.js
└── review/                                 # 临时测试目录（清理条件见阶段手册 §7.3）
    ├── candidates/                         # 评审代理写入（测试框架忽略）
    │   └── r1_sec_001.test.js
    ├── reproductions/                      # adjudication accepted 后移动到这里
    │   └── r1_f001_auth_bypass.test.js    # 保留供 verification 使用
    └── verifications/                      # verification 阶段生成的相邻测试
        └── r1_f001_auth_bypass_adjacent.test.js   # 轮末批量执行，不进入日常全量测试
~~~

**目录职责说明**：

- **inbox/[role-slug]/[临时_id]/**：评审代理提交的候选证据，包含 counterexample.md 和完整输出
- **R[N]-F[XXX]-[CAT]/**：主代理分配标准 ID 后的正式 finding 目录，包含裁决、复现审查、挑战、实现、验证等完整生命周期记录
- **_testdata/**（可选）：仅当需要隔离测试数据时使用，存放测试数据库文件、fixture、反例变体等
  - 按代理类型和 finding ID 隔离：`[role-slug]/`、`replay-[id]/`、`challenge-[id]/`、`verify-[id]/`、`impl-[id]/`、`final-audit/attempt-[K]/`
  - 不包含项目依赖、编译环境、构建产物
  - 若项目测试本身已支持临时数据（如 SQLite `:memory:`、Jest 隔离），不需要此目录
  - 清理前按阶段手册 §7.3 检查各项引用，待复查项保留其数据。

## 项目测试契约

主代理从 CI、工作区清单、测试发现配置和现有用例确定契约。在 baseline 的 `Test Scope / Regression Policy` 小节按行填写。先核对 runner 确实能收集预期用例，日常和 full 命令只收集正式套件。以下示例适用于按路径选择用例的项目。

~~~text
- Review test root: tools/.review-tests
- Test file patterns: default, {name}IT.java, {name}.check.mjs
- Adjacent test command: node tools/run-adjacent.js {test_paths}
- Adjacent selector flag:
~~~

- `Review test root` 默认为 `tests/review`。在项目内选空的专用相对目录，以 `/` 分隔，限字母、数字、点、下划线和连字符。不得经过链接、使用 Git 或证据目录，或包含已跟踪文件。下文用 `<root>` 表示实际值。配置后保持稳定，向每位代理下发具体路径。
- `Test file patterns` 按逗号分隔，匹配文件名，适用于临时和正式测试。自定义模板带一个 `{name}` 和明确扩展名，大小写按原样匹配，不写路径、正则或通配符。默认项 `default` 识别 `test_*`、`spec_*`、`*.test`、`*.spec`、`*_test`、`*_spec`、`*Test`、`*Tests` 加扩展名，以及 `*.rs`。省略 `default` 可限定项目自己的规则。正式测试沿用项目目录与命名，如 `tests/test_login.py`、`pkg/login_test.go`、`LoginTests.cs`、`LoginIT.java`。
- 源码内联测试可用仅含扩展名的模板，如 `{name}.zig`。默认支持 `.rs`。声明同一文件用于实现和测试时，主代理核对 diff 同时包含实现变化和回归断言，并确认测试被实际收集。
- `Adjacent test command` 使用唯一且位于末尾的 `{test_paths}` 或 `{test_stems}`。前者传递完整相对路径。后者使用去掉最后一个扩展名的文件名，例如 `x.test.js` → `x.test`。选择器必须唯一且精确。可在 `Adjacent selector flag` 填单个可重复的选项，CLI 会为每项分别添加，默认留空。

| runner 的选择方式 | 命令模板 | selector flag |
|---|---|---|
| 文件路径 | `python -m pytest {test_paths}` 或 `node --test {test_paths}` | 留空 |
| 已注册目标名与文件名一一对应 | `cargo test --features adversarial-review {test_stems}` | `--test` |
| 类名可唯一定位测试，支持逐项指定 | `./gradlew test {test_stems}` | `--tests` |
| 同包编译、需全限定名、复合过滤或混合仓库 | `node tools/run-adjacent.js {test_paths}` 等项目入口 | 留空 |

以上都要按项目核实。例如 Cargo 需要实际注册目标，Gradle 需能定位对应类。对于放在 `verifications/` 的 Rust 测试，`cargo test --test` 不会自动发现这些目标；在隔离 harness 的 Cargo manifest 中按本次 `adjacent-plan` 清单注册目标，或使用项目 adapter 生成临时 manifest，再按 `run-adjacent` 逐组执行。harness manifest 和 lockfile 放在 `.review-evidence/harness/`，不要放进仅容纳测试文件的 `<root>/`。对需要与源码同包的 Go 测试等，在隔离环境内按路径映射、编译和运行。项目入口须覆盖且只执行传入清单，漏项、歧义、零用例或任一失败都返回非零。使用已有脚本或隔离的临时入口，避免给日常配置遗留临时引用。没有可靠选择方式时记录阻塞或按验证阶段说明无法生成相邻用例的理由。

### 混合仓库

按文件后缀分别声明命令与选项。以下行替换基线里的两行默认相邻配置。先核实 Cargo manifest 已注册相应目标，Vitest 能发现临时用例，JVM 入口能编译并运行传入的文件。示例中的路径和工具仅在项目已具备这些入口时可用。

~~~text
- Adjacent test command .rs: cargo test --manifest-path .review-evidence/harness/Cargo.toml {test_stems}
- Adjacent selector flag .rs: --test
- Adjacent test command .spec.ts: npx vitest run {test_paths}
- Adjacent test command .java: node .review-evidence/run-jvm.js {test_paths}
~~~

按大小写精确匹配最长后缀。无后缀的命令可作默认值，选项只对相同后缀生效。未匹配的文件、重复配置和同组重名选择器会报错。CLI 先按相同命令和选项合并，按排序后首个文件的出现顺序输出 `groups`。为兼容 Windows 默认命令行，各平台按 7,600 字符上限顺序拆组。拆分前检查同一命令下的全部选择器，避免重复选取。仅一组时也输出顶层 `command`，空计划与多组的顶层 `command` 均为 `null`，是否跳过取决于 `test_paths` 是否为空。历史单命令记录仍可复核，新登记的已执行批测必须使用 `run-adjacent` 回执和 `runs.json`。运行和登记见[阶段手册 §5.3](phase-playbooks.md#53-相邻批测与终审前聚合)。

恢复旧运行时保留原 baseline 和历史日志的副本，核实新增后缀不会改变已通过批次的命令。补充缺少的路由后先运行 `validate`。如果本轮已用 `record-round-regression --reuse` 复用 full，修改 baseline 会使本轮复用失效。按[阶段手册 §5.2](phase-playbooks.md#52-决策)在当前 HEAD 实跑并重新登记 full，无需为此重跑历史轮次。再核对 round 和 all 清单，用新目录重跑受影响的批测。不要移除 registry 条目或改写旧报告。

### 临时文件

每个临时测试文件位于对应子目录的第一层。缓存子目录（如 `__pycache__`）不参与登记，编译输出另放隔离目录。将表中的 ID 填入所选模板的 `{name}`。角色用小写代码，如 `func`，inbox 目录用 `new-inbox` 返回的完整路径。相邻测试沿用原 finding 的轮次和三位编号，按实际验证轮次批测。

| 目录 | ID | 示例 |
|---|---|---|
| `<root>/candidates/` | `r{round}_{role}_{seq}` 或 `r{round}_finalaudit_fa{seq}` | `test_r1_func_001.py`、`r2_finalaudit_fa001.test.js` |
| `<root>/reproductions/` | `r{round}_f{num}_{slug}` | `test_r1_f001_login.py` |
| `<root>/verifications/` | `r{round}_f{num}_{slug}_adjacent_{case}` | `r1_f001_login_adjacent_edgeIT.java` |

用简短字母、数字、下划线或连字符描述 slug 和 case。先保存标准目录内的 `reproduce.*`，再迁移 accepted 的可执行副本。实现时把回归用例合入正式套件。相邻测试保留至终审，发现问题按阶段手册 §5.3 处理。清理按 §7.3 逐项核对归属与引用。

默认规则接受 `r1_f011_login_adjacent_edge.spec.ts` 和 `r1_f015_sync_adjacent_normal_test.java`。裸 `.java` 需要在 `Test file patterns` 增加 `{name}.java`。候选名中的角色用 `func` 等角色代码，严重性 `p3` 不能充当角色。人工步骤写入 inbox 的 `manual-steps.md`，handoff 的 `reproduction_file` 填字面量 `manual-steps.md`，裁决时复制到标准 finding 目录。适配脚本、临时配置和构建输出放到证据目录或独立临时目录，避免污染项目文件和三个测试目录。

## 实跑日志

从分配的项目或 worktree 运行，每条命令使用独立的新日志。基线、复现、修复、验证、相邻批测和终审均用同一入口，示例如下。

~~~text
reviewctl run-logged --log ".review-evidence/baseline-full.log" --command "npm test"
~~~

将实际项目命令作为一个完整参数传给 `--command`，使用门禁声明的原命令（相邻批测取 `adjacent-plan` 的展开值）。项目命令须在前台完成测试，输出 UTF-8 并传递失败状态。Windows 默认使用 cmd，POSIX 默认使用 `/bin/sh`。可用 `--shell pwsh` 指定解释器。Windows 上使用 Bash 时必须指定实际可执行文件的绝对路径，例如 `--shell "C:\Program Files\Git\bin\bash.exe"`，避免启动 WSL。cmd 中的括号不会隔离 `cd`，也不能直接使用 Bash 的行内环境变量赋值。先试跑确认环境、测试发现和退出码，再把单行命令固定到 baseline。从其他目录调用时用 `--project DIR` 指定测试工作目录，不要在 `--command` 里追加 `cd /d`。质量检查加 `--quality`，乐观候选加 `--candidate` 以记录该 worktree 的 HEAD tree 和本次候选分支 `CANDIDATE_REF`。长测 runtime 标记由实际测试环境输出。

运行器先独占创建日志，写入 `COMMAND=`（质量检查为 `QUALITY_COMMAND=`），从启动起将 stdout 和 stderr 直接写入文件。用本次随机 ID 标出 `REVIEWCTL_BEGIN=`，子进程结束后写 `EXIT_CODE=` 和同一 ID 的 `REVIEWCTL_END=`，返回真实退出码。只认运行器头尾，子进程打印的同名行保留为普通输出。报告引用原始文件，不能拼接或补写。复制或改名仍算同一次运行。轮末复用走 `record-round-regression --reuse`，终审必须独立实跑。

终端只显示日志路径和退出状态。会话仍在运行时续等原会话。完成后按需在日志中搜索 reporter 的汇总、失败用例及上下文，或读取同次运行生成的 JUnit 等报告。缺少计数时记录证据缺口，避免从退出码猜测。若日志缺少结束标记，先确认原进程和报告状态。终端显示不全时直接读文件。确需重跑时保留旧日志并分配新路径，门禁要求固定文件名时先归档旧文件。

每个常规角色的临时 ID 使用自己的代码前缀，例如 `security/SEC-001`、`functionality/FUNC-001`。同一编号可在不同角色或不同常规轮次使用。

主代理记录纯偏好和明确不构成现存风险的范围/契约请求后，对剩余候选去重；只有进入 finding 生命周期的独立候选才分配标准 ID，并将其 inbox 内容平铺复制到该轮目录下的标准 ID 目录，保留原始 inbox 和 handoff。分配 ID 时同时将候选复现文件复制为标准 ID 目录中的 `reproduce.*`（accepted 的原始文件保留到流程结束；rejected/needs-evidence/deferred 的候选临时测试按 `phase-playbooks.md` §2.7 处理，若仍保留则直接复用，`reproduce.*` 始终保留在 finding 目录；手工 finding 的 manual-steps.md 同样复制）。之后即使 decision 为 rejected、deferred 或 needs-evidence，也保留 ID 和索引行。重复候选不另分配标准 ID：保留其 inbox 目录，在本轮 `screening.json` 和 `screening-log.md` 中记录 canonical ID。

经确认无法自动化的反例使用 manual-steps.md，并记录无法自动化的原因、前提、精确操作和观察点。自动化反例应保存完整可执行文件。完整命令输出保存在 finding 目录内，记录中引用路径并摘要关键结果。

## 状态文件与生成视图

`state.json` 是当前执行位置的事实来源，`findings.json` 是 finding 生命周期的事实来源。`run-state.md` 和 `findings-index.md` 由 `reviewctl` 生成，禁止手改；`render.json` 保存生成视图的 hash。

`review-config.json` 关键字段：

| 字段 | 说明 |
|------|------|
| `max_rounds` | 常规评审轮上限，>= 2 |
| `clean_rounds` | 提前终审所需连续无新增范围内 P0/P1/P2 的轮数，默认 2 |
| `role_models` | 用户指定的角色模型映射，默认 `{}`。键及解析顺序见 `SKILL.md` §0 |
| `confirmed_by_user` | 必须为 true |
| `confirmed_at` | ISO 8601 |
| `confirmation_mode` | `interactive` 或 `agent_declared` |
| `baseline_head` | 初始化时被评审 Git 工作树 HEAD 的完整提交 SHA。`init` 在写入证据前校验工作树根目录及该提交 |

`state.json` 关键字段：

| 字段 | 说明 |
|------|------|
| `overall_status` | in_progress / waiting_on_evidence / incomplete / converged / converged_with_manual_merge |
| `current_phase` | baseline / review / adjudication / repair / verification / round_decision / final_audit / report |
| `current_round` / `max_rounds` | 当前轮次 / 上限 |
| `max_rounds_at_init` / `clean_rounds_at_init` | 初始化时的上限与提前终审阈值，用于发现配置被改 |
| `rounds_consumed` | 已完成常规评审轮数（整数） |
| `can_trigger_new_round` | 由脚本重算，等于 `rounds_consumed < max_rounds` |
| `final_audit_attempt` | 0..3 |
| `active_finding` | 当前修复/验证的 finding ID 或 null |
| `repair_baseline_index` | 同次 repair 入口的 HEAD 和逐文件暂存 diff；用于判定分块后是否仍夹带用户改动 |
| `optimistic_repairs` | 每个 finding 的当前 `attempt`、状态、base/candidate commit、tree、worktree、修改文件、预检日志和 `promotion_head`。各次已登记的预检日志分目录保留。正式提交和验证记录在 finding 中 |
| `next_action` | 当前阶段的提示，结合活动 finding 的当次结果定位断点 |
| `blockers` / `authorizations` | 阻塞和用户授权记录 |
| `rounds` | 每轮计数和角色 |
| `final_audit` | 审计尝试、重入状态及每次尝试的全历史相邻测试聚合证据 |
| `adjacent_promotions` | 已由正式回归测试替代的临时相邻测试路径、提交和哈希 |
| `adjacent_registry` | 追加保存 `{test_path, finding_id, round}`；round 是登记轮次，重裁决不删除历史 |

`findings.json` 每个 finding 至少包含：`id`、`original_ids`、`source`（`review` / `final-audit`）、`audit_attempt`、`role`、`severity`、`decision`、`verification`、`evidence_dir`、`reproduced`、`reproduced_by`、`reproduction_status`、`challenge_required`、`challenge_result`、`change_origin`、`implementation_status`、`manual`、`commit`、`test_files`、`verification_attempts`、`verified_by`、`adjacent_tests`、`adjacent_reason`、`adjacent_status`、`unresolved`。更早轮次的 deferred 被复核后还会记录 `deferred_review_action`（`include` / `continue` / `reject`）、`deferred_review_reason`、`deferred_review_round` 和 `deferred_reviewed_at`。

`authorization_receipts` 按例外操作名记录登记时适用的授权日志位置、摘要和时间。后续撤销阻止新操作；已有合法记录仍可审计。该字段由命令生成，不手工填写。

本轮的 `rounds[].adjacent_batch` 与终审前的 `final_audit.preflight_batches` 分别对应各自的 `adjacent-batch.md`。共同字段为 `status`、`tested_commit`、`tree_hash`、`test_paths`、`test_hashes` 和 `reason`。终审前额外记录 `round` 和 `attempt`。新实跑批次含 `failures`，每组在 `runs[]` 记录路径、命令、退出码、计数、日志和哈希。`batch_id` 与日志头的 `ADJACENT_BATCH` 和清单 ID 一致。`runs.json` 内的 `gate_revision` 对应本轮最近一次未通过门禁后的版本。检测到中断时 `interruption` 记录原因，`runs[]` 只保留有退出码的组。此类清单仅用于登记已知失败。历史单命令记录保留顶层运行字段供校验器复核。未执行的 `blocked` 或 `inconclusive` 只记范围和原因，不填虚构结果。终审前阻塞转报告时 `final_audit.blocked_attempt` 指向未启动的编号。重跑归档旧报告并保留原日志。

恢复、派生字段重算及视图重绘见技能目录的 `AGENTS.md`。

## baseline.md

记录初始范围和工作区状态，至少包含：

~~~markdown
# Review Baseline

## MVP Scope
- Included:
- Explicitly excluded:
- Acceptance criteria and source:
- Design load or compatibility promises:

## System
- Language/runtime and key dependencies:
- Entry points and critical data flows:
- External services and auth boundaries:
- Deployment model:

## Repository
- Repository path:
- Branch:
- Baseline HEAD:
- Initial git status:
- Existing user changes:

## Test Scope / Regression Policy
- Tiering mode: [batched | progressive | default | full-everywhere]
- Full-suite duration: [实测耗时]
- Baseline full result: [pass | fail；fail 时必须停止并报告 blocked]
- Baseline full log: [日志路径]
- Expected test count: [total / passed / failed / skipped]
- Full suite composition: [unit / integration / E2E / doctest / feature matrix]
- Additional build/security checks and environment limits: none
- Feature matrix: [default | all-features | 逐项列表]
- Focused test command: [batched 必填并以唯一 {test_paths} 或 {test_stems} 结尾；其他模式按需填写]
- Impacted test command: [改动目标及其传递反向依赖]
- Fast test command: [progressive 模式必填；其余模式可填 not_applicable]
- Fast test profile: [none | reduced-data | accelerated-time | virtual-clock | tmpfs | mixed；progressive 必填]
- Fast profile semantics: [缩放时填写；明确保留的契约、未覆盖的语义和对应 full 测试]
- Long-running test policy: [长测何时执行，以及 fast 是否缩放；无长测填 none]
- Long-running test inventory: [none 或稳定测试 ID 的逗号分隔清单；所有 tier 必填]
- Full runtime scale: [长测的原始时间间隔、数据量、运行时长和关键资源条件；无长测填 not_applicable]
- Time/volume scaling evidence: [缩放配置、fixture、虚拟时钟或命令证据路径；无缩放填 not_applicable]
- Code quality command: [项目 formatter/linter/type-check 命令，无适用工具写 not_applicable: 原因]
- Code quality policy: [每个 repair 提交前必须运行；记录适用范围和例外]
- Baseline code quality result: [pass | not_applicable]
- Baseline code quality log: [日志路径；not_applicable 时可填 not_applicable]
- Optimistic repair policy: off
- Optimistic max active worktrees: 1
- Optimistic eligible severities: P2,P3
- Full test command: [项目完整测试，含 CI 要求的所有子项目和测试类型]
- Review test root: tests/review
- Test file patterns: default
- Adjacent test command: [按清单执行，如 node --test {test_paths}]
- Adjacent selector flag:
- High-risk paths: [构建/依赖清单、公共 API、认证、数据迁移、并发、feature flag 等]
- Verification default: [batched 普通 P2/P3 重放反例、编写相邻测试并登记 batch_pending；progressive 普通 P2/P3 优先 focused；无法可靠按正式测试路径选择时 impacted；P0/P1/高风险/full-everywhere 重新运行 full]
- Notes: [小项目可直接全量，不必分级]

## Build Cache / Compile Prewarm
- Slow-compile stack: [Rust / C++ / large TypeScript / none]
- Shared cache or target directory:
- Environment variables:
- Disk budget / available space:
- Prewarm commands and results:
- Reuse rules for subagents:
- Cleanup timing: [round boundary / final report / when budget exceeded]

## Review
- Started at:
- Assumptions:
- max_rounds: [见 review-config.json]

## Recovery Guide Deployment
- Target file: [AGENTS.md | CLAUDE.md | none]
- Mode: [created | appended | skipped]
- Marker: mvp-adversarial-review-loop-recovery-guide
- Backup: [.review-evidence/baseline-project-instructions.bak | none]
- Notes: [默认使用的技能恢复指南绝对路径，或部署说明]
~~~

所有 tier 都要登记长测清单。清单非 `none` 时写明 `Full runtime scale`，在基线及之后每次 full 的日志中加入三行：`RUNTIME_PROFILE=original`、按字母排序且逗号连接的 `LONG_RUNNING_TESTS=<ID,...>`、`FULL_RUNTIME_SCALE=<与 baseline 完全相同的尺度描述>`。结构化 full 证据也必须记录 `runtime_profile: original`、匹配的 `long_running_test_ids` / `runtime_scale` 和 `runtime_scale_evidence`（指向配置或日志中的可复核证据）。这些标记不能替代主代理对原始配置和运行日志的人工核对。

`progressive` 的 fast command 必须与 full command 不同，并声明 `Fast test profile`。该命令只供普通风险 P2/P3 finding 的逐项 GREEN 使用；P0/P1、高风险与 `already_fixed` 不适用。fast 可以缩放时间或数据量，但不能删除关键断言、修改生产默认值或把缩短命令作为 full 证据。缩放时必须记录 `retained_contracts` 与 `uncovered_semantics`：优先使用虚拟时钟验证定时逻辑；加速真实时间不能证明未受调度竞争影响；tmpfs 只能代表文件 API 行为，不能证明真实磁盘的持久性、崩溃或介质故障语义。轮末 full 仍使用 Full test command，不得排除慢速 I/O/稳定性测试。

`batched` 用于能按已登记正式测试路径可靠选择回归测试的项目。普通风险 P2/P3 每个修复提交前各运行一次 focused，保留逐项 TDD GREEN 证据。独立验证逐项重放修复后的反例并编写至少两个相邻测试，然后登记 `batch_pending`，不再重复运行 focused 或 full。新登记的 focused GREEN 与反例重放日志必须由 `run-logged` 产生完整回执，只有手写 `COMMAND` 和 `EXIT_CODE` 不算实跑证据。一个 finding 登记多个正式测试路径时，`focused_suite` 使用 `path_runs`，每个元素只运行一个路径，并独立记录精确命令、日志、提交/tree、运行位置、工作区状态和计数。各路径必须恰好出现一次，每条至少通过一个测试且零失败；每条日志都须含匹配命令的 `run-logged` 回执。单路径 GREEN 可继续使用扁平结构。旧历史聚合证据保持兼容，但新证据不能用聚合计数代替逐路径执行回执。升级为 `pass` 时，新 receipt 固定实现报告和验证报告哈希，并继续要求两类日志带回执。已有旧 receipt 保持历史格式兼容。所有普通修复完成后，主代理在最终 HEAD 聚合运行一次相邻测试和一次完整 full。只有两项都通过，且绑定同一提交和 tree，finding 才会升级为 `pass`。若无法通过路径准确选择本 finding 的正式测试，不得采用 batched。P0/P1、高风险、主代理复现或验证、manual 和 `already_fixed` 每项仍须 GREEN 与验证各自 full。终审仍由审计代理独立运行 full。

代码质量命令独立于测试范围分级，所有 tier 的每个修复提交都必须运行。执行仓库已有的 formatter、linter、type checker 或等价静态检查。质量检查不能因为 progressive 使用 fast 而跳过，也不能用只检查单个文件的命令替代 baseline 声明的范围，除非 baseline 明确记录了该范围。没有适用工具时才使用 `not_applicable: 原因`。此时 `quality_checks` 填 `status: not_applicable`、原命令和 `reason`，省略 `exit_status` 或填 `null`。

## Machine-validated test evidence

在对应报告的精确标题下写一个 JSON 代码块，使用三反引号或三波浪线围栏。角色交接摘要另见 `agent-prompts.md`。命令必须与 baseline 完全一致，数字、布尔值和 tree hash 按真实运行结果填写。

### implementation-result.md

在 `guard-commit` 前将标题和紧随其后的 JSON 代码块一起写入实现报告。默认模式填写 `full_suite`；progressive 普通风险 P2/P3 填写 `fast_suite` 和 `risk_assessment: normal`；batched 普通风险 P2/P3 填写 `focused_suite`、精确的 `test_paths` 和 `risk_assessment: normal`。P0/P1、高风险、主代理复现和 manual finding 必须填写 `full_suite`。测试计数差异按 baseline 填写；新增/删除测试造成 total 变化时填写 expected_test_count_delta_reason，skip 数变化时填写 expected_skipped_count_delta_reason。

batched finding 有多个 `test_paths` 时，`focused_suite` 的聚合对象只填 `status`、`test_paths` 和 `path_runs`。`path_runs` 数组中每项使用单路径 focused 结构，`test_paths` 恰好有一个元素，并记录该路径的命令、退出码、日志、tree、运行位置、clean 状态和测试计数。数组必须与 finding 的正式测试路径一一对应，不得重复或遗漏。每条命令按 baseline Focused test command 单独展开，日志由 `run-logged` 生成且至少有一个通过的测试。单路径保持现有扁平结构。旧历史报告继续按旧格式验证。

~~~~markdown
```json
{
  "focused_suite": {
    "status": "pass",
    "test_paths": ["tests/auth.test.js", "tests/session.test.js"],
    "path_runs": [
      {
        "status": "pass",
        "command": "node --test \"tests/auth.test.js\"",
        "exit_status": 0,
        "test_paths": ["tests/auth.test.js"],
        "tested_commit": "0123456789abcdef0123456789abcdef01234567",
        "tree_hash_before": "0123456789abcdef0123456789abcdef01234567",
        "tree_hash_after": "0123456789abcdef0123456789abcdef01234567",
        "run_location": "main-workspace",
        "workspace_clean_before": true,
        "workspace_clean_after": true,
        "test_counts": {"total": 8, "passed": 8, "failed": 0, "skipped": 0},
        "log": ".review-evidence/round-1/R1-F001-SEC/green-auth.log"
      },
      {
        "status": "pass",
        "command": "node --test \"tests/session.test.js\"",
        "exit_status": 0,
        "test_paths": ["tests/session.test.js"],
        "tested_commit": "0123456789abcdef0123456789abcdef01234567",
        "tree_hash_before": "0123456789abcdef0123456789abcdef01234567",
        "tree_hash_after": "0123456789abcdef0123456789abcdef01234567",
        "run_location": "main-workspace",
        "workspace_clean_before": true,
        "workspace_clean_after": true,
        "test_counts": {"total": 5, "passed": 5, "failed": 0, "skipped": 0},
        "log": ".review-evidence/round-1/R1-F001-SEC/green-session.log"
      }
    ]
  }
}
```
~~~~

~~~~markdown
## Reviewctl GREEN Evidence
```json
{
  "full_suite": {
    "status": "pass",
    "command": "npm test",
    "exit_status": 0,
    "tree_hash_before": "0123456789abcdef0123456789abcdef01234567",
    "tree_hash_after": "0123456789abcdef0123456789abcdef01234567",
    "run_location": "main-workspace",
    "workspace_clean_before": true,
    "workspace_clean_after": true,
    "test_counts": {
      "total": 120,
      "passed": 120,
      "failed": 0,
      "skipped": 0
    },
    "runtime_profile": "original",
    "long_running_test_ids": ["巡查周期稳定性"],
    "runtime_scale": "巡查间隔10分钟；持续运行2小时；本地真实文件系统",
    "runtime_scale_evidence": "配置文件 src/config.rs 的 poll_interval 默认值及本次运行日志",
    "expected_test_count_delta": 0,
    "expected_skipped_count_delta": 0,
    "log": ".review-evidence/round-1/R1-F001-SEC/output-full-suite.log"
  },
  "quality_checks": {
    "status": "pass",
    "command": "cargo fmt --all -- --check && cargo clippy --workspace --all-targets --all-features -- -D warnings",
    "exit_status": 0,
    "tree_hash_before": "0123456789abcdef0123456789abcdef01234567",
    "tree_hash_after": "0123456789abcdef0123456789abcdef01234567",
    "run_location": "main-workspace",
    "workspace_clean_before": true,
    "workspace_clean_after": true,
    "log": ".review-evidence/round-1/R1-F001-SEC/output-quality.log"
  }
}
```
~~~~

progressive 的 `fast_suite` 使用与 `full_suite` 相同的基础证据字段（命令必须匹配 baseline Fast test command、状态、退出码、tree hash、运行位置、clean 状态、测试计数和日志），但快速测试计数不与 baseline full 总数比较。`fast_suite` 还必须记录与 baseline 一致的 `fast_profile`；缩放 profile 需填写 `scaling_notes`、`retained_contracts` 和 `uncovered_semantics`。报告还需记录 `risk_assessment` 为 `normal` 或 `high`；high 和 P0/P1 必须提供 full。

### 轮末 full gate

`progressive` 和 `batched` 每轮都要在最终 HEAD 有一次完整 full 证据。实跑 full 并按“实跑日志”落盘。将 `full_suite` 对象写入本轮新的 JSON 文件（例如 `.review-evidence/round-1/full-suite.json`），用 `reviewctl record-round-regression --status pass|fail --evidence FILE` 登记。无法运行用 `--status inconclusive --reason TEXT`。保留每次尝试的原始文件。

JSON 顶层为 `full_suite`，字段沿用 GREEN full 并增加实测的完整提交 SHA `tested_commit`。同一结构也可在 baseline 实跑时写入 `.review-evidence/baseline-full.json`，使用 baseline 声明的日志路径，两个计数差值均为 0。`--reuse` 根据 `state.last_full_run` 读取原始 JSON 或验证报告，将来源记入本轮 `regression_gate.reused_from`。使用条件见 `phase-playbooks.md` §5.2。

### verification-result.md

加入以下精确标题。focused 回归填写 `test_paths`，且只能是 finding 已登记、在 tested_commit 中已跟踪的正式测试文件。对 impacted 回归填写完整 changed_paths、impacted_targets、impact_basis 和传递反向依赖闭包；full 回归也要提供 regression 与 full_test_suite 两个对象，两者的命令、日志、提交、tree 与测试计数须一致。fixed finding 在 default 模式必须有 `implementation_full_suite_status: pass`；progressive 或 batched 普通风险 P2/P3 可为 `not_run`，progressive 还需 `implementation_fast_suite_status: pass`，batched 需 `implementation_focused_suite_status: pass`。高风险必须填写 risk_reason。

~~~~markdown
## Reviewctl Verification Evidence
```json
{
  "schema_version": 1,
  "verdict": "pass",
  "regression": {
    "scope": "focused",
    "status": "pass",
    "command": "npm test -- \"tests/auth.test.js\"",
    "exit_status": 0,
    "log": ".review-evidence/round-1/R1-F001-SEC/output-focused.log",
    "tree_hash_before": "0123456789abcdef0123456789abcdef01234567",
    "tree_hash_after": "0123456789abcdef0123456789abcdef01234567",
    "tested_commit": "0123456789abcdef0123456789abcdef01234567",
    "test_paths": ["tests/auth.test.js"],
    "test_counts": {
      "total": 8,
      "passed": 8,
      "failed": 0,
      "skipped": 0
    }
  },
  "risk_assessment": "normal",
  "implementation_full_suite_status": "not_run",
  "implementation_fast_suite_status": "pass"
}
```
~~~~

当 scope 为 full 时，regression.command 必须是 baseline 的 full command；regression.log 必须等于 full_test_suite.log，且 JSON 中要附加 full_test_suite 对象。该对象复用 GREEN full 的字段，并增加 tested_commit（固定提交后的 HEAD SHA）。already_fixed 默认也运行 verification full。只有 severity 为 P2/P3、risk_assessment 为 normal、tiering mode 为 default 或 progressive，且修复 commit 是 baseline_head 祖先、baseline full 为 pass 时，才可省略 verification full 并填写 already_fixed_baseline_exception，其中 baseline_head_ancestor 和 baseline_full_pass 都为 true。

普通 batched P2/P3 的 `batch_pending` 证据不包含 `regression` 或 `full_test_suite`，因为验证代理不逐项运行回归。主代理在登记时校验反例重放与实现阶段 focused GREEN。报告格式如下，路径和运行数据都要替换成真实结果：

~~~~markdown
## Reviewctl Verification Evidence
```json
{
  "schema_version": 1,
  "verdict": "batch_pending",
  "risk_assessment": "normal",
  "implementation_full_suite_status": "not_run",
  "implementation_focused_suite_status": "pass",
  "batch_pending": {
    "round": 1,
    "implementation_commit": "0123456789abcdef0123456789abcdef01234567",
    "adjacent_tests": [
      "tests/review/verifications/r1_f001_cache_adjacent_normal.test.rs",
      "tests/review/verifications/r1_f001_cache_adjacent_boundary.test.rs"
    ]
  },
  "counterexample_replay": {
    "status": "pass",
    "command": "cargo test --manifest-path .review-evidence/harness/Cargo.toml replay_cache",
    "exit_status": 0,
    "test_path": ".review-evidence/round-1/R1-F001-FUNC/reproduce.rs",
    "test_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "tested_commit": "0123456789abcdef0123456789abcdef01234567",
    "tree_hash_before": "89abcdef0123456789abcdef0123456789abcdef",
    "tree_hash_after": "89abcdef0123456789abcdef0123456789abcdef",
    "test_counts": {"total": 1, "passed": 1, "failed": 0, "skipped": 0},
    "log": ".review-evidence/round-1/findings/R1-F001-FUNC/output-replay-after-fix.log"
  }
}
```
~~~~

`batch_pending.round` 和 `implementation_commit` 必须匹配 finding 登记值。`counterexample_replay.test_path` 必须指向该 finding 目录中的 `reproduce.*`，并与 `replay-review.md` 的路径、命令、哈希一致。登记时 replay 的 tested_commit 必须是当前 HEAD，后续校验按该次保存的历史证据复核。轮末 full 和相邻批测必须同时在同一最终 HEAD/tree 通过，CLI 才会将状态提升为 pass。CLI 在登记 full、离开轮末门禁阶段和最终收敛时核对实际 index 与工作区，证据中的 clean 字段不能代替 Git 状态检查。


先记录初始 git status，再创建审计文件。区分原有用户改动、评审证据文件和后续实现改动；任何提交都不得夹带基线中的用户改动。启动部署对项目级指令文件的改动属于本流程引入的临时改动，记录在 baseline.md 的 Recovery Guide Deployment 小节，不提交，结束时还原。

## findings-index.md

由 `reviewctl` 从 `findings.json` 生成，禁止手改。索引包含 Finding ID、Role、Severity、Decision、Verification、Evidence 和 Commit。

Decision 取 accepted、needs-evidence、rejected 或 deferred。验证结果单独取 pending、batch_pending、pass、fail、inconclusive 或 blocked_by_user_changes；只有 accepted 且 verification 为 pass 时，用户报告中才可称 verified（verified 是报告用词，不是 verification 枚举值）。`batch_pending` 表示单项复现和相邻用例已确认，等待轮末门禁。verification 为 inconclusive 时仍是 accepted、未 verified，不是新的 decision 值。

裁决理由、命令、输出、挑战过程、补强过程和验证细节写在对应 finding 目录的记录中。

更早轮次的 deferred 在每轮 adjudication 都必须由主代理复核：用原 finding ID 调用 `record-deferred-review --id ID --action include|continue|reject --reason TEXT`。脚本把结论写入 `deferred_review_*` 字段；离开 adjudication 前若还有遗漏或 action/decision 不一致，`advance` 会拒绝。

## screening-log.md

screening-log.md 按轮次记录全部原始评审报告及其去重/筛查结果，包括 ID 分配前筛除的意见。每条至少包含角色、临时 ID、处理结果、理由，以及 duplicate 时对应的 canonical ID。

- preference 或仅措辞建议 (kind: preference)：记录为 screened_out_preference，不分配标准 finding ID，不进入 findings-index.md，也不进入反例覆盖率分母。所有 preference 建议汇总后在达到收敛或轮次上限时交给用户决策。
- 明确要求增加未承诺功能，或仅把无契约依据的偏好当成验收失败，且没有指出当前行为的具体损害：记录为 screened_out_scope 或 screened_out_contract，不分配标准 ID、不进入 findings-index.md，也不进入覆盖率分母。若其描述的是现有行为的具体风险，则不得仅据此筛出，必须按 finding 审查。
- 重复报告：记录为 duplicate，并指向 canonical ID；原始 inbox 文件保留。
- 进入 finding 生命周期的候选：记录 canonical ID 和证据目录路径。

无原始候选的背景观察在 `screening-log.md` 单独写 `- Awareness: R2 内容及依据`。finalize 汇总到 Awareness，不分配标准 ID，不计入候选或覆盖率。

### round-N/screening.json：机器可校验的筛查结果

有筛除或跨角色重复时，在对应轮次目录写入 `screening.json` 数组；没有这些项时可省略或写 `[]`。每个条目必须来自本轮 handoff 的一个 `finding_id`，且仅出现一次：

```json
[
  { "original_id": "SEC-002", "disposition": "duplicate", "canonical_id": "R1-F001-FUNC", "reason": "与该 finding 是同一根因" },
  { "original_id": "REL-003", "disposition": "screened_out_scope", "reason": "baseline 明确排除该功能，且没有现有行为风险" }
]
```

`disposition` 只能为 `duplicate`、`screened_out_preference`、`screened_out_scope`、`screened_out_contract`；`reason` 必填。只有 duplicate 指定 `canonical_id`，且必须指向本轮或更早轮次已登记的 finding。同角色去重可把多个 `--original-id` 映射到同一个标准 finding，此时多出的原始 ID 自动计入 duplicates；也可在 screening.json 中显式记录其中的重复项，但 canonical_id 必须一致，并至少保留一个没有 duplicate 标记的独立原始候选。跨角色重复使用 screening.json，不能违反 `record-finding` 的角色前缀限制。

常规轮关闭时，脚本按候选身份核对 handoff、original_ids、screening.json 并生成 raw/duplicates/screened/replay_eligible 计数。replay_eligible 是本轮全部常规标准 finding 数，含 deferred、rejected 和 needs-evidence。新增数按关轮时的严重度与裁决保存，后续复核不改历史轮次。每个原始候选必须有且仅有一个一致的去向；筛除项不能同时属于标准 finding。completed 轮次在 `validate` 和 `finalize` 时仍会复核。跨轮 deferred 继续使用原 finding ID，不算当前轮新候选；终审 finding 不计入常规轮独立 finding 数。

常规评审候选以原始 inbox 的 handoff 为准。一个角色可以批量提交候选，同一身份的重复记录必须一致。裁决时保留原始 inbox。

## Finding 记录

每个标准 ID 目录按实际需要包含以下文件：

- original-id.txt：来源角色和原始临时 ID。
- counterexample.md：前提、步骤、期望/实际行为、影响和置信度。
- reproduce.* 或 manual-steps.md：原始复现材料。
- adjudication.md：主代理的范围/契约筛查、复现证据引用、裁决及理由。格式：
  ```markdown
  # Adjudication: [标准 finding ID]
  
  ## Scope & Contract Check
  [是否符合评审范围和契约承诺]
  
  ## Reproduction Evidence
  - **Replay Review**: [replay-review.md 路径]
  - **Challenge Result**: [challenge-result.md 路径，如果有]
  - **Reinforce Result**: [reinforce-result.md 路径，如果有]
  
  ## Decision
  **Status**: accepted | deferred | rejected | needs-evidence
  
  **Severity**: [P0/P1/P2/P3]（如果修订）

  **Change Origin**: regression | pre-existing | undetermined（undetermined 只能配 needs-evidence）

  **Merge Conflict**: [true/false；blocked_by_user_changes 时填写冲突文件和分块尝试结果]
  
  **Rationale**: [裁决理由]
  
  ## Deferred Reason（仅在 decision: deferred 时填写）
  **Why Deferred**: [推迟原因：资源限制、优先级排序、等待外部依赖、需要架构重构等]
  
  **Disposition Plan**: [后续处置建议：下一轮修复、建议用户在 vX.Y 版本修复、等待依赖库升级后处理等]
  
  **Impact Assessment**: [推迟修复的风险评估]
  ```
- replay-review.md：独立复现审查的命令、观察、结果和证据路径。
- challenge-result.md：触发挑战时的短结论和证据路径。
- reinforce-result.md：需要补强时的修改摘要和运行结果。
- implementation-result.md：RED/GREEN、full 证据、回归、差异、提交和未解决项。
- verification-result.md：验证命令、regression scope、full 证据、结果、执行者、变体和阻塞。
- output.log：完整且脱敏的命令输出；体积较大时可按阶段分文件。

## Final audit records

每次最终审计记录放在 `round-[N]/final-audit/attempt-[K]/`，候选材料放在 `round-[N]/final-audit/attempt-[K]/inbox/`（临时 ID 使用 FA- 前缀，如 FA-001）。重跑时递增 attempt，保留旧目录，不覆盖历史扫描或复核结果。两份报告正文各用单独一行 `review_status: complete` 确认实际完成。未完成时填写 `partial` 或 `blocked`。第二阶段报告须包含 `## Reviewctl Audit Evidence` 及一个 JSON 代码块，内容采用轮末 `{ "full_suite": ... }` 结构。`full_suite.log` 指向该 attempt 的 `output-full-suite.log`。CLI 在登记时绑定本次 HEAD、两份报告和日志摘要。`state.json` 的每次尝试记录 `auditor`（审计代理身份）和 `new_issues`；已记录的 attempt 不允许覆盖，失败时从 `final_audit` 进入 `report` 并报告 INCOMPLETE。`new_issues=N` 必须在 adjudication 中对应 N 个 `source=final-audit`、`audit_attempt=K` 的 finding 记录；否则不能离开 adjudication 或 finalize converged。

日志不得包含未脱敏的凭据、个人数据或秘密。若实际运行输出含敏感信息，先清理再保存；记录关键片段和退出状态，避免把整份日志贴入代理回复。

## 审计材料的 Git 生命周期

证据即时写入独立目录。使用轮末复用时，集中在收尾阶段按项目约定单独提交审计材料，避免仅为证据提交改变被测 HEAD。实现修复提交只包含当前 finding 的产品代码、可行的项目回归测试及必要配置，不包含 .review-evidence/。若无法安全区分用户已有改动，不提交并在 `state.json` 记录阻塞。

**证据与代码的历史一致性**：修复 commit 引用的证据路径在该 commit 快照中不存在（证据在独立的评审 commit 中）。这是有意的设计取舍：避免混淆审计证据与产品代码边界。在 commit message 中使用相对引用（如"证据见 .review-evidence/round-1/R1-F001-SEC/"）帮助定位。checkout 旧修复 commit 时，需同时参考时间上相邻的评审 commit 获取完整证据。

评审取消时保留已有证据，除非用户明确要求清理。证据目录不应被全局忽略。
