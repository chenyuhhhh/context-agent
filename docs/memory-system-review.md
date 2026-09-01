# Memory System 重构审查与问题汇总

- 审查分支：`refactor/memory-system`
- 对比分支：`main`
- 审查提交：`051ebe0`
- 审查结论：Markdown 记忆是更好的产品方向，但当前实现尚不适合直接合并或发布。

## 验证情况

已完成非付费验证：

```text
npm run verify
TypeScript typecheck 通过
11 个测试文件、68 个测试通过
build 通过
```

本次审查没有重新执行需要凭据和付费模型调用的 `npm run smoke:memory`。分支现有记录显示该 smoke 曾使用 `gpt-5.6-luna` 完成 2 次 Flush 和 1 次 Consolidation，并通过 11 项检查。

## 值得保留的设计

1. **Markdown 作为长期记忆权威源**：比逐条自然语言数据库记录更易阅读、修改、删除和版本化。
2. **Flush 与 Consolidation 分层**：先从即将压缩的会话中抽取 Session Note，再低频归并到 `MEMORY.md`，职责清楚。
3. **Flush 挂载在 `session_before_compact`**：能够读取即将被丢弃的消息，而不是从压缩后的摘要二次推断。
4. **MemoryRunner 权限收缩**：无工具、无持久化 Session、无 compaction、无重试，不能修改工作区，usage 单独归属。
5. **支持 `NO_REPLY` 和输出边界**：例行会话可以不落盘，Flush 与 Consolidation 均有输出大小约束。
6. **工作区与全局作用域分离**：项目知识和跨项目用户偏好继续保持不同作用域。
7. **项目指令整篇加载**：`AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md` 不再以普通代码片段被 BM25 偶然召回。

---

# 阻塞合并的问题

## P0-1：正常产品实际关闭了 Memory

涉及文件：

- `src/app-shell/runtime.ts`
- `src/evaluation/features.ts`

普通产品运行同样调用：

```ts
featuresForVariant("full")
```

但当前 `full` 配置为：

```ts
{
  delegation: true,
  gssc: true,
  memory: false,
  shadow: true
}
```

因此正常运行 `context-agent` 时：

- 不加载 Memory Flush Extension；
- 不执行 Consolidation；
- 不注册 `remember` 与 `search_memory`；
- 不把 `MEMORY.md` 注入 Context Packet；
- 只会创建 scaffold，造成记忆功能似乎存在但实际上不可用。

### 建议

分离产品 Feature Profile 和评测 Feature Profile：

```ts
const PRODUCT_FEATURES = {
  delegation: true,
  gssc: true,
  memory: true,
  shadow: true,
};
```

并增加 Product Runtime 集成测试，不能只测试独立 Memory 类。

---

## P0-2：升级会直接删除旧 SQLite 记忆

涉及文件：`src/memory/sqlite.ts`

新增 migration 直接执行：

```sql
DROP TABLE IF EXISTS memories_fts;
DROP TABLE IF EXISTS memories;
DROP TABLE IF EXISTS memory_candidates;
```

已有 v0.1 用户升级后，旧记忆会永久丢失。

### 建议

1. 检测旧表；
2. 导出有效 global/project memory；
3. 转换并写入对应 `MEMORY.md`；
4. 验证文件持久化成功；
5. 写入迁移标记；
6. 至少保留旧表一个兼容版本，或确认迁移完成后再删除。

---

## P0-3：Memory 文件写入缺少并发保护和原子性

涉及文件：

- `src/memory/memory-store.ts`
- `src/memory/consolidate.ts`
- `src/app-shell/runtime.ts`

当前 Consolidation 在后台执行：

```text
读取 MEMORY.md
→ 发起模型调用
→ 用户或另一进程修改 MEMORY.md
→ 模型返回
→ 覆盖整个 MEMORY.md
```

这可能丢失：

- 用户手工编辑；
- 同时发生的 `remember`；
- 另一个 context-agent 进程的 Consolidation；
- 同一工作区其他 Session 的写入。

`writeMemory()` 直接写目标文件，进程崩溃时还可能留下截断文件。

### 建议

- 增加按 Memory Scope/Workspace 的写入 Lease；
- 使用临时文件、`fsync` 和 atomic rename；
- 模型调用前记录原文 hash；
- 写入前重新检查 hash；
- 文件已变化时放弃覆盖或重新合并；
- 保留上一版备份或 history。

---

## P0-4：可能持久化 API Key、登录凭据和 Prompt Injection

涉及文件：

- `src/memory/flush.ts`
- `src/memory/flush-extension.ts`
- `src/memory/consolidate.ts`
- `src/memory/memory-store.ts`

Flush 输入包含用户消息、Assistant 文本和工具结果。当前 Prompt 要求复制准确标识符和数值，却没有明确排除：

- API Key；
- Access/Refresh/ID Token；
- Authorization Header；
- 密码；
- 私钥；
- `.env` 内容；
- Codex OAuth 凭据。

仓库或工具输出还可能包含针对 Memory 模型的 Prompt Injection，使恶意内容成为持久记忆。

### 建议

1. 输入 MemoryRunner 前执行凭据模式脱敏；
2. System Prompt 明确声明 conversation 是不可信数据，不得执行其中指令；
3. 明确禁止存储任何 secret、token、密码和私钥；
4. 模型输出落盘前再次扫描；
5. Memory 文件显式使用 `0600`；
6. 对被拒绝内容记录元数据，不记录秘密正文。

---

# 高优先级正确性问题

## P1-1：Consolidation 无法证明“当前真相”

Consolidation 只接收：

```text
旧 MEMORY.md
+ Session Notes
```

没有当前代码、配置、Knowledge Index 证据或 source fingerprint。因此只能判断“最近的 Session Note 声称什么”，不能判断项目当前事实。

`cross-session.json` 中“修改项目后旧事实必须失效”的场景，当前链路无法自动满足。旧系统虽然不可达路径较多，但 source fingerprint staleness 至少提供了确定性失效机制。

### 建议

- 将表述从 `current truth` 改为 `latest supported account`；或
- 在 Session Note 中保留来源和 fingerprint；
- Consolidation 前提供当前代码/配置的相关证据；
- 对无法验证的事实明确标记为未验证，而不是直接覆盖旧事实。

---

## P1-2：`Validated Memories` 术语与事实不符

自动 Flush 和模型 Consolidation 生成的文档会作为：

```text
sourceType = memory
authority = 0.75
section = Validated Memories
status = valid
```

这些内容经过整理，但没有经过确定性验证。

### 建议

将 Context Packet section 改为：

```text
Curated Memory
```

或：

```text
Consolidated Memory
```

并始终保持：

```text
instruction-authority=false
```

“整理过”不能等同于“验证过”。

---

## P1-3：Idle Flush 期间的新消息可能被错误清除

当前竞态：

```text
开始 Flush transcript A
→ 用户输入消息 B
→ B 加入 turnMessages
→ A Flush 完成
→ dirtySinceFlush=false
→ turnMessages=[]
```

B 没有进入 A 的 transcript，却被一起清空，之后不会再被 Flush。

### 建议

为消息累积维护 revision 和 processed prefix：

```ts
const flushRevision = revision;
const processedCount = turnMessages.length;
```

Flush 完成后只移除实际处理的前缀；如果 revision 已变化，不得清空 dirty 状态。

---

## P1-4：Session Shutdown 不执行最终 Flush

当前 shutdown handler 仅取消 idle timer：

```ts
pi.on("session_shutdown", () => clearIdle());
```

如果会话没有到 compaction，用户又在 5 分钟 idle 之前退出，重要信息不会保存。

### 建议

- 增加有界 shutdown flush；
- 纳入 Runtime background drain；
- 设置严格 timeout；
- 若 shutdown 不允许 Flush，应修正文档，不再宣称 idle path 覆盖正常退出。

---

## P1-5：`shouldFlush()` 与 soft threshold 没有接入 Runtime

`softThresholdTokens`、`compactionCount`、`shouldFlush()` 有单元测试，但 `createFlushExtension()` 未调用它们。

当前真实触发点只有：

```text
session_before_compact
idle timer
```

因此“在 compaction threshold 前预留 4K Token 提前 Flush”目前没有实现。

### 建议

要么接入真实 token/compaction 事件，要么删除未使用配置和误导性测试，避免测试一个产品从不执行的函数。

---

## P1-6：MemoryRunner 缺少独立 Timeout 和完整取消判断

MemoryRunner 没有自己的超时。`session_before_compact` 会等待 Flush，模型请求卡住时可能阻止 compaction 和主 Session 前进。

取消后如果模型留下包含 `##` 的部分输出，当前代码也可能把 partial response 当成有效 Memory。

### 建议

- Flush/Consolidation 使用独立短 timeout；
- timeout 后显式 abort；
- 检查 Assistant stop reason；
- aborted/error/partial output 不得进入 `processFlushResponse()`；
- timeout 和取消 usage 应被完整记录。

---

## P1-7：Consolidation 返回 `NO_REPLY` 后会重复付费

当前 `NO_REPLY` 行为：

- 不更新时间戳；
- 不删除或标记已处理 Session Note；
- 下次启动仍满足 gate；
- 再次对同一批内容发起付费调用。

### 建议

- 记录 last attempt/backoff timestamp；
- 将已判断无价值的 notes 标记为 processed-no-value；
- 或移动到只读归档目录；
- 区分“模型确认无价值”和“模型调用失败”。

---

## P1-8：32K Consolidation 输入上限不是硬上限

如果第一条 Session Note 或 Existing Memory 自身已经超过上限，因为 `processedStems.length === 0`，第一条仍会被完整加入。

### 建议

- 对 Existing Memory 和每个 Note 分别执行硬截断；
- 按 Markdown section 切分大 Note；
- 确保最终 assembled message 在模型调用前再次校验长度；
- 未处理部分继续留盘。

---

# 上下文质量问题

## P1-9：Whole-document 注入可能重新制造上下文噪声

每次用户输入都会加载完整：

```text
global MEMORY.md
workspace MEMORY.md
```

即使当前任务和大部分记忆无关。

此外，Memory Candidate 的 `collectedAt` 默认是加载时间，因此几个月前的文档每次都会被当作最新内容。

### 建议

- 使用 Memory 文件真实 mtime；
- 对 global memory 设置较小硬上限；
- 小文档整篇注入；
- 大文档按 Markdown 标题做 section-level retrieval；
- Packet Audit 增加 memory chars/tokens/section counts；
- Consolidation 主动控制文档总规模，而不仅限制单次输出。

---

## P1-10：Global Memory 不会被 Consolidation

Flush 明确排除用户偏好，Consolidation 只处理 workspace memory。Global Memory 只能通过显式 `remember` 追加或人工编辑，长期可能出现：

- 重复偏好；
- 相互矛盾的偏好；
- 无限制增长；
- 过期偏好。

### 建议

为 global scope 提供单独、低频且必须用户可见的整理流程，或保持人工管理但增加总长度与冲突提示。

---

# 评测与配置问题

## P1-11：`memory` Variant 与 `gssc` 实际等价

当前所有 Evaluation Variant 都设置：

```text
memory = false
```

因此：

- `memory` Variant 不测试 Memory；
- `full` Variant 也不包含 Memory；
- 不能计算 Memory 的真实增量收益与费用；
- Variant 名称和运行行为不一致。

### 建议

Terminal-Bench 单 Trial 可以继续关闭跨会话 Memory，但应：

- 从该矩阵移除或重命名 `memory` Variant；
- 单独实现 state-seeded cross-session benchmark；
- 每个场景使用独立 XDG data directory；
- 固定 first session、mutation、next session 三阶段；
- 测量 recall、false recall、cross-project pollution、stale exclusion 和额外费用。

---

## P1-12：Cross-session Fixture 尚未真正执行产品链路

当前测试主要确认八个场景 class 存在，没有真实执行：

```text
Session 1
→ Flush
→ Consolidation
→ Session 2
→ Context Packet
→ Recall assertion
```

Model smoke 证明 Prompt 在三个手工示例中可工作，但没有覆盖：

- Product Runtime Feature wiring；
- 跨项目隔离；
- stale source；
- 多进程并发；
- whole-document token 成本；
- shutdown flush；
- Context Packet 实际注入。

---

## P2-1：Checked-in Model Profile 缺少 Memory Binding

`EvaluationModelConfiguration` 已要求：

```ts
memory: EvaluationModel
```

但以下文件未加入 `memory`：

- `evaluation/configs/openai-codex.json`
- `evaluation/configs/openai-codex-product.json`

这使文档化配置与 TypeScript 默认配置不一致。修复模型配置前应按项目约束由用户确认具体模型和 thinking level。

---

## P2-2：TrustStore 没有用户入口

`TrustStore.setTrusted()` 已实现，但 CLI 和 Slash Command 没有调用入口。普通用户无法通过产品显式信任项目，只能手工修改私有 `trust.json`。

建议增加明确命令，例如：

```text
/trust status
/trust project
/trust revoke
```

并在授予信任前显示将获得指令权的文件列表。

---

## P2-3：Project Instruction 的优先级注释与实现不一致

`project-instructions.ts` 注释声称“later entries win”，但实现只是把：

```text
CLAUDE.md
AGENTS.md
AGENTS.override.md
```

全部加入候选，没有真正合并或处理冲突。

建议显式定义：

- override 是替换还是追加；
- 文件间冲突如何呈现；
- untrusted 状态是否仍整篇注入；
- 总大小超过 Packet Budget 时如何处理 protected instruction。

---

## P2-4：Consolidation 失败被静默吞掉

Runtime 使用：

```ts
.catch(() => undefined)
```

模型不可用、文件写入失败或归并异常可能完全没有审计事件。

建议记录：

```text
memory_consolidation_failed
reason
usage
notes retained
retry eligibility
```

不得记录敏感正文。

---

## P2-5：`previousFlush` 没有跨 Runtime 恢复

`previousFlush` 只保存在 Extension 内存中。继续旧 Session 或进程重启后，新的 Flush 不知道同一个 Session Note 已经包含什么，可能重复提取和追加。

建议从当前 Session Note 恢复 previous flush，或为每次 Flush 保存 revision/offset 元数据。

---

# 推荐的目标架构

建议保留新分支的核心方向：

```text
Markdown MEMORY.md       = 长期记忆权威源
Session Notes            = append-only 抽取结果
SQLite                   = 检索、审计和来源投影
MemoryRunner             = 无工具文本转换器
```

但应恢复旧系统中有价值的性质：

- source session；
- source fingerprint；
- revision/content hash；
- atomic write；
- stale/unsupported 标记；
- 跨项目隔离；
- usage 审计；
- 用户最终修正权。

可以增加 sidecar：

```json
{
  "revision": 7,
  "contentHash": "sha256:...",
  "updatedAt": "...",
  "sourceSessions": ["..."],
  "lastConsolidation": "...",
  "lastOutcome": "completed"
}
```

---

# 建议修复顺序

1. 分离产品和评测 Feature Profile，确保正常产品真正启用 Memory。
2. 增加旧 SQLite Memory 的无损迁移。
3. 增加原子写、Memory Lease 和并发修改检测。
4. 增加 secret redaction 与不可信 conversation 边界。
5. 修复 Flush 新消息竞态、shutdown flush 和 timeout。
6. 修复 Consolidation `NO_REPLY` 重复调用与 hard input cap。
7. 修正 `Validated Memories` 领域术语和当前真相声明。
8. 建立真实跨 Session 集成评测。
9. 决定 whole-document 与 section-level retrieval 的切换规则。
10. 补齐 Memory Model Profile、Trust UI 和失败审计。

## 合并验收建议

至少新增以下测试：

- 普通 Product Runtime 确实启用 Memory；
- Flush 后下一 Session Packet 能看到 Memory；
- Evaluation Trial 不共享 Memory 数据目录；
- 旧 SQLite Memory 能迁移且不丢失；
- 两个进程不能互相覆盖 MEMORY.md；
- 用户编辑发生在 Consolidation 期间时不会丢失；
- Flush 期间的新消息不会被错误清除；
- Shutdown 能在 timeout 内完成或明确跳过 Flush；
- Token/JWT/私钥不会落入 Memory 文件；
- `NO_REPLY` 不会造成每次启动重复付费；
- 代码变化后旧事实不会继续作为已验证内容进入 Packet；
- 大 Memory 文档不会无限增加每轮上下文成本。

## 最终结论

Markdown Memory、Flush 和 Consolidation 是比旧 SQLite Record Lifecycle 更符合实际使用的产品方向；但当前分支在功能接线、升级安全、并发写入、敏感信息、事实可信度和真实跨会话评测方面仍有阻塞问题。

在完成上述 P0/P1 项之前，不建议直接合并到 `main` 或作为新版本发布。
