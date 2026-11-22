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
├── Context Envelope (src/context-engine/)
│   ├── Minimal Non-Fetchable Injection (Task + Instruction File + Curated Memory)
│   ├── Explicit instruction-authority Boundary & XML Escaping
│   └── Live Code-Grounding Drift Warnings (<grounding-drift>)
│
├── Delegation & Worktree Isolation (src/orchestration/ + src/agent-runtime/)
│   ├── Parallel Research Subagents (bwrap read-only VFS + unshared netns, safe bash/git/python)
│   ├── Worktree-Isolated Execution Subagents (concurrent detached git worktrees + patch capture)
│   ├── Shared Execution Lease (cross-process heartbeat lease for in-place mutations)
│   └── Independent Run Verifier (git diff / snapshot changedFiles + toolCallId exit-code check)
│
├── Kernel Process Sandbox (src/sandbox/ + src/tool-policy/)
│   ├── BubblewrapSandbox (--ro-bind /, --unshare-net, masked ~/.ssh ~/.aws .env auth.json)
│   └── Inode/Hardlink-Verified Hook Write-Deny (.git/hooks, .git/config, .husky, .gitmodules)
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

### 3.1 内核级进程沙箱与钩子写保护 (`src/sandbox/bwrap-sandbox.ts`)

- **`read-only` 档位（用于 `Research` 子代理）**：
  - `/` 与工作区全部以 `--ro-bind` 只读挂载，启用 `--unshare-net` 断网与 `--tmpfs /tmp`。
  - 彻底消除了早期版本因正则无法拦截 shell 写入而禁止 `Research` 使用 `bash` 的缺陷：现在 `Research` 可以安全执行 `git log`、`git diff`、`git blame`、`python3 -c` 分析脚本，任何写文件或联网尝试均在内核 VFS/socket 层直接返回 `EROFS` / `ENETUNREACH`。
- **`workspace-write` 档位（用于 `Orchestrator` 与 `Execution`）**：
  - `/` 只读，仅当前工作区（或独立 Git Worktree）`--bind` 可写，默认 `--unshare-net`（仅 `--sandbox-network` 显式放行）。
  - **钩子与持久化写保护（Hook Write-Deny）**：启动前通过 `lstat` 捕获 `.git/hooks`、`.git/config`、`.git/info`、`.gitmodules`、`.husky`、`.context-agent`（以及 Worktree 关联的主仓库 `commonGitDir/hooks` 与 `config`）的 `dev/ino/nlink` 身份；若发现符号链接或 `nlink > 1` 的硬链接可写别名则 fail-closed 拒止，随后叠加 `--ro-bind` 只读覆盖，阻断仓库内 Prompt Injection 篡改 Git Hook 实现宿主机 RCE 的攻击链。
  - **凭据遮蔽**：对 `~/.ssh`、`~/.aws`、`~/.gnupg`、产品私有 `config/data` 目录挂载空 `--tmpfs`，对工作区 `.env*`（保留 `.env.example`）绑定 `/dev/null`。

### 3.2 轻量委派与 Git Worktree 并行隔离 (`src/orchestration/`)

- 移除强制 6 步打卡的 `TaskPlan` 审批状态机、单文件直接修改上限以及高成本随机概率触发的 `Shadow` 旁路。
- **`delegate_research`**：`executionMode: "parallel"`（默认并发上限 4），负责跨模块代码/历史检索与记忆查询，将海量原始输出隔离在临时子会话内，仅向主上下文返回带路径行号的结构化结论。
- **`delegate_execution`**：
  - `isolation: "worktree"`：由 `WorktreeManager` 基于当前 `HEAD`（并同步主工作区未提交的已追踪修改）创建独立 `git worktree`，支持多路任务真正并行编码与测试而互不干扰，失败或超时自动销毁且主工作区零污染；完成后提取精确 `git diff` 补丁，由编排器审阅验证结果后调用 `apply_worktree_run` 在 `ExecutionLease` 保护下三方合并落地。
  - `isolation: "shared"`：与 `Research` 建立读写屏障并获取跨进程心跳 `ExecutionLease` 后原地执行。
- **独立证据核验（`RunManager`）**：子代理提交的 `ValidationClaim` 必须关联本次运行真实观察到且未报错的 `toolCallId` 或精确命令参数；若实际命令退出非零，运行时强制降级为 `new_failure`，杜绝子代理幻觉谎报通过。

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

---

## 4. 评测方法论

1. **单任务配对消融（Terminal-Bench 2.1 / Harbor）**：
   - 变体：`pi-baseline`（裸 Pi） vs `single-agent`（上下文包 + 沙箱） vs `delegation`（沙箱 + 并行/Worktree 委派） vs `full`（完整运行时，单任务评测关闭跨会话记忆以保证顺序独立）。
   - 指标：外部 Verifier Pass@1、配对 Bootstrap 95% 置信区间、角色级 Token/费用分解与耗时。
2. **跨会话记忆与接地专项基准（`npm run eval:memory`）**：
   - 覆盖 9 类正交场景：跨会话精确召回、MMR 抗无关主题污染、跨工作区隔离、**代码删改后的陈旧记忆校准淘汰**、多会话矛盾消解、过程噪声过滤、常规问答 `NO_REPLY` 克制、超长多主题自动分拆与 FTS5 召回、以及凭据双端脱敏与 Prompt Injection 指令权免疫。
