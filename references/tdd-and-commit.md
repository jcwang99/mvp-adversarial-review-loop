# TDD、修复与提交协议

本文件是修复实现、TDD、提交和工作区冲突处理的唯一来源；阶段门禁见 `SKILL.md`，操作顺序见 `phase-playbooks.md` §3-§4。

## 实现代理串行约束

`<root>` 和文件命名见 baseline [项目测试契约](evidence-structure.md#项目测试契约)。正式修复一次处理一个 `active_finding`。实现代理返回结果后由主代理登记，完成该项验证或处置阻塞后再选下一项。若 baseline 开启 bounded，候选 worktree 的资格、预检与提升按阶段手册 §3.0 处理。

## 实现代理任务模板

```text
你只处理 finding [标准 ID，如 R1-F001-SEC]。
现状与证据：[主代理裁决]
必须重现的反例：[完整前提、步骤和期望/实际]
原始反例证据路径：[.review-evidence/round-[N]/R[N]-F[XXX]-[CAT]/ 中的 reproduce.* 或 manual-steps.md]（使用主代理分配的标准 ID）
验收断言：[可测试的行为]
允许改动：[文件/模块]
本次任务：[正式修复按下文执行 RED、GREEN、质量检查和 guard-commit；bounded 候选仅按阶段手册 §3.0 执行候选任务，交付候选 SHA、变更路径和预检日志]
禁止：[用户已有改动、无关重构、真实外部写入]

## 运行约定
- 从项目根目录运行，使用项目自身的测试框架、依赖、构建环境
- 项目测试套件使用项目本身的测试配置和数据机制
- 若需要验证修复前后状态对比的临时数据，可放在：.review-evidence/round-[N]/_testdata/impl-[finding-id]/
- RED、GREEN 和质量检查各保存到本 finding 的独立日志，遵循通用交接中的实跑日志规则。

## 正式修复输出约定
- 完整实现报告写入：.review-evidence/round-[N]/[标准 ID]/implementation-result.md
- 完整命令输出按每次执行分别写入 .review-evidence/round-[N]/[标准 ID]/ 下的新日志
- 返回修复摘要、命令与退出状态摘要、证据路径、提交哈希和未解决问题
- 不要在回复中粘贴完整日志，不要替其他 finding 改代码
```

## 测试范围分级

按 `SKILL.md` §1 的表选择 GREEN 和验证门禁。focused 用于复现及 batched 普通 P2/P3 修复提交前的正式回归测试，也可用于 progressive 验证；impacted 包含改动目标和传递反向依赖；fast 是 baseline 明确声明的普通风险快速套件。focused 不能替代原始反例重放，也不能把相邻测试目录当作逐项验证。每次 full 保留完整 feature 矩阵、长测清单和原始尺度。

- 提交前运行已声明的代码质量命令，记录 `quality_checks` 及适用的 `focused_suite`、`fast_suite` 或 `full_suite`。核对测试前后 tree、运行位置、clean 状态、计数、日志与实际提交。batched finding 登记多个正式测试路径时，GREEN 按路径分别运行 focused 并保存 `path_runs` 回执，确认每条命令只选择一个路径、每条日志有运行回执且至少通过一个测试。fast 的缩放须保留关键断言，记录遗漏语义。机器证据格式见 `evidence-structure.md`。
- **高风险触发 full**：构建/依赖清单（含锁文件、构建脚本和 workspace 配置）、公共 API、共享核心模块、认证/权限、数据 schema/迁移、并发/全局状态、feature flag、序列化、测试基础设施、调度/超时/重试、资源泄漏/长期稳定性，或改动跨多个 package、无法有把握判断影响范围。“测试基础设施”仅指影响多个测试的 harness、配置、fixture、helper 或测试运行器；在普通正式测试文件中新增一个用例不算。
- 聚焦命令按项目原生选择器限定模块、包、目标或用例。用构建图核实反向依赖闭包，无法判断时按高风险处理。
- 对依赖文件系统、数据库或服务端临时状态的测试，为每次运行使用隔离路径或框架支持的临时实例。不要让多个 attempt 复用 PID 派生的共享状态路径；遇到疑似陈旧状态时保留日志并用新隔离路径确认，不要清理归属不明的系统临时目录。

### 实现状态与 full 义务

| implementation_status | 实现阶段 full | 验证阶段 |
|---|---|---|
| `fixed`（含 manual fixed） | default/full-everywhere 提交前 full；progressive 普通风险 P2/P3 提交前 fast；batched 普通风险 P2/P3 提交前 focused；P0/P1/high 提交前 full | 复核 GREEN 证据并重放反例；P0/P1、高风险或 full-everywhere 必须重跑 full；普通 batched finding 编写相邻测试并登记 `batch_pending`，回归在轮末聚合 |
| `already_fixed` | 允许 `not_run` | 默认在当前 HEAD 重跑 full；普通风险 P2/P3 在 default/progressive 下，历史修复是已通过 full 的 baseline HEAD 的祖先且例外证据齐全时，可运行修复后反例和 impacted；batched 下仍须 full |
| `prepared` | 允许 `not_run` | 不走 pass，按 `blocked_by_user_changes` 记录 |
| `blocked` / `cannot_fix` | 允许 `not_run` | 不 pass，登记 unresolved |

若当前 HEAD 已通过反例，先核对原 RED、修复历史和覆盖同一断言的正式测试。确认 `already_fixed` 后无需再造提交。在实现报告引用原 RED，记录当前 GREEN 观察和未运行的门禁。主代理用 `record-implementation --id ID --status already_fixed --test PATH` 登记，能定位历史修复时附 `--commit SHA`。正式测试须已跟踪且暂存区、工作区均与 HEAD 一致，确实无法自动化时改用 `--manual` 并写明 Manual 步骤。独立验证按上表执行，缺历史 SHA 时不能用基线例外。

## RED-GREEN 循环与正式回归测试

1. **RED**：读取当前 `git status --short`，确认没有新的外部写入。
   - **读取临时测试文件**：检查 `<root>/reproductions/` 目录（由主代理在 adjudication 阶段从 candidates/ 移动而来）
   - 如果存在可运行的 reproduction 代码，直接运行验证问题存在；若是经批准的手工 finding，执行 `manual-steps.md` 并记录结果
   
   - **将复现测试合入项目正式测试套件**：
     - 读取临时 reproduction 文件的测试用例
     - 确定项目中合适的正式测试文件（如 `tests/auth.test.js`、`tests/api_test.py`、`tests/security_test.go` 等）
       - 根据被测模块路径、项目测试组织结构、命名约定临场判断
       - 不同项目情况不同，灵活选择最合适的测试文件
     - **复制**测试用例到正式测试文件（不是移动，临时文件保留）：
       - 调整导入路径、fixture 路径、断言库以符合项目风格
       - 在测试用例中添加注释标注 finding ID（如 `// R1-F001-SEC`、`# R1-F001-SEC`）
       - 合并到现有 describe/suite 块，或创建新的测试分组
     - `<root>/reproductions/` 中的临时文件 **保留不删除**（供 verification 阶段使用）
   
   - **运行正式回归测试**：
     - 运行正式测试文件中的 finding 回归测试
     - 保存按预期失败的输出（RED 证据）
   
   - **手工 finding 的处理**：对经确认无法自动化的手工 finding，执行 `manual-steps.md` 并记录环境、操作、结果和证据。回归测试策略：
     - 优先尝试为相邻可测路径添加自动化测试
     - **相邻可测路径示例**：
       - **UI 层问题 → 测底层 API**：手工"点击删除按钮后无确认提示" → 相邻可测"测试 DELETE /api/items/:id 端点的确认头或预检查逻辑"
       - **浏览器兼容性问题 → 测核心逻辑**：手工"某 CSS 在 Safari 渲染错误" → 相邻可测"测试生成的 HTML 结构和 CSS 类名是否符合预期"
       - **第三方集成问题 → 测 mock 层**：手工"真实支付网关回调超时" → 相邻可测"测试 mock 回调处理逻辑和超时重试机制"
       - **可访问性问题 → 测语义结构**：手工"屏幕阅读器无法识别某表单" → 相邻可测"测试表单元素的 ARIA 属性和 label 关联"
      - 若完全无法构造等价自动化测试：
        - 用 `record-implementation --manual` 记录，修复提交中说明理由并引用对应 finding 目录中的 manual-steps.md
        - verification-result.md 必须包含修复后的手工复测证据，由验证执行者独立执行步骤
        - 验证时可用 `--adjacent-reason` 说明无法生成相邻自动化测试；后续回归扫描中，该 finding 需要再次手工检查，或由主代理判断是否跳过并在报告中披露风险
   
   - 没有 RED 证据（自动化失败输出或手工复现记录）不得改实现

2. **GREEN**：实现满足验收断言的最小修复
   - 仅修改实现或存在契约错误的文档，保持测试断言不变。
   - 沿用项目现有抽象和错误处理，避免顺手升级依赖、重排格式或重写不相关模块
   - 修复后按 baseline tiering mode 运行 GREEN：default/full-everywhere 必须运行 full；progressive 普通风险 P2/P3 运行 Fast test command；batched 普通风险 P2/P3 运行 Focused test command 且仅选择本 finding 的正式测试路径。P0/P1、high 风险、主代理复现或 manual finding 运行 full。
     - finding 正式回归测试必须通过
   - progressive fast command 必须包含 baseline 声明的快速回归范围；batched focused 命令须精准执行全部登记的正式测试路径，且至少有一个测试通过
   - 在 `implementation-result.md` 记录实际门禁命令、退出码、测试时的 tree hash 和日志路径；门禁失败不得提交。progressive 轮末门禁按阶段手册 §5.2 登记
   - 不要为了让测试通过而删除/放宽断言、吞掉错误、跳过权限检查或把真实调用改成无条件 mock

3. **回归检查**：GREEN 门禁已覆盖其声明的测试范围；batched 普通 finding 的 full 留给轮末对最终 HEAD 统一执行。这里运行类型检查、lint、构建和适用的安全扫描
   - 高风险变更在验证阶段按“测试范围分级”重跑 full
   - 记录跳过项、失败项和环境限制，不把未执行写成通过
   - 核对 fast 实际覆盖的回归用例，未覆盖的正式测试由轮末 full 检查。

## 工作区与暂存隔离

正式修复的顺序为 RED → 修改并只暂存该项 → GREEN 和质量检查 → 写实现报告 → `guard-commit` → 提交 → `record-implementation` → 独立验证。提交前的 clean 指实际参与测试的内容与待提交的索引树一致。对照 `git diff`、`git status --short` 和运行前后的 `git write-tree`，排除未暂存源码及额外产物的影响。存在无法隔离的用户改动时按下文处理。提交后核对 `git rev-parse "HEAD^{tree}"` 与被测树相同。

bounded 只并行候选开发和预检。先提交候选，再在候选 HEAD 上预检。提升把候选应用到正式工作区和暂存区，随后从正式 GREEN 开始执行以上步骤。当前项独立验证并登记结束后再提升下一项。

实现代理在开始和提交前各执行一次 `git status --short`，对照基线检查 `git diff --cached` 和 `git diff`。只暂存当前 finding 的明确路径，禁止 `git add -A`、`git commit -am` 或直接取消、覆盖用户暂存。已有用户暂存时优先在独立 worktree 或临时索引中隔离修复，守卫和提交使用同一隔离索引。操作前须确认能分别保存和恢复用户的暂存版、工作区版及暂存状态，完成后逐项核对。无法确认时保留现场，按下文登记 `prepared` 和 `blocked_by_user_changes`。

进入 repair 时，`reviewctl` 在 `repair_baseline_index` 记录 HEAD、逐文件暂存差异和暂存版与工作区是否一致。若同一文件的两版不同（如 `MM`），即使修复块不重叠，`guard-commit` 也拒绝分块替换该文件。守卫只读，无法恢复已丢失的暂存内容。缺少基线、HEAD 变化、重叠或对齐有歧义、二进制或文件类型及模式变化时也会拒绝，禁止重建基线绕过检查。

### 工作区冲突处理

若同一文件同时含有用户改动和 finding 修复：

1. **实现代理停止并报告**：
   - 在 implementation-result.md 中记录冲突文件列表
   - 标记 `implementation_status: prepared`
   - 返回 `blocker: "user_changes_conflict: [文件列表]"`

2. **主代理判断是否能安全分块**：
   - 用 `git diff --cached -U5 -- <冲突文件>` 和 `git diff -U5 -- <冲突文件>` 分别核对暂存和未暂存改动
   - 进入 repair 时该文件已有不同的暂存版和工作区版，或无法确认两版均可保留时，直接按不能安全分块处理
   - **安全分块的条件**（必须全部满足）：
     - 用户改动和修复改动在不同函数或不同模块
     - 若在同一文件：修改间隔至少 3 行且无共享依赖（不涉及相同变量、类型定义、接口或函数调用）
     - `git add -p` 能清晰分离两类改动（每个 hunk 只包含一类改动）
   - **不能安全分块的情况**（任一满足即不能分块）：
     - 改动在同一函数内（无论间隔多少行）
     - 改动涉及相同的变量、类型定义、接口或相互调用
     - `git add -p` 的某个 hunk 同时包含用户改动和修复改动
     - 用户改动修改了修复涉及的函数签名、导入语句或依赖声明

3. **冲突解决流程**：
   - **能安全分块**：
     - 主代理在已隔离用户暂存的索引中执行 `git add -p -- <冲突文件>`，只暂存修复改动
     - 运行 `git diff --cached` 确认暂存内容不包含用户改动
     - 通过相同的 GREEN、质量检查和 `guard-commit` 后提交，由主代理登记 `fixed`
     - 在 implementation-result.md 记录："工作区冲突已通过分块暂存解决"
   - **不能安全分块**：
      - 实现代理先在 `implementation-result.md` 保存 RED 和下列建议，使用二级标题 `## Manual Merge Guidance`，供最终报告提取。
      - 主代理在 `adjudication.md` 记录冲突文件和分块结果，按阶段手册 §3.1 在 `repair` 内依次登记 `prepared` 和 `blocked_by_user_changes`。恢复时只补缺少的登记。

4. **手工合并建议要求**（blocked_by_user_changes 时必须提供）：
   - **冲突文件列表**：所有无法安全暂存的文件
   - **修复 diff patch**：`git diff` 输出（不含用户改动的部分），或清晰的代码片段
   - **建议步骤**：用户如何手工合并（例如：打开文件、找到第 X 行、插入代码片段、运行测试）
   - **验证方法**：用户合并后如何验证修复生效（运行哪个测试、预期结果）
   - **风险提示**：如果用户改动可能与修复冲突，明确说明冲突点

5. **最终报告处理**：
   - 存在 `blocked_by_user_changes` 且满足 `SKILL.md` §5 其余门禁时，报告 `CONVERGED_WITH_MANUAL_MERGE`
   - 单独章节（"需要手工合并的修复"）列出所有 `blocked_by_user_changes` 的 findings
   - 每个 finding 包含完整的手工合并建议（从 implementation-result.md 提取）
   - 章节开头警告："在完成手工合并前，不要部署此版本"
   - 这些 findings 不计入"未验证"统计，但必须明确披露

提交前至少执行：

```text
node "<skill-dir>/scripts/reviewctl.js" guard-commit --finding [ID] --test [PATH]
git diff --check
git diff --cached --stat
git diff --cached
```

纯 Markdown 修复（含 `test/`、`tests/` 下的文档）经确认无法自动化时，`guard-commit --finding ID --manual` 与 `record-implementation --id ID --status fixed --commit SHA --manual` 配套使用。保留非空 `manual-steps.md`，在实现报告 `## Manual` 记录修复前后观察。照常提交 GREEN、质量证据并由独立验证者复测。

`guard-commit` 会拒绝暂存 `.review-evidence/` 或 `<root>/`，并检查 finding 的 `implementation-result.md`、测试路径和源代码改动。检查秘密、凭据、生成物、日志和大文件没有被暂存。提交信息应包含 finding ID，推荐格式：

```text
fix(review): [ID] concise behavior being corrected
```

**提交内容必须包含**：
1. 源代码修复或文档契约修正
2. **项目正式测试文件的修改**（已合并 reproduction 测试用例）；若手工 finding 确认无法自动化，使用 `record-implementation --manual`，提交记录中说明原因、引用 manual-steps.md 路径，并列出已尝试的相邻可测路径（如有）
3. 必要的配置或依赖更新

**临时目录 `<root>/` 不提交到本次修复 commit**：
- 临时测试文件（`<root>/reproductions/`）保留在工作区，供 verification 阶段使用
- 修复 commit 只包含对应实现、文档及正式测试的修改
- 收尾按阶段手册 §7.3 清理，保留仍被引用的测试及数据

提交成功后由主代理运行 `reviewctl record-implementation --id [ID] --status fixed --commit [SHA] --test [PATH]`，由脚本更新 `state.json` / `findings.json` 和生成视图。若提交钩子失败，修复钩子报告的问题并重新检查差异；不要绕过钩子。

## 失败处理

- 聚焦测试没有按预期失败，或手工复现没有观察到预期现象：停止实现，由主代理重新确认 finding。只可撤销实现代理自己刚添加且与用户改动隔离的测试；无法安全区分时保留现场并报告，不能继续猜测实现。
- 修复后测试仍失败：区分代码失败、测试错误和环境故障，保留原始输出；最多做有理由的修正，不以无限重试代替诊断。
- GREEN 门禁失败：暂停后续低优先级 finding，判断是否为回归；必要时创建更高优先级 finding。progressive 的轮末 full 失败则保留门禁证据，重新进入 adjudication；修复后对新 HEAD 重跑。
- 需要架构改动、破坏性迁移、真实凭据或生产数据：停止并请求主代理确认范围；不得擅自扩大任务。
- 当前轮无法修复或环境阻塞时，先保存实现报告，由主代理按阶段手册 §3.1 登记 `cannot_fix` 或 `blocked`。CLI 同时标记 unresolved。
- 修复无法安全隔离用户改动：不提交，给出最小人工操作建议和阻塞证据。

## 主代理验收清单

新提交的 `fixed` 按下列清单验收。`already_fixed` 按上文核对历史和测试后直接交独立验证。

- RED 阶段失败证据与原始反例一致。
- **复现测试已复制到项目正式测试文件**；手工 finding 已添加可行的自动化回归测试，或使用 `--manual` 记录无法自动化的理由、已尝试的相邻可测路径、以及修复前后手工执行证据。
- 修复最小、可读、符合现有契约，且正式测试锁定回归；无法自动化的手工 finding 有明确理由和修复后复测证据。正式测试通过验证后如需改名，单独提交纯改名，保留原始报告和路径。CLI 沿 Git 第一父链逐次核对改名，每次都须为 `R100`，新路径仍须是正式测试。后续提交可追加用例。删除后重建或改名时同时改写内容均无法延续原验证记录。验证阶段产生的相邻测试留在 `<root>/verifications/`，在轮末批量执行；批测发现的缺陷转为正式 finding 后，其修复回归测试才进入正式测试套件。
- focused 和 GREEN 门禁的实际结果已记录；GREEN 证据包含命令、退出码、tree hash、workspace clean/run location、测试计数（total/passed/failed/skipped）和日志；失败/跳过没有被隐藏。progressive 的轮末门禁由主代理在 round_decision 单独验收。
- **提交只包含当前 finding 相关改动**，`git diff --check` 通过，用户改动未被覆盖。
- commit、测试、反例和 finding ID 已通过 `reviewctl` 写入 `findings.json` / `state.json`。
- **临时文件 `<root>/reproductions/` 保留在工作区**（不提交，供 verification 使用）。
