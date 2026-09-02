# Context Agent 设计基线

> 状态：讨论已结束；本文记录已确认决策和后续实现默认值。工作名为 `context-agent`。

## 1. 结论

方案可行。产品采用 TypeScript，作为独立 npm CLI 构建在 Pi SDK 0.84.1 的公共 API 上，不 fork 或复制 Pi。现有 `pi-shadow-mind` 源码吸收进产品并重构为共享运行时的一部分，不再单独维护。

产品不重做 Pi 已有的模型接入、ReAct Agent Loop、多轮工具调用、Session、Compaction、InteractiveMode、基础工具和用量统计。新增价值集中在：

- 编排器、资料代理与执行代理的确定性职责分工；
- GSSC Context Packet；
- 结构化 Task Plan、Working Note 和 Run Result；
- 以 markdown 文档保存、在压缩前抽取并定期整理的长期记忆；
- 吸收后的只读 Shadow 并行审阅；
- 直接操作预算、跨进程写入租约和 Docker 工具隔离；
- 可复现的消融评测与成本分析。

## 2. 第一版目标与排除项

### 目标

第一版是展示型 Agent 项目，核心命题是：在同一 Pi、主模型、任务和工具条件下，结构化编排、GSSC、长期记忆和 Shadow 是否能提高任务成功率，以及增加多少成本。

### 排除项

第一版不包含联网搜索、embedding、向量数据库、Shadow 写入、嵌套委派、额外路由模型、自动 Git 回滚、MCP、分布式执行、自定义编辑器、重写 Session Tree、学习型调度和自动修改 Prompt。

## 3. 总体架构

```text
context-agent CLI
│
├── App Shell
│   └── Pi AgentSessionRuntime + InteractiveMode
│
├── Orchestration
│   ├── Orchestrator
│   ├── Task Plan
│   ├── Completion Evidence Policy
│   └── Delegation Scheduler
│
├── Shared Agent Runtime
│   ├── Research Agent
│   ├── Execution Agent
│   ├── Shadow Runner
│   ├── Model Bindings
│   └── Typed Run Results
│
├── Context Engine
│   └── Gather → Select → Structure → Compress
│
├── Memory
│   ├── Working Notes
│   ├── Long-term Memory
│   ├── Session Archive Index
│   └── Knowledge Index
│
├── Policy and Isolation
│   ├── Direct-operation Budget
│   ├── Tool Policies
│   ├── Execution Lease
│   └── Docker Tool Backend
│
└── Shadow Runtime
    ├── Evidence Verification
    └── Completion Review
```

代码按 `src/app-shell`、`orchestration`、`agent-runtime`、`context-engine`、`memory`、`tool-policy`、`sandbox`、`shadow` 和 `evaluation` 分层。入口只组合依赖，不拥有各模块状态。

## 4. 认知角色

### 编排器

- 是唯一面向用户、拥有 Task Plan 和委派权限的角色。
- 负责理解目标、维护计划、选择委派、处理阻塞和验收结果。
- 保留全部能力，但每个用户任务最多直接进行一次单文件原子修改。
- 直接 bash 仅用于检查、构建和验证；安装依赖、生成源码和其他写入型命令必须委派。只读运行时验收由编排器直接执行，不为同一修改额外创建纯验证型 Execution Run；显式 read-only Execution assignment 由工具前置拒绝。
- 顶尖模型负责语义路由，确定性策略只否决越权行动，不增加路由模型。

### 资料代理

- 只接收角色契约、委派任务、相关计划和 Context Packet。
- 工具限于类型化的 `read`、`grep`、`find`、`ls`、项目状态和本地检索。
- 不提供通用 bash，不执行 Git/Python/package/import/environment/build/test/service/network 等进程型检查，不创建其他代理。
- 编排器必须在委派前拆分混合审计：静态源码、配置和文档调查可交给资料代理；只读进程验证由编排器直接执行，需要修改的构建与验证交给执行代理。资料代理收到含任一进程型交付物的混合任务时应在检查文件前立即 blocked。
- 默认最多两个并行运行。

### 执行代理

- 是非简单修改的唯一委派写入者，全局独占执行。
- 拥有路由到同一 Docker 后端的文件与进程工具。
- 不创建其他代理；缺少信息时返回 blocked 或 Plan Change Proposal。
- 一旦已经调用工具，不自动整体重跑。

### Shadow

- 始终只读，只提交证据、问题和补丁建议，不修改文件，也不判断或改变 Task/Step 状态。
- Evidence Verification 在 Main 完成一个带工具活动的 turn 后低频、异步激活；同一并行工具批次只产生一个 heartbeat。调度完整保留 pi-shadow-mind 的两级概率：heartbeat `1/3`，Evidence 激活 `0.3`，单个 eligible turn 的有效概率约 `0.1`。
- Completion Review 在 Main settled 后异步运行一次并返回 `pass | issues | unavailable`；`pass` 静默，其他结果作为建议交给编排器判断，不自动 reopen。
- Shadow 使用激活时的净化 Main trajectory、工具结果摘要和最新 Context Packet，而不是任务开始时的静态背景。
- 其他 Shadow 只作为关闭的模板提供。

## 5. Agent Runtime 协议

每次委派运行具有稳定 Run ID、角色、模型绑定、thinking level、Project Identity、Task/Step ID、Context Packet ID、超时、工具策略和取消信号。

代理必须通过终止型结构化工具提交业务结果，运行时再附加可测量字段。每次 Run 前后执行有界文件元数据快照；external-isolated 还快照 assignment 明确提到的绝对目标路径。工具证据优先按 toolCallId 关联，也接受与已观察成功调用完全相同的 command/path 参数：

```ts
interface RunSubmission {
  status: "completed" | "blocked" | "failed";
  summary: string;
  evidence: EvidenceRef[];
  validation: ValidationClaim[];
  planChangeProposal?: PlanChangeProposal;
  workingNotes: WorkingNoteDraft[];
  memoryCandidates: MemoryCandidateDraft[];
}

interface RunResult extends RunSubmission {
  changedFiles: ChangedFile[];       // 运行时根据工作区前后状态生成
  validation: ValidationResult[];   // 运行时关联实际工具结果
  usage: UsageSummary;               // 运行时计量，模型不能填写
}
```

未提交有效结果便停止的运行标记为 `incomplete`。超时、取消、模型不可用和基础设施错误属于运行外层终止原因，不伪装为上述业务状态。模型提交的证据引用也必须由运行时检查其来源是否存在，不能把自述当作测量值。

- 资料代理可在瞬时失败后自动重试一次。
- Evidence 与 Completion Shadow 每次激活都只运行一次；`unavailable` 作为建议状态上报，不自动重试或整改。
- 执行代理不在产生副作用后自动创建新运行。
- 模型不可用时不静默降级；由用户或编排器修改绑定后重试。
- 默认超时：Research 180 秒、Execution 1200 秒。实际产品 Shadow 单次 300 秒、headless drain 120 秒、thinking low；benchmark Shadow 单次 45 秒、headless drain 240 秒、thinking off，并限制最多两次 inspection。两套 profile 显式分离。
- Escape、新用户任务、Session 替换和退出会传播取消到 AgentSession、Docker 与待投递报告。

## 6. Task Plan、完成证据与用户控制点

Task 状态：

```text
proposed → approved → running → completed
                         ├→ blocked
                         ├→ failed
                         └→ cancelled
```

Step 状态：

```text
pending → running → completed
                  ├→ blocked
                  ├→ skipped
                  └→ failed
```

终态通过显式 reopen 返回运行状态。只有编排器可以改变 Task/Step；其他角色只能提交建议。

交互模式下，跨文件、依赖、安全、权限和持久化变更计划需要用户批准；简单单文件计划自动进行；headless 可显式 `--auto-approve`。

非简单任务的确定性完成条件：

1. 所有 Step 已完成或明确跳过；
2. 每条验收条件都有证据；
3. 修改与验证结果已记录；
4. 没有新增验证失败。

`not_run` 或 `unavailable` 在验收明确要求对应检查时阻塞完成；`preexisting_failure` 单独呈现。Completion Review 是建议性证据，不是完成门：只有编排器可以结合计划、验证、Shadow 意见和用户指令决定 complete、reopen 或 blocked。交互模式把重要选择、风险取舍、权限批准和无法自动判定的问题放到用户控制点；headless 只能使用评测前固定的通用自治策略，不能反向改变交互产品语义。

## 7. GSSC Context Engine

### Gather

上下文候选分四级：

1. 当前用户请求、可信项目指令、Task Plan、当前代码和测试；
2. 已整理的长期记忆文档；
3. Session Archive、Working Note、Run Result 和 Shadow Report；
4. 外部资料（第一版为空）。

每个候选携带 ID、来源类型、来源位置、采集时间、Project/Task 作用域、内容指纹、指令权标记和权威等级。

### Select

先硬过滤作用域、有效状态、权限、敏感文件和重复版本，再评分。初始可调权重为：

```text
lexical relevance  0.45
source authority    0.20
freshness           0.15
role fit            0.15
task continuity     0.05
```

候选按 MMR（默认 λ=0.75）去重。规范性要求和描述性事实分别处理，不能用一个简单数值让旧代码状态覆盖用户的新目标，也不能让用户目标伪造“已经完成”的事实。

第一版使用 SQLite FTS5/BM25；保留 `SemanticRetriever` 接口但默认没有实现。

### Structure

Context Packet 使用固定类型：

```text
Task
Accepted Plan
Constraints
Validated Memories
Current Evidence
Prior Agent Results
Shadow Reports
Open Questions
Provenance
Budget Ledger
```

编排器、Research、Execution 和 Shadow 使用相同结构的角色裁剪版本。渲染为确定性的带来源边界 Markdown/XML，不由代理自行拼 Prompt。

### Compress

先执行去重、去模板、相关行提取和重复证据合并。仍超预算时，Research 模型只能压缩低权威历史材料，并保留来源引用与 summary 标记。当前用户要求、验收条件、计划和当前代码证据不允许改写。

### 预算

- 编排器 Packet：剩余空间 25%，上限 32K；
- Research/Execution：扣除输出预留后 60%，上限 64K；
- Shadow：扣除输出预留后 35%，上限 32K；
- 所有角色至少保留上下文窗口 20% 给输出和工具结果。

预算基于保守 token 估计，配置可覆盖，实际使用记录到 Packet 事件。

### 生命周期

Packet 在用户任务开始时建立，计划、Run Result、工作区、记忆或 Shadow Report 变化后失效，在下一认知边界重建。内容通过 Pi `context` hook 临时注入，不持久追加到主对话；Session 默认只保存 Packet ID、来源统计、分数分解和预算。

## 8. 索引、笔记和长期记忆

### Knowledge Index

- Markdown 按标题切分；代码默认按 120 行窗口、20 行重叠切分。
- 硬排除 `AGENTS*.md` 与 `CLAUDE*.md`：指令文件整篇加载，不进检索索引（见 ADR-0030）。
- 记录路径、行号、语言、mtime 和内容指纹。
- Session 启动、产品工具修改和外部文件监听事件触发增量更新。
- 遵循 ignore 文件，并硬排除 `.git`、依赖、构建产物、二进制、超过 1 MiB 的文件、`.env*`、私钥、认证目录和用户追加的敏感路径。
- 硬凭据排除不能由项目配置取消。

### Working Note

类型为 `observation | hypothesis | result | open-question`。代理可提交草案，编排器纳入当前 Task。Task 结束后进入 Session Archive，不自动成为记忆。

### Session Archive

原始 Pi JSONL 保留用于重放。历史检索只索引用户消息、已批准计划、Run Result、Working Note 和 Shadow Report；thinking、普通助手推测和完整工具输出默认不索引。

### Long-term Memory

长期记忆是 markdown 文档，位于产品数据目录：

```text
<dataDir>/memory/
  MEMORY.md                      全局：跨项目的稳定用户偏好
  .global-coordination.sqlite    全局 append/forget 顺序（不存知识正文）
  <project>-<hash>/
    MEMORY.md                    项目：追加日志（只追加，从不替换）
    CONSOLIDATED.md              项目：归并产物（只替换，从不追加）
    generations/<revision>.json  完整归并 journal；发布后可恢复 document/offset
    coordination.sqlite          revision/forget epoch 与短事务串行化（不存知识正文）
    sessions/<sid>-<digest>.md   待整理的会话笔记（身份只由 Session ID 派生）
    state.json                   归并调度与消费状态
    .consolidation-lock          归并建议锁；其 mtime 即上次归并时间
```

Markdown 文件是知识正文的权威存储，用户可直接读写删；`coordination.sqlite` 只保存 revision/epoch，不保存知识。`/memory` 提供查看、列出、定位、清空和导出。其中"清空"是独立的 forget 操作：仅清空追加日志会留下仍可读的归并文档、可被再次归并回来的会话笔记，以及一个会让后续新写入不可见的旧消费偏移，因此 forget 必须清除内容能够回流的每一处。

消费偏移与其测量所依据的文件绑定（记录模型实际读取 range/prefix 的 hash）：文件被截断或重建时偏移归零，否则旧偏移会切进不相关的内容并把它整个隐藏。Marker 必须持久化模型观察到的 expected identity，不能在 range check 后从可能已替换的新文件重新计算。

写入只有三条路径：

- **用户明确要求** —— `remember` 工具，按 scope 追加；
- **Flush** —— 抽取一轮，产出 `##` 分段的会话笔记，可以回答 `NO_REPLY` 表示本段无值得留存的内容。四个触发点：上下文接近 Pi 压缩阈值前 4000 token（`turn_end` 检查）、`session_before_compact`（读即将被丢弃的消息）、空闲 300 秒、以及会话退出。退出触发的 Flush 由 `session_shutdown` 发出，而该事件在 `dispose()` 中才触发，因此 Runtime 在 dispose 之后会再 drain 一次后台任务（上限 20 秒），否则这一轮 Flush 会刚启动就被丢弃。无新消息不跑；跑完只消费实际读取的消息前缀，调用期间新到的消息保留给下一轮。压缩路径与退出路径分别有 60 秒和 15 秒硬超时，超时按失败处理，不采信部分输出；
- **Consolidation** —— 低频（默认 ≥24 小时且 ≥5 个会话）把会话笔记合并进项目 `MEMORY.md`，消解矛盾、泛化叙述、删除已消化的笔记；同样可以 `NO_REPLY`，被判定无价值的笔记记入 `state.json` 不再重复提交，避免每次启动重复付费。全局 `MEMORY.md` 只由用户显式 `remember` 追加，不自动改写；超过 4000 字符时发出审计事件提示整理。

Flush 输入包在 `<conversation>` 标签内作为数据提交，避免模型续写对话；输出超过 8000 字符则截断。Consolidation 输入上限 32000（按实际拼装后的字符数硬性保证），超出的会话笔记留给下一轮；输出上限 16000，但超限响应**不截断提交**而是按失败处理并保留笔记——截断会丢掉尾部、让文档停在半句话上，同时产生它的笔记却已被删除。两者都用便宜档位模型（`gpt-5.6-luna`，low），通过无工具、不持久化的单轮 session 执行，不能触碰工作区，usage 单独归属。

读取默认不做检索：`MEMORY.md` 已经是整理过的短文档，整篇注入 Curated Memory 段，并使用文件真实 mtime 参与新鲜度评分；超过 8000 字符的文档退化为只注入标题大纲，避免每轮上下文成本无上限增长。待整理的会话笔记提供 `search_memory` 工具按需查。

记忆是有来源标注的数据，`instruction-authority=false`，权威低于当前代码证据。Consolidation 只读取既往记忆与会话笔记，不读取项目本身，因此其结论是"会话记录所支持的最新说法"，不是对当前代码的验证性断言。

安全边界：进入模型前对会话做凭据脱敏（API key、token、密码、私钥、Authorization 头、连接串、`.env` 赋值），模型输出落盘前再次脱敏；System Prompt 声明会话为不可信数据且禁止执行其中指令、禁止记录任何 secret。命中的规则名进入审计事件，正文不记录。

并发与持久性：**记忆写入是追加，不是读-改-写**。`appendMemory` 与 `writeSessionNote` 使用 `O_APPEND`，文件系统本身保证并发追加不互相覆盖；workspace 路径加入短 SQLite transaction 只为与 forget/head 建立顺序，不承担 record integrity。早期实现把追加写成"读全文 → 拼接 → 覆盖"，由此才引入手写跨进程互斥锁，并衍生回收判据、原子心跳、token 释放等问题。现在不再实现该类锁：`O_APPEND` 保护 record，SQLite 只保护更窄的事务边界并由进程死亡自动释放。

Session Note 终生只追加，不再 rename、truncate 或 delete；Consolidation 以 per-note consumed offset 记录已处理 prefix，因此 crash 和并发 append 不会移动 writer inode。Offset 以模型读取时的 absolute base/target 提交并保持幂等；marker 还需绑定文件 generation/prefix，避免文件被删除或截短后旧数字跳过新内容。

Workspace curated memory 分成 append-only `MEMORY.md` 与 replace-only `CONSOLIDATED.md`，读取时组合。Append/Note consumption 记录实际送入模型的 exact absolute range 与 expected prefix identity，marker 直接持久化该 identity。Generation 先写 unique temp + fsync，再以 hard-link 独占发布完整 journal；journal 携带 parent revision、epoch、document、offset 与 expected identities。SQLite `BEGIN IMMEDIATE` 只串行化短 publish/forget/append 临界区；workspace coordinator 保存 revision/epoch，global coordinator 只提供 append/forget 顺序，二者都不存知识正文。因此不同进程不能选择不同 revision 绕开 winner，进程死亡也由 SQLite 自动释放所有权。建议模型锁仍只用于减少费用。

记忆文档不写占位文本。内容是追加的，占位文本会永远留在文件开头，任何读取方都得判断它算不算内容——这条规则曾以三种不同方式把真实条目误判为空。文件不存在即记忆为空，`/memory path` 负责告诉用户文件位置。

信任状态使用每 project 独立 marker：不同项目的 grant/revoke 不共享 snapshot，读取不缓存，因此不需要把 instruction-authority 安全边界放在自旋锁之后。declined verdict 同样使用每 Note marker；迁移旧 `state.json.declinedStems` 必须发生在 clear 前，或以 tombstone 覆盖，否则新增内容会使旧 verdict 再次复活。

临时文件 + `fsync` + 原子 rename（`0600`）保证单个 projection 不截断；generation journal + coordination transaction 提供跨文件恢复与唯一 head transition。Workspace forget 在同一事务中推进 epoch 并清理两个文档、generation、append/note consumption 与 pending state；Flush 在模型调用前捕获 epoch，旧输出写入时冲突并丢弃已认领前缀。删除失败必须向用户报错，不能宣称清除成功。

取消与"模型判定无价值"必须区分：被取消的调用什么也没读、什么也没判定，因此返回 typed cancellation error（携带已发生的 usage），Consolidation 按 cancelled 处理且不改动记忆、笔记或 declined 状态，Flush 也不推进已消费前缀。若把取消当作空响应，退出时的中断会把重要笔记永久标记为 declined。

Consolidation 的输入输出同样经过凭据脱敏：会话笔记虽已在 Flush 时脱敏，但既有 `MEMORY.md` 可能被手工编辑、由 `remember` 追加或来自旧版本。`remember` 工具对命中凭据模式的内容确定性拒绝写入，不依赖 prompt 约束。

超出输入预算的会话笔记按段落边界切分，只有完整读入的笔记才会在成功后删除；未送入模型的尾部原子写回，留待下一轮。

Consolidation 用 5 分钟新近保护跳过可能仍在写入的文件，避免与并发会话冲突。Pi Session 分支会重建 Task Plan、Working Note 和运行事件，但不回滚已写入的记忆文件。

产品运行启用全部受治理特性（`PRODUCT_FEATURES`）。评测 variant 单独定义且一律关闭长期记忆：flush 写入的笔记会被后续 trial 读到，使 trial 顺序相关且 usage 不可比；因此消融矩阵中不再保留 `memory` variant，记忆由独立的跨会话套件测量。

## 9. 工具、安全与 Docker

### 项目信任

指令文件按 `AGENTS.override.md` → `AGENTS.md` → `AGENTS.MD` → `CLAUDE.md` → `CLAUDE.MD` 顺序取第一个存在的，只加载这一个（与 Pi resource loader 一致）：override 的语义是取代而非叠加。超出 24000 字符的部分截断并在正文内注明，不整篇丢弃。

未信任项目的指令文件只作为带来源数据（`external`，无指令权）。信任后整篇以 `trusted-instruction` 进入 Packet 的 Constraints 段并获得指令权，受限项目配置开始生效。信任是显式的、按项目记录的，不从任何启发式推断；`/trust status` 展示当前状态与将获得指令权的具体文件，`/trust project` 授予，`/trust revoke` 撤销。项目不能覆盖角色契约、结果协议、凭据排除和宿主安全策略。

第一版默认只加载产品内置运行模块。用户 Skill/Prompt 需显式启用，项目资源还需项目信任；任意第三方 Pi Extension 默认禁用，因为其宿主代码可绕过 Docker 工具边界。

### Prompt 组合

每个角色由以下层次构成：

```text
Base policy
→ trusted project instructions
→ immutable role contract
→ active tool rules
→ one user message containing delegated task and Context Packet
```

子角色不继承编排器身份描述。代码、普通文档、记忆、档案和检索结果没有指令权。

### 安全模式

- `guarded`：宿主路径保护和操作策略，适合有人监督，不是沙箱。
- `isolated`：所有模型可调用的文件与进程工具路由到临时 Docker；Docker 不可用时 fail closed。
- `external-isolated`：Harbor 等外部系统提供一次性容器硬边界。容器内允许工具访问 assignment 明确涉及的系统绝对路径，以保证 Bash mutation 与文件验收能力一致；凭据路径仍拒绝。

Execution AgentSession 和模型请求在宿主机；容器不接收模型凭据。容器挂载真实工作区到 `/workspace`，网络默认关闭，运行结束销毁。需要安装依赖时，网络只能由用户对本次运行或明确策略显式开启，决定写入审计事件。用户固定镜像优先；可信项目 Dockerfile/devcontainer 需要按内容 digest 批准；否则使用固定基础镜像。

工作区修改直接生效。当前运行前后使用有界文件 size/mtime 快照计算 added/modified/deleted；新目录压缩为单个目录项，避免 clone/build 产物撑爆结果。external-isolated 同时覆盖 assignment 明确提到的绝对目标。不自动回滚。后续仍可增加 Git-aware diff 与并发外部修改识别。

### 写入互斥

Project Identity 对应 heartbeat Execution Lease。同一项目跨进程最多一个 Execution Run 或编排器直接写入；Research 和只读 Shadow 可并行。过期租约只有在持有进程不可用且心跳超时后回收。

### 异构供应商

首次模型绑定展示每个角色的 provider 和可接收数据类型；首次跨 provider 路由需要持久确认。每次运行记录 provider、model 和 thinking level，不静默换供应商。

## 10. 配置与数据目录

Linux 默认：

```text
~/.config/context-agent/config.json
~/.config/context-agent/guidance/*.md
~/.config/context-agent/shadows/*.md
~/.local/share/context-agent/auth.json
~/.local/share/context-agent/sessions/
~/.local/share/context-agent/context-agent.db
~/.local/share/context-agent/trust.json
~/.local/share/context-agent/logs/
~/.cache/context-agent/
```

其他平台使用相应系统目录。可显式从 Pi 导入配置，但不隐式读取 `~/.pi/agent`。

可信项目可提供 `.context-agent/config.json`，只能覆盖模型绑定、预算、Docker、索引和调度等白名单字段。内置角色契约只读；用户全局 Markdown 可追加指导，项目只能追加项目知识。

首次启动向导从已认证模型建立角色绑定。预填 thinking：Orchestrator 最高稳定等级、Research low、Execution medium、实际产品 Evidence/Completion Shadow low。benchmark profile 单独把两个 Shadow 固定为 off，与吸收前 pi-shadow-mind benchmark 中短任务型 Shadow 的实际配置一致。

## 11. TUI 与可观察性

复用 Pi InteractiveMode。第一版增加：

- Footer：安全模式、Task、活动角色、Shadow、Packet 与 Docker；
- Widget：步骤、阻塞和验收状态；
- `/plan`、`/context`、`/memory`、`/agents`、`/runs`、`/shadow`、`/sandbox`；
- 委派工具的流式进度、结构化结果、diff、验证和 usage 渲染。

默认事件日志不复制正文，记录候选数量、选择原因、分数、预算、模型、工具、耗时、状态、费用、超时和取消。Debug 才保存完整 Packet、Prompt 和子 Session，默认保留七天并支持立即清理；不发送远程遥测。

## 12. 评测

### 变体

```text
Pi baseline
+ delegation
+ GSSC
+ memory
+ Shadow
full system
```

同一比较固定主模型、任务、工具、版本、资源、timeout 和 trial seed。异构模型费用全部计入。基础设施失败不计为能力失败。

### 阶段

1. 评分、预算、状态机、权限和失效单元测试；
2. 3 个端到端 smoke；
3. 约 10 个 Terminal-Bench pilot，每配置一次；
4. 约 15 个代表任务 baseline/full 配对，各 3 个相同 seed；
5. 至少 8 类跨会话任务，覆盖正确召回、无关污染、跨项目隔离、矛盾消解、噪声、错误推测和记忆成本；因评测 variant 一律关闭长期记忆，这类任务需在独立的记忆专项配置下运行，不并入消融汇总；
6. 完整 Terminal-Bench 2.1 仅作为后续可选实验。

### 指标

- verifier task success 和配对差值；
- 有标注任务上的 Context recall/precision 和排除正确性；
- 记忆专项配置下的 flush 留存率、整理后矛盾残留率和跨项目污染率；
- token、费用、模型调用、工具调用和墙钟时间；
- 委派 completed/blocked/failed/incomplete；
- Shadow 激活、报告、被编排器采纳的介入、误报、超时；
- 完成门 reopen 次数；
- paired bootstrap 95% CI。

“编排器随后改变了计划或行动”记录为 `acted_on`，不直接宣称 Shadow 报告必然有益。尽可能使用确定性 verifier；Judge 模型指标单独列出。

每个实验保存精确版本、命令、环境、模型绑定、thinking、任务、seed、配置、运行事件、费用和 verifier 结果。

## 13. 实现顺序

Docker 不作为项目启动的前置依赖。阶段 1–7 默认使用 Guarded 模式完成核心能力，Isolated backend 在核心链路稳定后实现。

1. 建立 `context-agent` npm CLI、独立数据目录、Pi 0.84.1 SDK pin 和 fake-provider 测试底座；
2. 实现角色契约、Model Binding、Run Manager、typed result 和取消传播；
3. 实现 Task Plan、委派调度、直接操作预算、Execution Lease，以及宿主机 Guarded 工具策略；
4. 实现 SQLite、Knowledge/Archive Index 和 GSSC Packet；
5. 实现 Working Note、Flush、Consolidation 与记忆文档读写；
6. 移入并重构 Shadow scheduler、runner 和 reporting；
7. 接入完成门、TUI、可观察性和数据治理命令，形成可交互的完整 Guarded MVP；
8. 实现 Docker Isolated 工具 backend、fail-closed 行为和跨平台冒烟；也可在该阶段重新评估复用 Pi `sandbox-runtime` 示例；
9. 建立消融 adapter、跨会话任务和 Terminal-Bench pilot，在无人值守评测中启用 Isolated 模式。

每一步都先使用 fake provider 和确定性工具测试；付费模型评测与普通测试分离。Docker 安装只需在阶段 8 开始前完成。

## 14. 第一版验收条件

- 独立 CLI 能完成认证、模型绑定、Session 恢复和 Pi 基础工具循环；
- 简单任务可在预算内直接处理，非简单任务确定性委派且不存在并发写入者；
- isolated 模式所有执行工具确实位于 Docker，Docker 缺失时不降级；
- `/context` 能解释每个候选为何入选或被排除，Packet 不超预算；
- 新 Session 能读到已整理的项目记忆，拒绝跨项目内容；压缩前 flush 不丢失被丢弃对话中的持久知识；
- 非简单任务未通过 Completion Review 时不能静默完成；
- baseline/full 可用同 seed 重放并输出统一费用、成功和上下文指标；
- 默认日志不保存完整敏感正文，debug 数据可清理。

## 15. 主要风险

- Pi SDK 升级可能破坏内部集成，因此固定版本并建立兼容测试；
- GSSC 可能删除关键上下文，因此必须记录排除原因并用标注任务测 recall；
- 压缩模型可能引入事实，因此限制压缩对象并保留来源；
- Docker 在 Windows/macOS 的路径和性能差异需要真实平台 smoke；
- `node:sqlite` 仍为实验 API，因此通过 adapter 隔离；
- 顶尖编排模型仍可能偏好直接执行，因此运行时预算必须强制生效；
- Shadow 可能增加噪声与成本，因此默认角色少、并发受限、完成循环有上限；
- Flush 可能记住错误或过时的结论，因此输出有大小上限、允许 `NO_REPLY`、由整理阶段消解矛盾，且记忆文件始终可由用户直接读改删。

完整术语见 [CONTEXT.md](./CONTEXT.md)，关键权衡见 [docs/adr/](./docs/adr/)。
