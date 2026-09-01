# Memory System 重构审查与修复状态

- 审查分支：`refactor/memory-system`
- 对比分支：`main`
- 初次审查提交：`051ebe0`
- 当前复审提交：`04b5755`
- 修复提交：
  - `5bc132e`：处理首轮审查中的 P0/P1
  - `04b5755`：修正项目指令优先级、增加 `/trust`、恢复跨进程 Flush 状态
- 当前结论：Markdown Memory 方向成立，多数首轮问题已经修复；但 Consolidation 脱敏、真正的跨进程写入互斥和超长 Session Note 数据丢失仍阻塞合并发布。

## 验证情况

本次复审完成了非付费验证：

```text
git diff --check  通过
npm run verify    通过
TypeScript typecheck 通过
11 个测试文件、83 个测试通过
build 通过
```

本次复审没有重新执行需要凭据和付费模型调用的 `npm run smoke:memory`。分支历史记录称阶段 11 曾使用 `gpt-5.6-luna`（low）运行扩展后的 16 项 model smoke；该记录不是本次复审重新产生的证据。

---

# 架构决定澄清

## 不恢复旧的 project source fingerprint / deterministic stale 机制

本轮有意没有采纳首轮“恢复 source fingerprint 和 stale 标记”的建议。该决定与 ADR-0029 一致，不再作为遗漏或合并阻塞项。

旧机制把自然语言记忆绑定到某个项目文件的内容指纹，并在文件变化时确定性标记为 stale。实际使用证明这种映射不适用于大量真正有价值的长期记忆，例如：

- 某测试在特定环境下不稳定；
- 某构建步骤必须先于另一条命令；
- 某个方案曾经尝试并失败；
- 某个工具或运行环境存在非源码约束；
- 决策的理由和问题的根因。

这些知识通常没有唯一、稳定的项目文件作为来源。强行绑定 source fingerprint 会排除它们，或者制造“文件没变，所以事实仍有效”的虚假确定性。

当前替代语义是：

1. Consolidation 只读取既有 Memory 与 Session Notes，不读取项目当前状态；
2. Consolidation 只能生成“会话记录支持的最新说法”，不能声称验证了当前代码真相；
3. Memory 在 Context Packet 中属于 `Curated Memory`，始终为 `instruction-authority=false`；
4. 当前用户要求、当前代码、配置、测试和运行证据必须高于 Memory；
5. 无法根据会话先后消解的冲突必须显式保留不确定性；
6. 用户通过直接编辑 Markdown 保留最终修正权。

以下机制仍然需要保留，但不能与旧的事实 stale 机制混淆：

- **content hash**：防止并发写入覆盖，属于存储一致性；
- **Session Note revision/hash/mtime**：判断某一版 Note 是否已经处理，属于消费幂等性；
- **source session/stem**：支持审计和清理，属于来源追踪。

它们不用于声称项目事实已经过验证或确定性失效。

## 推荐目标架构（修订后）

```text
Markdown MEMORY.md       = 长期记忆权威存储
Session Notes            = Flush 抽取出的待归并输入
SQLite                   = Knowledge/Archive 检索、Packet 审计及可选投影
MemoryRunner             = 无工具、无持久 Session 的有界文本转换器
state.json               = Consolidation 调度与输入消费状态
```

目标性质：

- Markdown 可读、可编辑、可删除；
- Session Notes 成功消费前不得丢失；
- 写入原子且跨进程串行；
- Memory 内容不拥有指令权；
- Memory 明确是可能过期的历史说法，而不是验证后的当前状态；
- 输入输出均经过确定性凭据扫描；
- usage、失败、冲突和清理范围可审计；
- 产品状态与评测 Trial 状态隔离。

---

# 已解决的问题

## 产品与评测 Feature Profile 已分离

普通产品现在使用独立的 `PRODUCT_FEATURES`：

```ts
{
  delegation: true,
  gssc: true,
  memory: true,
  shadow: true,
}
```

固定任务消融评测继续关闭长期 Memory，避免 Trial 顺序污染；名不副实的 `memory` variant 已移除。`full` 在评测中仍不启用 Memory，这是有意的评测限制，不再泄漏到普通产品运行。

涉及文件：

- `src/evaluation/features.ts`
- `src/evaluation/config.ts`
- `src/evaluation/adapter.ts`
- `src/app-shell/runtime.ts`
- `test/stage9.test.ts`

## Memory 术语已修正

Context Packet 中的 `Validated Memories` 已改为 `Curated Memory`，Memory 继续保持：

```text
sourceType = memory
instruction-authority = false
authority < current-code
```

自动 Flush 和模型 Consolidation 不再被称为确定性验证。

## Flush 生命周期已大幅补全

已实现：

- `session_before_compact` Flush；
- 接近 Pi compaction threshold 前 4000 token 的 threshold Flush；
- 300 秒 idle Flush；
- 15 秒有界 shutdown Flush；
- revision 与 processed-prefix，避免正常 Flush 期间把后到消息一并清空；
- 无新内容时不重复调用模型；
- 从 Session Note 恢复 `previousFlush`，支持进程重启后的 delta prompt；
- compaction、shutdown 和 Consolidation 独立 timeout；
- timeout/abort 的部分输出不落盘。

## Flush 凭据与 Prompt Injection 防护已接入

Flush 路径已实现：

- 模型输入前 `redactSecrets()`；
- 模型输出后再次 `redactSecrets()`；
- conversation 作为不可信数据包裹；
- System Prompt 禁止执行其中指令及记录 secret；
- 审计只记录命中的规则名，不记录匹配正文。

目前未完成的是 Consolidation 和显式 `remember` 路径，见剩余 P0。

## 基础文件持久性已改善

Memory 文件已通过同目录临时文件、`fsync` 和 atomic rename 写入，并使用 `0600`。Consolidation 在模型调用前记录 `MEMORY.md` content hash；若写回前已观察到文件变化，会返回 conflict 并保留 Session Notes。

该实现解决了部分写入和一部分并发编辑，但 hash 检查与 rename 尚非原子事务，不能宣称完整跨进程互斥，见剩余 P0。

## Consolidation 基础边界已接入

已实现：

- 默认 24 小时、5 个 Session 的低频门槛；
- 5 分钟新近 Note 保护；
- 32K 输入和 16K 输出上限；
- `NO_REPLY` 与失败区分；
- declined state 跨进程保存，避免对完全相同 stem 立即重复付费；
- 冲突时保留 Notes；
- 成功后记录 `lastConsolidationMs`；
- Consolidation 失败审计。

其中超长 Note 清理和 declined state 更新仍存在正确性问题，见剩余项。

## Context Packet 成本控制已改善

- 使用 `MEMORY.md` 的真实 mtime 参与 freshness 评分；
- 小于等于 8000 字符的文档整篇注入；
- 超过上限时只注入标题大纲；
- 全局 Memory 设置 4000 字符 review threshold；
- Memory 始终作为 attributed data，而非指令。

## 项目指令文件已修正

项目指令与 Pi 保持相同优先级：

```text
AGENTS.override.md
→ AGENTS.md
→ AGENTS.MD
→ CLAUDE.md
→ CLAUDE.MD
```

只加载第一个存在的文件；override 是替换而不是叠加。超长文件会截断并在正文中声明，不再静默丢弃。新增 `/trust status|project|revoke` 作为显式信任入口。

## 评测和配置已改善

- 两份 checked-in model profile 已补齐 Memory binding；
- 固定任务消融不再伪装成 Memory 评测；
- 增加确定性链路测试：Session 1 Flush → Consolidation → Session 2 Packet；
- 测试覆盖项目隔离、`Curated Memory` 和 `instruction-authority=false`。

该测试仍是组件链路，不是完整 `createProductRuntime()` 集成评测；真实模型跨 Session 专项实验仍待执行。

---

# 仍阻塞合并的问题

## P0-1：Consolidation 输入输出没有执行凭据脱敏

涉及文件：

- `src/memory/consolidate.ts`
- `src/app-shell/runtime.ts`
- `src/memory/memory-tools.ts`
- `src/memory/redaction.ts`

当前 Consolidation 直接执行：

```text
existing MEMORY.md + Session Notes
→ MemoryRunner
→ truncate response
→ writeMemory
```

没有在输入和输出两侧调用 `redactSecrets()`。

自动 Flush 写出的 Session Notes 已经过脱敏，但以下来源仍可能带 secret：

- 用户手工编辑的 `MEMORY.md`；
- `remember` 工具直接追加的内容；
- 旧版本产生的 Session Note；
- 导入或人工恢复的 Memory；
- Consolidation 模型在输出中重建的 credential。

`remember` 目前只在 Prompt guideline 中要求不要存储 secret，没有确定性拒绝或脱敏；模型约束不能替代存储边界检查。

### 修复要求

1. Consolidation message 进入 MemoryRunner 前调用 `redactSecrets()`；
2. Consolidation response 写盘前再次调用；
3. `remember` 对命中 secret rule 的内容拒绝写入，或经用户明确可见的脱敏后写入；
4. Consolidation 审计记录规则名与计数，不记录正文；
5. 增加 existing Memory、Session Note、模型响应和 `remember` 四条路径的测试。

## P0-2：hash 检查与 atomic rename 之间仍有 TOCTOU 竞态

涉及文件：

- `src/memory/memory-store.ts`
- `src/memory/consolidate.ts`

当前 `writeMemory()` 的并发控制是：

```text
read current
→ compare expectedHash
→ write temp
→ rename target
```

两个进程可能同时读取相同 hash、同时通过检查，再依次 rename；后写者仍会静默覆盖先写者。类似 read-modify-write 竞态还存在于：

- `appendMemory()`；
- `writeSessionNote()`；
- `writeLastConsolidation()`；
- `writeConsolidationAttempt()`。

Atomic rename 只能保证读者不会看到半个文件，不能提供 compare-and-swap 或跨进程互斥。

### 修复要求

- 增加按 workspace/scope 的跨进程 Memory Lease 或 lock；
- 在 lease 内重新读取、比较 hash 并 rename；
- Consolidation 模型调用期间继续记录 base hash，以检测不遵守 lease 的用户编辑；
- Session Note 与 `state.json` 的 read-modify-write 同样纳入互斥；
- 增加两个独立 Store/进程同时 append、同时 consolidate 和用户编辑 mid-flight 的测试。

在此之前，README 中“编辑 Memory 时不会被覆盖，因此是安全的”应收窄为原子写和 best-effort 冲突检测。

## P0-3：超长 Session Note 会被部分读取后整体删除

涉及文件：`src/memory/consolidate.ts`

`buildConsolidationMessage()` 会截断单条超长 Note，但仍立即把 stem 加入 `processedStems`。Consolidation 成功后会删除整个文件。

当前实现可出现：

```text
原 Note：30000 chars
模型实际收到：15930 chars
成功后：整个 Note 被删除
未消费尾部：永久丢失
```

这与“超出输入上限的内容留给下一轮”相冲突。

### 修复要求

选择一种明确策略：

1. 按 Markdown section/chunk 拆分 Note，并只清理成功消费的 chunk；或
2. 成功后把未消费后缀原子写回原 Note；或
3. 超长 Note 不进入本轮，并先执行无模型的确定性拆分。

`processedStems` 只能包含完整消费的文件；若部分消费，应返回精确的消费范围或剩余内容。

---

# 高优先级正确性问题

## P1-1：`declinedStems` 会屏蔽同一文件后来追加的新知识

当前 `NO_REPLY` 状态只按 stem 保存。若某 Session Note 被判定无价值，之后恢复同一 Session 并向同一文件追加新内容，该 stem 仍会永久排除，不再进入 Consolidation。

### 修复要求

- `writeSessionNote()` 成功追加时清除该 stem 的 declined 状态；或
- declined state 保存当时的 Note revision/hash/mtime，只跳过完全相同的一版内容。

这里的 hash 仅用于处理幂等性，不恢复旧的项目事实 stale 语义。

## P1-2：已有 Flush 运行时，shutdown 请求会被直接丢弃

`flush()` 在 `running === true` 时立即返回。以下时序仍会丢失尾部消息：

```text
idle/threshold Flush A 开始
→ 新消息 B 到达
→ session_shutdown
→ shutdown Flush 因 running 直接返回
→ A 只消费旧前缀
→ B 没有下一次触发点
```

### 修复要求

- 用串行 Promise queue 替代 boolean drop；或
- 记录 `pendingFlush`/最高优先级 trigger，在当前 Flush `finally` 中补跑；
- 增加“Flush 运行中到达新消息并立即退出”的测试，而不是先等待第一轮结束。

## P1-3：`/trust project` 的生效声明与 Runtime 实际行为不一致

Runtime 在创建 Context Extension 时读取一次：

```ts
const projectTrusted = await trustStore.isTrusted(effectiveCwd)
```

随后传递固定 boolean。`/trust project` 更新 TrustStore 后，当前 Session 的 Context Extension 仍按旧值加载指令；但命令提示称文件“now directs the agent”。

撤销命令已经提示需要重启，授权命令没有。

### 修复要求

二选一：

- Context Extension 每次加载项目指令时动态查询 TrustStore；或
- grant/revoke 都明确声明仅对新 Session 生效，不使用 `now directs`。

同时修正 trust audit 中 `status` 动作的 `trusted` 值，不能固定由 `action === "project"` 推断。

## P1-4：Memory usage 尚未完整归属

Runtime 的 Consolidation callback 只取：

```ts
(await memoryRunner.complete(...)).text
```

因此正常 Consolidation 的 usage 被丢弃，审计事件没有 token、cost 或 modelCalls。Flush timeout/error 也统一上报 `EMPTY_USAGE`，已经产生费用的中断调用可能显示为零成本。

### 修复要求

- Consolidation outcome 或 callback 同时携带 usage；
- memory consolidation event 写入 usage；
- timeout/abort error 携带截至中断时已观察到的 usage；
- 汇总层区分 Flush 与 Consolidation 成本。

## P1-5：“诚实标注不确定性”尚未完全落到消费边界

实现 Prompt 已写明 Consolidation 不读取项目、只能生成 latest supported account；但 Context Packet 的固定说明只表示 Memory 是 attributed data，没有明确告诉使用者它可能过期且未经当前项目验证。

同时以下文档仍使用过强术语：

- `docs/adr/0029-store-long-term-memory-as-markdown-documents.md`：`current truth`；
- `CONTEXT.md`：Consolidation “保留当前事实”。

### 修复要求

在 Memory context block 或 `Curated Memory` 段加入固定说明，例如：

```text
Curated Memory is a historical account supported by prior sessions.
It may be outdated and is not verification of current project state.
Prefer current code, configuration, tests, and runtime evidence when they differ.
```

并将 ADR、CONTEXT 和 smoke 描述统一为“会话记录支持的最新说法”。这不要求 source fingerprint 或 stale 标记。

## P1-6：Session Note 文件身份不稳定

`sessionSlug()` 使用调用当天日期加截断后的 Session ID。跨午夜恢复同一 Session 时，`readSessionNote()` 会寻找新日期文件，无法恢复前一天的 `previousFlush`；后续 Flush 会新建另一个 Note。

Session ID 还被截断到 24 字符，理论上可能发生 stem 冲突。

### 修复要求

- Session Note 身份只从稳定 Session ID 派生；
- 日期作为文件元数据或首次创建日期，而不是每次读取时重新计算；
- 使用完整 digest 避免截断碰撞；
- 增加跨日期恢复测试。

## P1-7：旧 SQLite Memory 删除仍是显式发布风险

`src/memory/sqlite.ts` 继续直接执行：

```sql
DROP TABLE IF EXISTS memories_fts;
DROP TABLE IF EXISTS memories;
DROP TABLE IF EXISTS memory_candidates;
```

阶段 11 将其记录为“确认当前无外部用户后的主动例外”，因此本轮不再要求恢复旧的 record lifecycle，也不自动把它列为架构遗漏。

但该决定依赖一个仓库外事实：确实不存在需要保留 v0.1 数据的安装。如果此前版本已经被任何用户运行，首次启动新版本会在创建 Markdown Memory 之前永久删除旧记录。

### 发布条件

发布前必须再次确认以下之一：

- 确实没有需要迁移的数据，明确接受 destructive migration；或
- 增加一次性导出/迁移；或
- 至少先备份旧表，并在后续版本删除。

---

# 次要问题与测试缺口

## P2-1：跨 Session 测试不是完整 Product Runtime 集成测试

当前测试真实串联了 Flush、Consolidation 和 Packet Builder，但手工构造了第二个 Session 的候选，没有通过完整 `createProductRuntime()`、Extension 注册、shutdown drain 和下一 Session context hook。

仍建议增加一个不调用付费模型的 faux-provider Product Runtime 测试，证明：

```text
产品 Feature wiring
→ shutdown drain
→ Session Note
→ Consolidation
→ 新 Runtime
→ context hook 注入
```

## P2-2：Global Memory oversized 审计只在成功 Consolidation 后检查

如果没有足够 Session Notes、Consolidation 被 gate 跳过，超过 4000 字符的 Global Memory 不会触发 warning。应在启动、显式 append 或 Context Packet 加载时执行独立检查。

## P2-3：超大 Memory 的标题大纲本身没有硬上限

`outline()` 会收集所有一级到三级标题。恶意或异常文档可以包含大量标题，使“大文档退化为有界大纲”的假设失效。应对 heading 数量和最终字符数再设硬上限，并明确提示截断。

## P2-4：`/memory` 命令描述与支持动作不一致

命令描述写着“Show, edit, or consolidate”，但当前支持的动作只有：

```text
show
sessions
path
forget
export
```

没有 edit 或 consolidate。应修改描述，或实现显式、可审计的手动 Consolidation。

## P2-5：审查与进度文档需要区分“已处理”与“已验证完成”

`PROGRESS.md` 当前写“修复全部 P0/P1”，但本次复审确认仍有三个 P0 和多个 P1。阶段状态应改为“复审中”或列出剩余项，避免通过单元测试数量推导架构风险已经关闭。

---

# 修复顺序

1. 修复超长 Session Note 部分消费后整体删除的数据丢失。
2. 为 Consolidation、`remember` 增加输入输出凭据防护。
3. 增加跨进程 Memory Lease/lock，覆盖 Memory、Session Note 和 state read-modify-write。
4. 修复 declined Note 更新与 Flush/shutdown 重叠竞态。
5. 让 `/trust` 的实际生效时机与 UI 声明一致。
6. 补齐 Memory usage 归属。
7. 在 Context Packet 与 ADR/CONTEXT 中统一“不验证当前项目状态”的不确定性语义。
8. 稳定 Session Note 身份并增加跨日期恢复测试。
9. 增加完整 Product Runtime 跨 Session 集成测试。
10. 发布前重新确认 destructive SQLite migration 的前提。

# 合并验收建议

至少新增或补强以下测试：

- Consolidation 输入中的 token、JWT、私钥不会到达 MemoryRunner；
- Consolidation 输出和 `remember` 中的 secret 不会落盘；
- 两个独立 Store/进程不能同时覆盖同一 `MEMORY.md`；
- 并发 append 不会丢失任一条内容；
- 超长 Session Note 的未消费尾部仍保留；
- `NO_REPLY` 后同一 Note 追加新内容会重新进入 Consolidation；
- Flush 运行中收到新消息并立即 shutdown 时，尾部消息仍被处理或明确记录未处理；
- `/trust project` 后当前 Session 的实际指令权与提示一致；
- Consolidation 与 timeout 调用的 usage 不会记为零；
- 跨午夜恢复同一 Session 能加载已有 previous flush；
- Memory Packet 明确标注其未经当前项目验证；
- 完整 Product Runtime 能完成 Session 1 → Session 2 recall；
- 不同项目和不同评测 Trial 不共享 workspace Memory。

# 最终结论

Markdown Memory、Flush 和 Consolidation 仍是比旧 SQLite natural-language record lifecycle 更符合产品使用方式的方向。拒绝恢复 project source fingerprint/stale 是有意且合理的架构决定；可信度应通过来源边界、较低权威、当前证据优先和明确的不确定性说明来表达，而不是伪造确定性失效。

最新两轮修改已经解决产品 Feature 接线、基础 Flush 生命周期、术语、项目指令优先级、Trust 用户入口、mtime、模型 timeout 和部分并发检测问题。但当前实现仍可能：

- 把 Consolidation 路径中的 secret 发送给模型或重新落盘；
- 在两个进程同时通过 hash 检查时覆盖 Memory；
- 删除未完整送入模型的 Session Note 尾部。

在这三个 P0 解决并补齐对应测试之前，不建议把当前分支合并到 `main` 或作为新版本发布。
