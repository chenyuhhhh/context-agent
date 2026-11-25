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

- 仅组装模型无法自行调用工具获取的三项内容：`Task`（当前请求，`instruction-authority="true"`）、`Constraints`（项目指令文件，仅 `/trust project` 后 `instruction-authority="true"`，默认作为外部无权限数据）、`Curated Memory`（`instruction-authority="false"`）。
- 每次组装时对工作区记忆执行实时 `verifyMemoryGrounding`：若历史记忆提到的文件或符号已在仓库中删除/重命名，自动注入 `<grounding-drift>` 警告，防止过时架构描述误导当前决策。

### 3.4 崩溃安全与代码接地的分层记忆 (`src/memory/`)

```text
<dataDir>/memory/
  MEMORY.md                      全局用户偏好（仅显式 remember 追加）
  .global-coordination.sqlite    全局追加与 forget 顺序栅栏
  <project>-<hash>/
    MEMORY.md                    工作区显式追加日志（O_APPEND）
    CONSOLIDATED.md              内联主记忆与主题索引（≤8K 字符，原子替换）
    topics/<slug>.md             溢出专题文档（按需通过 search_memory / get_memory 读取）
    sessions/<sid>-<digest>.md   Flush 抽取的追加式会话笔记
    consumed/<stem>.json         带前缀哈希绑定的已消费字节游标
    generations/<revision>.json  完整归并日志（支持进程 SIGKILL 后确定性恢复 CONSOLIDATED + topics）
    coordination.sqlite          单调 revision 与 forget epoch 短事务协调器（不存正文）
    memory-search.sqlite         派生的 SQLite FTS5 分块检索缓存（forget 时同步清除）
```

- **代码接地归并（Code-Grounded Consolidation）**：归并前扫描既有记忆与待处理笔记中的仓库路径及反引号符号，核验真实工作区后生成 `Workspace grounding verification` 报告一并送入归并模型，主动淘汰已被重构移除的历史结论。
- **分层容量扩展**：当归并产物超过内联预算（8K 字符）或标记专题指令时，`partitionConsolidatedTopics` 自动将细分章节拆入 `topics/<slug>.md` 并在 `CONSOLIDATED.md` 生成 `## Topic Index`，使每轮固定上下文开销恒定有界，同时总记忆容量可扩展至 48K+。
- **混合检索（`MemorySearchIndex`）**：按 Markdown 标题分块并记录起止行号，使用 SQLite FTS5 `bm25()` 词项相关性 × 来源权重（`curated=1.0`, `topic=0.95`, `session-note=0.85`）× 会话笔记指数时间衰减（半衰期 14 天，主记忆常青）计算得分，再经 MMR（`λ=0.75`）多样性重排消除重复笔记。
- **已知边界（Known Limits）**：
  1. **`/memory forget` 后的时钟回拨**：遗忘前截断按 `lastForgetMs` 采用 fail-closed 策略；若在 `/memory forget` 后立刻发生系统时钟回拨，在首个当前纪元账本增量落盘之前的部分遗忘后轮次可能会被按遗忘前处理而跳过抽取。
  2. **归并门控与锁过期的挂钟比较**：归并门控与锁过期检测将系统挂钟与文件 mtime 做比较，因此大幅时钟跳变可能会延迟归并或导致锁被提前接管。

---

## Compaction ledger (on by default)

When a session compacts under the default `legacy-flush` memory mode, the in-session compaction ledger (`src/context-engine/compaction/`) extracts environment observations (constraints, warnings, environment facts, decisions, and failed attempts) from the span being compacted and appends them to the compaction summary. It also indexes tool outputs longer than 1,500 characters (excluding `read` and `recall_output`, numbered `O01`, `O02`, ...) so the model can search compacted outputs at once with `recall_output(query=...)` (passing `id` to narrow to or preview any indexed output) instead of guessing or re-running commands; when the agent's `grep` (unscoped or scoped to a directory) finds nothing in the workspace files, matching lines from compacted outputs are appended to the `grep` result (at most 3 outputs × 3 lines and 800 characters, marked as untrusted past output, with secrets redacted). State stays in-session: no workspace observation store or cross-session carry-over files are written.

- **Cost and latency**: One memory-model extraction per compaction (up to 3 attempts on transient errors, all inside the 30 s bound; HTTP 429 is deliberately classified as quota with zero retries so retries do not amplify provider throttling, and spans that fail with transient or quota errors carry over to the next compaction — malformed JSON, permanent 4xx/auth failures, and aborted extractions do not); worst-case added wait before summarisation is ~60 s together with the legacy flush (two 30 s timeouts plus brief abort-unwind settle). The extraction call runs the memory model at `medium` thinking unless a level is given explicitly with `--memory-model provider/model:level`; when no level is given, legacy flush and consolidation stay at `low`. The usage of a memory-model call that is cut off by its timeout may be missing from the totals. Output lookup (`recall_output` and `grep` fall-through) adds no model calls.
- **Memory model**: Pass `--memory-model <provider>/<modelId>[:thinking]` to select a dedicated memory model (`--memory-model provider/model` without `:level` leaves the level to the product defaults); otherwise the runtime uses the default memory model when authenticated, or falls back to the active main model under the same product defaults.
- **When it disables itself**:
  - When `--eval-variant` (or `createProductRuntime({ evaluation })`) is set without an explicit `--compaction-ledger` / `compactionLedger: true` override (the ledger is off by default under `--eval-variant`).
  - When `memoryMode === "ledger"` with `features.memory` enabled (the cross-session ledger extension already provides it).
  - When no usable memory model is available (no explicit `--memory-model`, default memory model unavailable/unauthenticated, and active main model unavailable/unauthenticated).
  - When the active model's usable context window (`contextWindow - reserveTokens` with compaction enabled, or `contextWindow` with compaction disabled) is below 8,000 tokens (`MIN_LEDGER_USABLE_CONTEXT_TOKENS`).
- **How to turn it off**: Pass `--no-compaction-ledger` on the CLI (or `compactionLedger: false` in `createProductRuntime`). `--compaction-ledger` re-enables it under `--eval-variant` (and remains accepted as a no-op outside `--eval-variant`), subject to the auto-disable conditions above (`memoryMode === "ledger"`, usable memory model, and ≥ 8,000 usable context tokens).

### Evidence

Unless a row says otherwise: product runtime, `openai/gpt-6-luna` at low thinking for the agent, synthetic 30-turn tasks, 12k and 24k token budgets pooled, 36 trials, 9 independent clusters, paired cluster-bootstrap 95% CI and exact sign-flip permutation p. The memory model is the same model at low thinking in the first two tables; the third table is about changing that for the extraction call. "Strict retention" counts a planted fact as kept only if the agent used it correctly without re-running the tool that revealed it.

**Headline: everything on vs ledger off, final code, untouched probe set** (`holdout2`: three task variants never used for any design or adoption decision; arms interleaved)

| Metric | Ledger off | Ledger on (ledger + output search + current extraction) | Paired difference |
|---|---|---|---|
| Strict discovery retention | 21% (26/126) | 72% (91/126) | +51.6 pp, CI +46.0 to +57.1, p = 0.0039 (24k: 24% vs 75%, +50.8 pp, CI +42.9 to +58.7; 12k: 17% vs 70%, +52.4 pp, CI +39.7 to +61.9) |
| User-rule retention | 455/460 | 458/458 | +1.1 pp, CI +0.2 to +2.0 |
| Re-runs of a revealing tool per trial | 2.61 | 1.00 | −1.61, CI −2.56 to −0.72, p = 0.023 |
| Mean cost per trial | $0.0765 | $0.1006 | +32% |
| Cached-token share | 90.7% | 90.7% | — |

All 9 clusters improved (p = 0.0039 is the smallest value an exact test on 9 clusters can give). Of the 91 kept facts, 76 were used straight from context, 11 came through the grep fall-through and 4 through `recall_output`. By kind, off vs on: active config path 0/18 vs 18/18, tool choice 11/18 vs 18/18, bulk-table value 0/18 vs 16/18, deprecation 5/18 vs 16/18, superseded value 1/18 vs 13/18, required flag 9/18 vs 10/18, convention stated only in a source comment 0/18 vs 0/18. No uncompacted reference was run on this probe set; on the other held-out set it was 79%. The tables below are the step-by-step experiments that led here.

**Ledger on vs ledger off** (ledger as it was before output search was added)

| Probe set | Strict discovery retention (off vs on) | Paired difference | User-rule retention (off vs on) | Cached-token share (off vs on) | Mean cost per trial (off vs on) |
|---|---|---|---|---|---|
| **Held-out** | 21% (26/126) vs 46% (58/126) | +25.4 pp, CI +17.5 to +32.5, p = 0.0078 (24k: +30.2 pp, CI +12.7 to +44.4, p = 0.023; 12k: +20.6 pp, CI +11.1 to +30.2, p = 0.016) | 437/439 vs 460/463 | 90.8% vs 91.2% | $0.0731 vs $0.0941 (+29%) |
| Dev, 12k only, 18 trials | 17% (9/54) vs 57% (31/54) | +40.7 pp, CI +27.8 to +55.6, p = 0.0039 | 230/231 vs 232/232 | 88.5% vs 88.0% | $0.0779 vs $0.0989 (+27%) |

**Output search on top of the ledger** (`recall_output` across all compacted outputs plus grep fall-through, vs the ledger with by-id lookup only; arms interleaved)

| Probe set | Strict discovery retention (without vs with) | Paired difference | User-rule retention (without vs with) | Mean cost per trial (without vs with) | How the kept facts were reached (with) |
|---|---|---|---|---|---|
| **Held-out** (confirmation, decision rule fixed beforehand) | 44% (56/126) vs 57% (72/126) | +12.7 pp, CI +4.0 to +22.2, p = 0.039 (12k: +15.9 pp, CI +1.6 to +28.6, p = 0.11; 24k: +9.5 pp, CI −3.2 to +23.8, p = 0.38) | 456/461 vs 452/458 | $0.0920 vs $0.0932 (+1%) | 51 without any lookup, 14 via `recall_output`, 7 via grep fall-through |
| Dev (screening) | 50% (54/108) vs 62% (67/108) | +12.0 pp, CI 0.0 to +22.2, p = 0.125 | 463/467 vs 467/467 | $0.0866 vs $0.0847 (−2%) | 51 without any lookup, 8 via `recall_output`, 8 via grep fall-through |

**Extraction prompt and thinking level** (the extraction call's prompt gained two paragraphs and runs at `medium` instead of `low` thinking)

| Measurement | Before | After | Paired difference |
|---|---|---|---|
| **Held-out**, offline extraction recall: one planted fact per span, 126 items, 18 clusters — is the fact in the extraction output? (`scripts/extraction-recall.mjs`) | 35.7% (45/126) | 65.9% (83/126) | +30.2 pp, CI +24.6 to +35.7, p < 0.0001 (prompt alone: +13.5 pp, CI +6.3 to +20.6; thinking level alone: +18.3 pp, CI +11.9 to +24.6) |
| Dev, same offline measurement, 108 items | 53.7% (58/108) | 68.5% (74/108) | +14.8 pp, CI +9.3 to +20.4, p = 0.0004 |
| **Held-out**, end to end, 36 trials, 9 clusters, strict discovery retention (output search on in both arms) | 61% (77/126) | 64% (81/126) | +3.2 pp, CI −7.9 to +13.5, p = 0.69; user rules 461/461 vs 461/462; cost per trial $0.0962 vs $0.0960 |

Uncompacted reference (held-out probes, same model and runtime, no token budget, 6 trials): 79% (33/42). That, not 100%, is the ceiling the percentages above should be read against.

Caveats:
- Synthetic tasks with compaction forced by a small budget, so the ledger's cost overhead per trial is higher than in normal use where compaction is rare.
- The dev probe set was used while designing both mechanisms. The held-out rows are the unbiased ones and are the numbers to quote.
- The three tables are separate experiments run on different days of code; do not add or subtract across them. In the first table's held-out run the arms were not interleaved (every ledger-off trial finished before the first ledger-on trial, about an hour apart), so provider drift is not controlled for there. The second and third tables' end-to-end runs interleave arms.
- Conventions stated only in source comments (`d-invariant`) were followed 0/6 times even with nothing compacted and at most 2/18 in any arm. That kind measures a model limit at this thinking level, not memory.
- In the first table, `d-supersede` (a value updated mid-session) cannot be read as retention: the probe's inspect tool kept printing the old value after the update, so an agent that re-checked was handed the stale value. Probe v2.1 fixed this; the second table uses v2.1, where the kind went from 1/18 to 10/18 on held-out.
- What output search does and does not establish: the gain is concentrated in facts the ledger never extracted (numeric values in bulk tables: 4/18 to 13/18 on held-out). The 24k budget alone is not significant, and the drop in tool re-runs per trial (1.67 to 1.22 on held-out) has a CI that includes zero. One kind, `d-flag`, went from 11/18 to 8/18 on held-out; no `d-flag` step in either arm used `recall_output` or the grep fall-through, and the difference tracks how often the extraction model happened to put the flag in the ledger (13 vs 11 of 18), so it is extraction variance rather than an effect of output search. The grep fall-through hits in both experiments (33 in total) all came from unscoped or directory-scoped searches, so the later restriction that skips single-file searches did not apply to any of them.
- Two variants were tried and dropped: cross-output search without grep fall-through (+4.6 pp, CI −3.7 to +13.0, not established — the agent's first move is usually to grep the repository, not to call the lookup tool), and rewording the ledger's first line to tell the agent to use entries without re-checking (three cases that re-running had resolved became outright errors).
- The extraction change is adopted on the offline result; end to end its gain is not established (+3.2 pp with a CI from −7.9 to +13.5). The end-to-end run was a check for side effects and found none: no user-rule regression, cost unchanged, no ledger entry evicted for space (rendered ledger peaked at 1,496 of 1,500 tokens). Facts present in the ledger at the time of use rose from 64 to 88 of 126 and facts kept without any lookup from 57 to 68, but most of the facts the better extraction now captures were already being rescued by output search, so the two mechanisms overlap. The ledger-on baseline also moved between runs (57% in the output-search run, 61% here), which is the size of run-to-run noise at 9 clusters.
- Per extraction call the change costs about 25% more ($0.0008 to $0.0010) and about 2.4 s more latency (2.1 s to 4.5 s) at each compaction.
- Output search is also active under `--memory-mode ledger`, where it has not been measured. Cross-session carry-over remains opt-in because its measured gain (about +10 pp) was not statistically established.

---

## 4. 评测方法论

1. **单任务配对消融（Terminal-Bench 2.1 / Harbor）**：
   - 变体：`pi-baseline`（裸 Pi） vs `single-agent`（上下文包 + 沙箱） vs `delegation`（沙箱 + 并行/Worktree 委派） vs `full`（完整运行时，单任务评测关闭跨会话记忆以保证顺序独立）。
   - 指标：外部 Verifier Pass@1、配对 Bootstrap 95% 置信区间、角色级 Token/费用分解与耗时。
2. **跨会话记忆与接地专项基准（`npm run eval:memory`）**：
   - 覆盖 9 类正交场景：跨会话精确召回、MMR 抗无关主题污染、跨工作区隔离、**代码删改后的陈旧记忆校准淘汰**、多会话矛盾消解、过程噪声过滤、常规问答 `NO_REPLY` 克制、超长多主题自动分拆与 FTS5 召回、以及凭据双端脱敏与 Prompt Injection 指令权免疫。
