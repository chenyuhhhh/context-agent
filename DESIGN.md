# Context Agent 架构设计 (v0.2)

> 状态：v0.2 基线（`refactor/v2-harness-core`）。围绕**高可靠 Agent 运行时系统工程**与**以实证做减法的精简架构**两大主线收敛。

## 1. 核心定位与设计哲学

`context-agent` 作为独立 CLI 构建在公共 Pi SDK `0.84.1` 之上，不重做模型接入、基础 ReAct 循环或 TUI 渲染，而是解决裸 Agent 在真实工程场景中的四个系统级短板：

1. **进程级安全与持久化防投毒**：用 Linux `bubblewrap` (`bwrap`) 挂载/网络命名空间与 `.git/hooks` 写保护替代可轻易被 `python -c` 绕过的正则黑名单及笨重的 Docker 容器；
2. **无官僚税的上下文卸载与并行隔离**：把“何时直接改、何时拆任务”的语义决策交给前沿模型与精炼 Orchestration Skill，把**非递归子会话、只读内核沙箱、Git Worktree 并行隔离、工具退出码与真实 diff 独立核验**留在运行时强制执行；
3. **指令权隔离的最小上下文包（Context Envelope）**：只注入模型无法自行拉取的三类信息（当前任务、显式授权的项目指令文件、已整理记忆及代码漂移警告），不做预检索，不保留伪造的词面打分；
4. **多进程崩溃安全 + 代码接地的分层长期记忆**：保留经 12 轮并发/SIGKILL 对抗复审打磨的追加日志与 SQLite 纪元栅栏存储底座，上层补齐**基于真实工作区路径/符号的陈旧度校准（Memory Grounding）**、**`CONSOLIDATED.md` + `topics/*.md` 分层溢出组织**，以及 **SQLite FTS5 (`bm25` + 时间衰减 + MMR) 按需检索**。

---

## 2. 总体架构

```text
context-agent CLI
│
├── App Shell (src/app-shell/)
│   ├── Pi AgentSessionRuntime + InteractiveMode / PrintMode
│   ├── Explicit Per-Project TrustStore (/trust project | revoke)
│   └── Orchestration Skill Prompt + Slash Commands (/context, /memory, /sandbox, ...)
│
├── Context Envelope & Compaction Ledger (src/context-engine/)
│   ├── Minimal Non-Fetchable Injection (Task + Instruction File + Curated Memory)
│   ├── Explicit instruction-authority Boundary & XML Escaping
│   ├── Live Code-Grounding Drift Warnings (<grounding-drift>)
│   └── In-Session Compaction Ledger v2 + recall_output (default on)
│
├── Delegation & Worktree Isolation (src/orchestration/ + src/agent-runtime/)
│   ├── Parallel Research Subagents (bwrap read-only VFS + unshared netns, safe bash/git/python)
│   ├── Worktree-Isolated Execution Subagents (concurrent detached git worktrees + patch capture)
│   ├── Shared Execution Lease (cross-process heartbeat lease for in-place mutations)
│   └── Independent Run Verifier (git diff / snapshot changedFiles + toolCallId exit-code check)
│
├── Kernel Process Sandbox (src/sandbox/ + src/tool-policy/)
│   ├── BubblewrapSandbox (--ro-bind /, --unshare-pid, --unshare-net, shared workspace scan + home deny-list)
│   └── Shared Git Protection & Host GuardedToolPolicy (symlinked root .git refused; all .git entries & existing protected paths RO; nlink>1 refusal)
│
├── Durable & Code-Grounded Memory (src/memory/)
│   ├── Crash-Safe Store (O_APPEND MEMORY.md + CONSOLIDATED.md + topics/*.md + coordination.sqlite)
│   ├── Dual-Pass Secret Redaction & Bounded Pre-Compaction / Shutdown Flush
│   ├── Code-Grounded Consolidation (verifyMemoryGrounding prunes deleted paths & symbols)
│   └── Hybrid Search Index (SQLite FTS5 bm25 × source weight × session half-life decay + MMR)
│
└── Reproducible Evaluation (src/evaluation/ + evaluation/)
    ├── Paired Terminal-Bench Ablations (pi-baseline | single-agent | delegation | full)
    └── 9-Scenario Cross-Session Memory, Grounding & Security Benchmark
```

---

## 3. 关键子系统设计

### 3.1 内核级进程沙箱、宿主文件工具策略与 Safe-Git (`src/sandbox/`, `src/tool-policy/`)

- **`read-only` 档位（用于 `Research` 子代理）**：
  - `/` 与工作区（即使位于 `/tmp` 下）全部以 `--ro-bind` 只读挂载，启用 `--unshare-pid`、`--die-with-parent`、`--unshare-net` 断网与 `--tmpfs /tmp`。
  - 彻底消除了早期版本因正则无法拦截 shell 写入而禁止 `Research` 使用 `bash` 的缺陷：现在 `Research` 可以安全执行 `git log`、`git diff`、`git blame`、`python3 -c` 分析脚本，任何写文件或联网尝试均在内核 VFS/socket 层直接返回 `EROFS` / `ENETUNREACH`。
- **`workspace-write` 档位（用于 `Orchestrator` 与 `Execution`）**：
  - `/` 只读，仅当前工作区（或独立 Git Worktree）`--bind` 可写，默认 `--unshare-net`（仅 `--sandbox-network` 显式放行）。
  - **Git 元数据与既有受保护路径只读覆盖（`resolveGitProtection` 共享解析）**：
    - 若工作区根目录 `.git` 为符号链接，则 fail-closed 拒绝启动沙箱（`read-only` 与 `workspace-write` 均拒绝）并拒绝宿主写入。工作区树内**任意层级名为 `.git` 的条目**（主仓库 `.git/`、linked worktree 的 `commonGitDir`/`worktreeGitDir`/`.git` 指针文件、子模块 `sub/.git` gitfile、嵌套独立仓库 `nested/.git/`）均在沙箱内 `--ro-bind` 只读挂载（嵌套路径先钉固父目录）并在宿主 `edit`/`write` 中拒写；每个嵌套独立 `.git/` 仓库配置及子目录工作区中的父仓库子模块配置均经同一套 `resolveGitProtection` 例程解析。
    - 经由统一 `resolveGitProtection` 解析出的**启动时已存在**的受保护路径——包括 `core.hooksPath` 与 `core.attributesFile`（均先解析符号链接真实路径再做工作区内判定，保护词法路径与解析目标，涵盖指向工作区内的外部符号链接）、`[include]`/`[includeIf]`（含符号链接目标）、子模块相对路径及嵌套仓库配置、配置了驱动时的 `.gitattributes`、`.husky`、`.gitmodules`、`.context-agent`——均先做递归符号链接、特殊文件（FIFO/设备/socket）及硬链接（`nlink > 1`，仅对 `.git/objects/{pack,<2-hex>}` 豁免硬链接计数）校验与父目录 `--bind` 钉固，再叠加 `--ro-bind` 只读挂载（若 `.husky`/`.gitmodules`/`.gitattributes`/`.git/hooks` 等受保护路径自身为符号链接，则 `captureProtectedPathIdentity` fail-closed 拒绝启动沙箱）。
    - 宿主 `GuardedToolPolicy`（以及 `validateWorktreePatch`）消费同一份 `resolveGitProtection`（含 `workspaceProtectedPaths` 及 `.husky`/`.gitmodules`/`.gitattributes`/`.git/hooks` 指向工作区内的符号链接目标）结果，对 `edit`/`write` 目标额外拒绝符号链接、特殊文件及 `nlink > 1`（`"file has multiple hard links"`），且在获取 `ExecutionLease` 后重跑一次 `policy.authorize`。
  - **单一工作区敏感扫描与凭据遮蔽（`sensitive-paths.ts`）**：
    - `BubblewrapSandbox` 与宿主 `read`/`grep`/`find`/`ls`（以及 `createLocalEvidenceVerifier`、`local-measurement.ts`）共享同一套敏感分类器与实时工作区扫描结果（`collectWorkspaceSensitivePaths`，含对 `.git/` 目录跳过直接子目录 `objects/` 的有界扫描，以及在 `checkReadAccess` 上始终执行的词法敏感名检查）：覆盖 `.env` 变体（`.env_*`/`.env-*`/`*.env`）、密钥库扩展名（`*.p12`/`*.pfx`/`*.p8`/`*.jks`/`*.keystore`/`*.kdbx`/`*.ppk`）、`.htpasswd`/`.netrc`/`.npmrc`/`.pypirc`/`.git-credentials`/`auth.json`/`tokens.json`、默认敏感的 `*.key`（仅当内容在 256 KiB 内且明确为公钥或证书时放行）、含 PEM 或 PGP 私钥块（前 256 KiB）的 `*.pem`/`*.crt`/`*.asc`、含 `"private_key"` 字段（前 256 KiB）的 service-account JSON、敏感名称指向工作区外的符号链接、以及 `.docker -> realdocker` 等目录符号链接别名。所有敏感内容嗅探、git 配置解析与宿主 `guarded-grep` 均以 `O_NOFOLLOW | O_NONBLOCK` + `fstat` 校验常规文件，拒绝 FIFO/设备节点/socket 以防阻塞（宿主 `read`/`edit`/`write` 由 `GuardedToolPolicy` 在打开前通过 `lstatSync` 拒绝特殊文件）。
    - 扫描同时记录工作区内每个敏感常规文件的 `(dev, ino)`：宿主 `read`/`grep`/`find`/`ls` 按 `(dev, ino)` 拒绝任何硬链接别名；`bwrap` 在工作区内发现敏感文件 `nlink > 1` 时 fail-closed 拒绝启动。家目录侧叠加常见凭据存储、shell 历史与代理工具状态目录的 deny-list。
  - **宿主机 `safe-git` 隔离（`src/tool-policy/safe-git.ts`）**：
    - 要求宿主机 `git >= 2.31`（否则 fail-closed）；仅放行本地非网络子命令白名单，按空白名单拒绝子命令前任意全局选项（如 `-c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`-C`/`--namespace`），清空所有继承的 `GIT_*` 环境变量并强制 `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`；全部基线与动态发现的配置中和均通过环境变量 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` 传递（移除 `-c` 路径，避免含 `=` 的子节名解析歧义，发现含换行或 NUL 的键时 fail-closed），禁用 `core.hooksPath`、`core.attributesFile`、`core.alternateRefsCommand`、`core.gitProxy`、`log.showSignature`、`gpg.{,openpgp.,x509.,ssh.}program`、所有 `filter`/`diff`/`merge` 驱动与 URL 级 `credential.<url>.helper`；`git worktree add` 必须使用 `--no-checkout` 且禁止同时携带 `--checkout`，再在新建 worktree 自身上下文中收集驱动中和配置后执行检出。
- **已知边界（Known Limits）**：
  1. **沙箱内允许读取工作区外的只读文件**：`/` 以 `--ro-bind` 挂载（以复用宿主机工具链），默认关闭网络；凭据遮蔽是基于 deny-list（工作区扫描 + 家目录凭据列表）的纵深防御（best-effort），并非 allow-list `$HOME` 级别的读隔离保证。
  2. **`.git/objects/` 跳过与 256 KiB 内容前缀上限**：共享敏感路径扫描会跳过 `.git/objects/`（不扫描 packfile 或松散对象）；`.pem`/`.crt`/`.asc`/JSON 文件的私钥内容检测最多读取前 256 KiB（`*.key` 文件默认视为敏感，仅在 256 KiB 内且明确为公钥或证书时放行）。
  3. **启动时不存在的受保护路径**：`workspace-write` 模式下，启动时不存在于磁盘的受保护工作区路径（如尚未创建的 `.husky/`、`.gitmodules`、`.gitattributes` 或缺失的 `core.hooksPath` 目录）仍可被沙箱内命令新建，并在**下一次**沙箱启动时变为只读挂载（产品自身宿主 `safe-git` 仍不执行仓库钩子/驱动，但用户在宿主机手动执行 `git` 或构建工具前需审阅 `git status`）。
  4. **宿主文件工具 TOCTOU 窗口**：`wrapWithPolicy` 在获取 `ExecutionLease` 后会重跑 `policy.authorize` 以收缩异步竞态窗口，但 Pi SDK 打开文件时未使用 `O_NOFOLLOW`/`openat2(RESOLVE_IN_ROOT)`，因此授权检查与底层 `fs` 打开之间仍存在残余竞态窗口。
  5. **沙箱命令的 Ctrl-C 信号传递**：沙箱内命令运行在独立的进程组中，终端 Ctrl-C 仅通过代理自身的 abort 处理机制传达到沙箱进程。

### 3.2 轻量委派与 Git Worktree 并行隔离 (`src/orchestration/`)

- 移除强制 6 步打卡的 `TaskPlan` 审批状态机、单文件直接修改上限以及高成本随机概率触发的 `Shadow` 旁路。
- **`delegate_research`**：`executionMode: "parallel"`（默认并发上限 4），负责跨模块代码/历史检索与记忆查询，将海量原始输出隔离在临时子会话内，仅向主上下文返回带路径行号的结构化结论。
- **`delegate_execution`**：
  - `isolation: "worktree"`：由 `WorktreeManager` 基于当前 `HEAD` 通过 `git worktree add --no-checkout --detach` + 新 worktree 上下文内中和检出创建独立工作树（并同步主工作区未提交的已追踪修改），支持多路任务真正并行编码与测试而互不干扰，失败或超时自动销毁且主工作区零污染；`finalize()` 在 `git add -N` / `git diff` 任意非零退出时 fail-closed；`apply_worktree_run` 在 `ExecutionLease` 保护下先执行整包信任边界校验（`validateWorktreePatch`：拒绝受保护路径、拒绝 `160000` gitlink、拒绝逃逸/敏感/受保护符号链接、拒绝任一节将其设为符号链接的多节同路径补丁、识别无 `index`/`new file mode` 行的符号链接重指向、拒绝同补丁符号链接重命名与已有末级符号链接目标、拒绝钩子目录下可执行位），再执行 `git apply --check`（及 `--3way` 回退）预检后落地；若预检通过后落地中途因磁盘/权限失败，不执行自研回滚，而是通过 `WorktreePatchApplyError` 如实报告已应用路径与失败路径（check-then-apply，非原子回滚）。
  - `isolation: "shared"`：与 `Research` 建立读写屏障并获取跨进程心跳 `ExecutionLease` 后原地执行。
- **独立证据核验（`RunManager`）**：子代理提交的 `ValidationClaim` 必须关联本次运行真实观察到且未报错的 `toolCallId` 或精确命令参数；文件证据经由与宿主工具一致的敏感分类器与 `resolveSymlinksWithinRoot` 核验；若实际命令退出非零，运行时强制降级为 `new_failure`，杜绝子代理幻觉谎报通过。

### 3.3 指令权隔离的最小上下文包 (`src/context-engine/`)

- 仅组装模型无法自行调用工具获取的四项内容：`Task`（当前请求，`instruction-authority="true"`）、`Constraints`（项目指令文件，仅 `/trust project` 后 `instruction-authority="true"`，默认作为外部无权限数据）、`User Rules`（用户规则原文，`instruction-authority="true"`，没有规则时不出现）、`Curated Memory`（`instruction-authority="false"`）。
- 每次组装时对工作区记忆执行实时 `verifyMemoryGrounding`：若历史记忆提到的文件或符号已在仓库中删除/重命名，自动注入 `<grounding-drift>` 警告，防止过时架构描述误导当前决策。

### 3.4 崩溃安全与代码接地的分层记忆 (`src/memory/`)

```text
<dataDir>/memory/
  MEMORY.md                      全局用户偏好（仅显式 remember 追加）
  RULES.md                       全局用户规则（仅 /memory rules add --global 或手动编辑）
  .global-coordination.sqlite    全局追加与 forget 顺序栅栏
  <project>-<hash>/
    MEMORY.md                    工作区显式追加日志（O_APPEND）
    RULES.md                     工作区用户规则，逐字原文，可手动编辑
    CONSOLIDATED.md              内联主记忆与主题索引（≤8K 字符，原子替换）
    topics/<slug>.md             溢出专题文档（按需通过 search_memory / get_memory 读取）
    sessions/<sid>-<digest>.md   Flush 抽取的追加式会话笔记
    consumed/<stem>.json         带前缀哈希绑定的已消费字节游标
    generations/<revision>.json  完整归并日志（支持进程 SIGKILL 后确定性恢复 CONSOLIDATED + topics）
    coordination.sqlite          单调 revision 与 forget epoch 短事务协调器（不存正文）
    memory-search.sqlite         派生的 SQLite FTS5 分块检索缓存（forget 时同步清除）
```

- **用户规则（`user-rules.ts`，[ADR-0038](./docs/adr/0038-keep-user-rules-verbatim-with-instruction-authority.md)）**：用户用 `/memory rules add` 或手动编辑写入 `RULES.md`，后续会话默认带指令权注入。自动收录需用 `--collect-user-rules` 开启：记忆模型只在用户输入里指认句子，由程序逐字比对、扩展到完整句子或列表项、排除仅限本次会话或任务的要求，再写入 `RULES.md`。默认关闭是因为真实模型实测未达到预定标准：24 个留出会话各跑 3 次，应收的 36 条全部收到，但 72 次中有 4 次误收（上限 5%）。输入取自 Pi 的 `input` 事件，剔除扩展输入、文件块、代码块、引用和超过 4,000 字符的内容。在空闲、压缩和退出时提取，压缩不等待它完成。本会话新收的规则到压缩后或下个会话才注入，不改变提示前缀。是否提高规则遵守率没有做过对照。
- **代码接地归并（Code-Grounded Consolidation）**：归并前扫描既有记忆与待处理笔记中的仓库路径及反引号符号，核验真实工作区后生成 `Workspace grounding verification` 报告一并送入归并模型，主动淘汰已被重构移除的历史结论。
- **分层容量扩展**：当归并产物超过内联预算（8K 字符）或标记专题指令时，`partitionConsolidatedTopics` 自动将细分章节拆入 `topics/<slug>.md` 并在 `CONSOLIDATED.md` 生成 `## Topic Index`，使每轮固定上下文开销恒定有界，同时总记忆容量可扩展至 48K+。
- **混合检索（`MemorySearchIndex`）**：按 Markdown 标题分块并记录起止行号，使用 SQLite FTS5 `bm25()` 词项相关性 × 来源权重（`curated=1.0`, `topic=0.95`, `session-note=0.85`）× 会话笔记指数时间衰减（半衰期 14 天，主记忆常青）计算得分，再经 MMR（`λ=0.75`）多样性重排消除重复笔记。
- **已知边界（Known Limits）**：
  1. **`/memory forget` 后的时钟回拨**：遗忘前截断按 `lastForgetMs` 采用 fail-closed 策略；若在 `/memory forget` 后立刻发生系统时钟回拨，在首个当前纪元账本增量落盘之前的部分遗忘后轮次可能会被按遗忘前处理而跳过抽取。
  2. **归并门控与锁过期的挂钟比较**：归并门控与锁过期检测将系统挂钟与文件 mtime 做比较，因此大幅时钟跳变可能会延迟归并或导致锁被提前接管。

---

### 3.5 会话内压缩观察账本与长输出回溯 (`src/context-engine/compaction/`)

在默认 `legacy-flush` 记忆模式下开启上下文压缩时，会话内压缩账本（Compaction Ledger，默认开启，详见 [ADR-0036](./docs/adr/0036-preserve-compacted-session-state-with-in-session-ledger-and-output-recall.md)）会从即将被压缩淘汰的对话区间抽取环境观察（`constraint`、`warning`、`env`、`decision`、`failed_attempt`），按优先级淘汰控制预算后附加至压缩摘要（`<session-observation-ledger>`）；同时对超过 1,500 字符的临时工具输出（排除可直接重读的 `read` 及 `recall_output` 自身）按 `O01`、`O02`… 编号建立增量索引：

- **双通道零调用输出回溯**：
  1. 模型可主动调用 `recall_output(query=...)` 一次性检索全部被压缩掉的历史输出（亦可传 `id` 限定单条或预览首尾各 15 行），无需盲猜或重跑耗时命令；
  2. **`grep` 零命中回退（Fall-Through）**：当模型发起未限定单文件的仓库或目录 `grep` 且磁盘文件零命中时，自动在 `vm.Script`（`250 ms` 扫描预算上限，防止病态正则阻塞且不因机器繁忙误跳过常规字面量检索）中扫描已压缩输出，追加至多 `3 条输出 × 3 行`（上限 `800` 字符），经凭据脱敏后显式标记为无指令权历史输出（`data-untrusted="true"`）。
  3. 全部账本与输出索引状态严格保留在当前会话内，默认不写入工作区 `observations.jsonl` 或跨会话传递文件。
- **开销、思考等级钳制与容错**：
  - 每次压缩执行 1 次记忆模型抽取（瞬时故障在 `30 s` 总时限内最多尝试 3 次；HTTP `429` 归类为配额限流执行 **0 次重试**以免放大限流雪崩；因瞬时错误或配额失败的区间自动顺延至下一次压缩，而格式损坏 JSON、永久性 `4xx`/鉴权失败或主动中止则不顺延）。
  - 未显式指定 `:level` 时，账本抽取默认请求 `medium` 思考等级（`legacy-flush` 与 `consolidate` 保持 `low`）；`MemoryRunner` 通过 `clampThinkingLevelDown` 逐次按目标模型真实支持列表**向下钳制**思考等级，消除上游 SDK 默认向上取整导致廉价记忆调用被静默升格为 `high` 的隐患；超时中断调用的已消耗用量通过单调 `MemoryUsageSink` 保留（若被硬超时截断则最末分片用量可能缺失）。与 `legacy-flush` 叠加的最坏压缩前等待上限约为 `60 s`（两次 `30 s` 超时加短暂取消收尾）。`recall_output` 与 `grep` 回退本身零模型调用开销。
- **自动关闭与显式开关**：
  - 传入 `--no-compaction-ledger`（或 `compactionLedger: false`）可显式关闭；
  - 在 `--eval-variant` 评测模式下默认关闭（除非显式传 `--compaction-ledger`）；当 `--memory-mode ledger` 且启用 `features.memory`（已由跨会话账本扩展接管）、无法解析任何可用记忆模型、或当前模型可用上下文窗口低于 `8,000` tokens（`MIN_LEDGER_USABLE_CONTEXT_TOKENS`）时自动禁用。

#### 实证评测结果（Compaction Ledger Evidence）

除另有说明外，实验均在产品运行时下运行：主代理使用 `openai/gpt-6-luna`（`low` thinking），合成 30 轮长任务，合并 `12k` 与 `24k` 上下文预算共 `36` 组试验、`9` 个独立簇，报告配对簇 Bootstrap 95% 置信区间与精确符号翻转置换检验 $p$ 值。前两张表记忆模型使用同模型 `low` thinking，第三张表对比抽取调用切换至 `medium` thinking 与提示词改进。“严格发现保留率（Strict discovery retention）”仅当代理**未重新运行原探测工具**即正确使用植入事实时才计为保留。

**核心基线对比：全功能开启 vs 账本关闭（最终代码，未接触过的独立保留集 `holdout2`：3 个从未用于设计或采纳决策的任务变体，双臂交替运行）**

| 指标 | Ledger off | Ledger on（账本 + 输出检索 + 当前抽取） | 配对差异 |
|---|---|---|---|
| 严格发现保留率 | 21% (26/126) | **72% (91/126)** | **+51.6 pp**, CI +46.0 ~ +57.1, $p = 0.0039$（24k: 24% vs 75%, +50.8 pp; 12k: 17% vs 70%, +52.4 pp） |
| 用户规则保留率 | 455/460 | 458/458 | +1.1 pp, CI +0.2 ~ +2.0 |
| 每试验重跑探测工具次数 | 2.61 | **1.00** | **−1.61**, CI −2.56 ~ −0.72, $p = 0.023$ |
| 每试验平均成本 | $0.0765 | $0.1006 | +32% |
| Prompt Cache 命中份额 | 90.7% | 90.7% | — |

全部 9 个独立簇一致提升（$p = 0.0039$ 为 9 簇精确置换检验可达的最小理论值）。在保留的 91 项事实中，76 项直接取自上下文账本，11 项经由 `grep` 回退命中，4 项经由 `recall_output` 召回。按事实类别（Off vs On）：有效配置路径 `0/18 vs 18/18`、工具选择 `11/18 vs 18/18`、大表格数值 `0/18 vs 16/18`、废弃告警 `5/18 vs 16/18`、中途替换值 `1/18 vs 13/18`、必传参数 `9/18 vs 10/18`、仅存在于源码注释中的约定 `0/18 vs 0/18`。另一独立保留集上的无压缩上限参考值为 **79% (33/42)**（即评价上述百分比时应参照的实际能力天花板而非 100%）。

**分步消融 1：仅开启账本 vs 关闭账本（加入输出检索前）**

| 探针集 | 严格发现保留率 (off vs on) | 配对差异 | 用户规则保留率 | 缓存命中份额 | 平均成本 / 试验 |
|---|---|---|---|---|---|
| **Held-out** | 21% (26/126) vs 46% (58/126) | +25.4 pp, CI +17.5 ~ +32.5, $p = 0.0078$ | 437/439 vs 460/463 | 90.8% vs 91.2% | $0.0731 vs $0.0941 (+29%) |
| Dev (12k, 18 trials) | 17% (9/54) vs 57% (31/54) | +40.7 pp, CI +27.8 ~ +55.6, $p = 0.0039$ | 230/231 vs 232/232 | 88.5% vs 88.0% | $0.0779 vs $0.0989 (+27%) |

**分步消融 2：在账本之上叠加全局输出检索与 `grep` 回退（双臂交替运行）**

| 探针集 | 严格发现保留率 (无 vs 有) | 配对差异 | 用户规则保留率 | 平均成本 / 试验 | 保留事实获取途径（开启组） |
|---|---|---|---|---|---|
| **Held-out**（确认集，预先锁定判定规则） | 44% (56/126) vs 57% (72/126) | +12.7 pp, CI +4.0 ~ +22.2, $p = 0.039$ | 456/461 vs 452/458 | $0.0920 vs $0.0932 (+1%) | 51 直读上下文，14 经 `recall_output`，7 经 `grep` 回退 |
| Dev（筛选集） | 50% (54/108) vs 62% (67/108) | +12.0 pp, CI 0.0 ~ +22.2, $p = 0.125$ | 463/467 vs 467/467 | $0.0866 vs $0.0847 (−2%) | 51 直读上下文，8 经 `recall_output`，8 经 `grep` 回退 |

**分步消融 3：抽取提示词增强与 `medium` 思考等级升级**

| 测量维度 | 改进前 | 改进后 | 配对差异 |
|---|---|---|---|
| **Held-out** 离线抽取召回（126 项，18 簇，`scripts/extraction-recall.mjs`） | 35.7% (45/126) | **65.9% (83/126)** | +30.2 pp, CI +24.6 ~ +35.7, $p < 0.0001$（仅改提示词 +13.5 pp；仅升思考等级 +18.3 pp） |
| Dev 离线抽取召回（108 项） | 53.7% (58/108) | 68.5% (74/108) | +14.8 pp, CI +9.3 ~ +20.4, $p = 0.0004$ |
| **Held-out** 端到端（双臂均开启输出检索，36 试验） | 61% (77/126) | 64% (81/126) | +3.2 pp, CI −7.9 ~ +13.5, $p = 0.69$；用户规则 461/461 vs 461/462；成本 $0.0962 vs $0.0960 |

**同模型跨 Harness 对照：Codex CLI**（`holdout2`，每臂 18 个试验，探针实例与核心基线表完全相同；`scripts/compaction-stress.mjs --runtime codex`，由 `scripts/merge-stress-runs.mjs` 合并）

Codex CLI 0.172.0 以 `gpt-6-luna`（`low` 推理强度）在全新隔离的 `CODEX_HOME` 中运行同一 30 轮探针（无用户指令，关闭子代理与账号连接器，其余默认），由同一判分器评分。其自动压缩阈值设为"预算 + 13,400 token"，因为它的基础提示词约 13.4k token，而本项目约 1.3k；实际压缩次数相当（每试验 10.9 次，对比 9.9 与 10.6）。

| 指标 | context-agent（账本关） | Codex CLI | context-agent（全开） |
|---|---|---|---|
| 严格发现保留率（未重新推导即用对） | 21% (26/126) | 3% (4/126) | **72% (91/126)** |
| 最终结果正确（保留，或通过重跑/读工具源码找回） | 60% (76/126) | 50% (63/126) | **81% (102/126)** |
| 用户规则保留率 | 455/460 | 457/460 | 458/458 |
| 每试验重跑探测工具次数 | 2.61 | 4.39 | 1.00 |
| 每试验成本（按 API 标价） | $0.077 | $0.102（由 token 折算，实际走订阅额度） | $0.101 |

按（变体，试验）配对，9 簇：全开 vs Codex CLI 严格口径 +69.0 pp（CI +60.3 ~ +75.4，$p = 0.0039$），最终结果正确口径 +31.0 pp（CI +19.0 ~ +45.2，$p = 0.0039$）。账本关 vs Codex CLI 严格口径 +17.5 pp（CI +13.5 ~ +22.2，$p = 0.0039$），但最终结果正确口径仅 +10.3 pp（CI +0.8 ~ +19.8，$p = 0.125$），未成立。

解读边界：
- 严格口径对 Codex CLI 偏严：它在压缩后习惯全仓库搜索，一旦搜索触及探测工具源码，判分器就无法再把之后的正确使用归因于记忆。其真实保留率介于两行之间（3% ~ 50%），本项目介于 72% ~ 81%，两区间不重叠，因此排序不依赖口径。
- 这是强制高频压缩的压力测试。Codex CLI 的设计工作点是接近 258k 窗口才压缩，而非 25k ~ 37k；其摘要由服务端生成且不可读。结论只说明"频繁压缩时什么能留下来"，不代表其日常会话表现。它在压缩后逐字保留全部用户消息，所以用户规则一栏与本项目持平。
- 探针是围绕本项目账本所针对的事实类型（只在工具输出中出现一次的值）设计的；换一种信息丢失类型的探针，排序可能不同。
- 各臂未交替运行：Codex CLI 组晚约一天半运行，且经 ChatGPT 后端而非 API。模型 ID 相同，但未控制服务端差异。
- Codex CLI 有时在检查失败后停下汇报（18 个试验中 7 个，发生在揭示 `d-flag` 的那一轮），或因找不到值而不写入并反问用户（8 次）。把探针自带的指令（"不要提问，自行决定并继续"）交给它也没有帮助：24k 预算、9 个试验下，严格口径仍为 6%（4/63），最终结果正确由 54%（34/63）变为 49%（31/63）。
- 每试验耗时 16.9 分钟对比 7.0 与 8.0 分钟，但 Codex CLI 每轮都新起进程且后端不同，不构成同条件的速度对比。

**方法论约束与边界说明（Caveats）**：
- 压力测试通过小预算高频强制触发压缩，因此单试验账本成本增幅高于日常低频压缩场景；引用结论应以未参与调参的 **Held-out / `holdout2`** 为准，且不同日期的三组独立实验不可直接跨表加减。
- 仅写在源码注释中的约定（`d-invariant`）即使在无压缩参考组中也是 `0/6`，反映该思考等级下的模型自身遵循边界而非记忆机制缺陷；早期首表中 `d-supersede` 受限于探针旧版未更新输出，Probe v2.1 修复后在 Held-out 上由 `1/18` 升至 `10/18`。
- 已验证证伪并淘汰的两个变体：① 仅有跨输出工具检索而无 `grep` 回退（`+4.6 pp`，CI 跨零不显著——模型首反应是搜仓库而非调新工具）；② 修改账本引导语强制模型不重跑核实（导致 3 个本可重跑修复的场景直接报错）。
- 抽取升级基于离线召回显著提升（`+30.2 pp`）及端到端零负向副作用采纳（端到端因与输出检索拯救集合重叠而不显著，单次压缩抽取成本由 `$0.0008` 微增至 `$0.0010`、耗时由 `2.1 s` 增至 `4.5 s`）。跨会话观察继承（`--memory-mode ledger`）实测增益约 `+10 pp` 但未达统计显著，故保持显式 opt-in。

---

## 4. 评测方法论

1. **单任务配对消融（Terminal-Bench 2.1 / Harbor）**：
   - 变体：`pi-baseline`（裸 Pi） vs `single-agent`（上下文包 + 沙箱） vs `delegation`（沙箱 + 并行/Worktree 委派） vs `full`（完整运行时，单任务评测关闭跨会话记忆以保证顺序独立）。
   - 指标：外部 Verifier Pass@1、配对 Bootstrap 95% 置信区间、角色级 Token/费用分解与耗时。
2. **会话内强制压缩压力测试与离线抽取召回基准（`npm run eval:compaction-stress` / `npm run eval:extraction-recall`）**：
   - 合成可运行项目与 30 轮脚本化探测会话，划分 `dev` / `test` / `holdout2` / `holdout3` 独立数据集，配合双臂交替运行、`no-reveal` 阴性对照、Provenance 指纹校验与离线 `rejudge`，精确归因账本直读、`recall_output` 与 `grep` 回退对压缩后严格发现保留率的贡献。
3. **受控代码接地归并消融（`npm run eval:grounding`）**：
   - 在完全相同的提示词、模型与会话笔记下，配对对比 `blind`（无工作区路径/符号校验）与 `code-grounded` 归并，量化会话外静默重构后的过期引用泄漏率（`80.0% -> 0.0%`）与净 Token 成本变化。
4. **跨会话记忆与接地专项基准（`npm run eval:memory`）**：
   - 覆盖 9 类正交场景：跨会话精确召回、MMR 抗无关主题污染、跨工作区隔离、**代码删改后的陈旧记忆校准淘汰**、多会话矛盾消解、过程噪声过滤、常规问答 `NO_REPLY` 克制、超长多主题自动分拆与 FTS5 召回、以及凭据双端脱敏与 Prompt Injection 指令权免疫。
