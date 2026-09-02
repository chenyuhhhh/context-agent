# Memory System 重构审查与修复状态

- 审查分支：`refactor/memory-system`
- 对比分支：`main`
- 首轮审查提交：`051ebe0`
- 第二轮复审提交：`04b5755`
- 第三轮复审提交：`3d572e1`
- 第四轮修复提交：`f000340`
- 第五轮修复提交：`b01d619`
- 第六轮替代实现：`5a44783`
- 第七轮修复提交：`bbc8af4`
- 第八轮修复提交：`da7bda6`
- 第九轮修复提交：`e517eb7`
- 第十轮修复提交：`522e265`
- 第十一轮修复提交：`4b036de`
- 第十二轮修复：当前工作区（待提交）
- 当前复审基线：`26911cd`
- 本轮主要提交：
  - `dc7157d`：Consolidation hash 校验、单锁提交及 Lock owner token
  - `f000340`：活 PID 不按 heartbeat 回收、typed cancellation、Trust 动态重载和测试修复
  - `4f1e4c2`：记录第四轮修复及本机/跨主机锁保证
- 当前结论：第十二轮三个 P0 已通过共享 cross-process coordination transaction、完整 generation journal 和 expected-prefix marker 协议关闭；Flush 也绑定 forget epoch，legacy unverifiable marker 安全归零。当前确定性与真实多进程验证通过，未发现新的数据丢失/遗忘复活 blocker。项目仍处开发阶段且无须保留旧数据，destructive 旧 SQLite table DROP 已明确接受，不再是发布前确认项。本文末尾的第十三轮实施结论取代前文历史结论。

## 验证情况

本次复审完成：

```text
git diff --check  通过
npm run verify    通过
TypeScript typecheck 通过
12 个测试文件、96 个测试通过
build 通过
```

本次复审没有重新执行需要凭据和付费模型调用的 `npm run smoke:memory`。`PROGRESS.md` 记录本轮修改后曾通过 16 项 `gpt-5.6-luna`（low）model smoke；该记录不是本次复审重新产生的证据。

本次还使用当前 build 做了三个定点复现：

1. Consolidation 模型调用期间向已读取的 Session Note 追加内容，最终 Note 被删除，新内容丢失；
2. 把 Memory Lock 的 `staleAfterMs` 缩短后，仍存活的 owner 被第二个调用者夺锁，两个 work 同时进入临界区；
3. 声明 32000 字符上限的 Consolidation message 实际可达到 32028 字符。

---

# 架构决定澄清

## 不恢复 project source fingerprint / deterministic stale

本轮仍接受 ADR-0029 的决定：不恢复旧的 project source fingerprint 和确定性 stale 生命周期。这不再作为遗漏或合并阻塞项。

旧机制要求自然语言记忆依附某个项目文件，并在文件变化时失效。它无法合理覆盖：

- 特定环境下的测试或工具陷阱；
- 构建、部署和调试操作顺序；
- 失败过的方案及其根因；
- 不对应单个源码文件的架构决策；
- Session 中形成的工作机制和经验。

当前可信度语义是：

1. Consolidation 只读取既有 Memory 与 Session Notes，不读取项目状态；
2. 产出是“会话记录支持的最新说法”，不是当前代码真相；
3. Memory 位于 `Curated Memory`，始终为 `instruction-authority=false`；
4. 当前用户要求、代码、配置、测试和运行证据优先；
5. 无法消解的冲突必须显式保留不确定性；
6. 用户保留直接编辑 Markdown 的最终修正权。

以下 hash/revision 仍然必要，但只用于存储一致性和消费幂等性：

- `MEMORY.md` content hash；
- Session Note content hash/revision/mtime；
- Lock owner token/heartbeat；
- source session/stem。

它们不能被描述为项目事实已经验证或确定性失效。

## 目标架构

```text
Markdown MEMORY.md       = 长期记忆权威存储
Session Notes            = Flush 产生、等待安全消费的输入
SQLite                   = Knowledge/Archive 检索与 Packet 审计
MemoryRunner             = 无工具、无持久 Session 的有界转换器
Memory Lock/Lease        = 跨进程写入互斥
state.json               = Consolidation 调度和消费状态
```

关键性质：

- Session Note 完整消费前不得删除；
- 模型调用期间 Note 或 Memory 发生变化时必须 conflict，而不是覆盖；
- 所有 agent-owned read-modify-write 跨进程串行；
- Lock 不能被另一进程从仍存活的 owner 手中夺走；
- 输入输出均经过凭据扫描；
- Memory 明确可能过期且不拥有指令权；
- usage、失败、冲突、脱敏和清理范围可审计；
- 产品状态与 Evaluation Trial 状态隔离。

---

# 本轮已解决的问题

## Consolidation 与 `remember` 已增加凭据边界

已实现：

- Consolidation 输入进入 MemoryRunner 前执行 `redactSecrets()`；
- 模型响应写入 `MEMORY.md` 前再次扫描；
- 脱敏规则名进入 outcome 和审计事件，不记录匹配正文；
- `remember` 命中凭据模式时确定性拒绝写入；
- 测试覆盖手工编辑的 Memory、旧 Session Note 和模型重建 credential。

上一轮 P0-1 已关闭。

## 超长 Session Note 不再无条件整体删除

`buildConsolidationMessage()` 现在区分：

- 完整读入的 `processedStems`；
- 只读入 head 的 `partial`；
- 未读 remainder。

成功 Consolidation 会先把 remainder 写回，再删除完整消费的 Note。上一轮“只送入一部分却删除整个文件”的直接缺陷已经修复。

但 Note 在模型调用期间仍可能被追加，提交阶段没有重新校验 Note 版本，仍可发生另一种数据丢失，见当前 P0-1。

## 基础跨进程 Memory Lock 已接入

新增 `src/memory/memory-lock.ts`，通过独占创建目录实现互斥；以下 read-modify-write 已开始使用 Lock：

- `writeMemory()` hash compare + rename；
- `appendMemory()`；
- `writeSessionNote()`；
- `replaceSessionNote()`；
- declined state、last attempt 和 last consolidation 更新。

这关闭了两个正常短写入同时通过 hash 检查的原始 TOCTOU 路径。

但 stale reclaim 仍可夺走活 owner 的锁，release 也没有 owner token 校验，因此完整互斥性质尚未成立，见当前 P0-2。

## Flush 并发请求改为串行队列

shutdown、idle、threshold 和 compaction Flush 不再因 `running` boolean 直接丢弃；新请求会排到当前 Flush 之后。测试已覆盖：

```text
Flush A 运行
→ 新消息到达
→ session_shutdown
→ shutdown Flush 排队
→ 新消息被第二轮处理
```

基础尾部消息竞态已关闭。Runtime 的整体 shutdown deadline 仍只停止等待、不取消任务，见 P1-3。

## Memory usage 已补充

- Consolidation outcome 可携带 usage；
- Runtime 将 usage 写入 consolidation event；
- `MemoryRunnerError` 在 timeout 时携带已观察到的 usage；
- Flush timeout 不再统一记为零成本。

## Trust 状态改为每轮动态查询

Context Extension 在每次 input 时查询 TrustStore，不再只捕获 Runtime 启动时的 boolean。`/trust project` 和 `/trust revoke` 的提示均改为下一条消息起生效，审计记录使用实际状态。

当前 Product Runtime 集成测试只验证默认 untrusted，尚未真正执行动态 grant/revoke，见测试缺口。

## Memory 不确定性已进入消费边界

Context Packet 的 `Curated Memory` 段现在固定说明：

```text
This is a historical account supported by earlier sessions.
It may be outdated and is not verification of the current project state.
Prefer current code, configuration, tests, and runtime evidence wherever they differ.
```

ADR-0029 与 `CONTEXT.md` 已统一为“会话记录支持的最新说法”，没有恢复 source fingerprint/stale。

## Session Note 身份已稳定

Session Note stem 现在只由 Session ID 的可读前缀和 SHA-256 摘要后缀派生，不再根据调用当天日期变化，避免跨午夜恢复同一 Session 时创建第二个文件。

## Context 成本和治理细节已改善

- 超大 Memory 标题大纲增加 heading 数量和字符硬上限；
- Global Memory oversized 在启动时独立检查；
- `/memory` 描述与实际支持动作对齐；
- declined Note 追加新内容时清除旧 verdict。

## Product Runtime 集成链路已增加

新增 `test/product-memory-integration.test.ts`，通过 `createProductRuntime()` 和 faux provider 覆盖：

- 普通产品启用 Memory Tools；
- Session 1 shutdown Flush；
- 手工 Consolidation；
- Session 2 Context Packet recall；
- workspace 隔离；
- Evaluation Trial 不写长期 Memory；
- 未信任项目指令无 instruction authority。

测试发现 `session_shutdown` 只在 `dispose()` 中触发，原 drain 顺序会遗漏最终 Flush；Runtime 现于 dispose 后再次等待 shutdown background work。

---

# 当前仍阻塞合并的问题

## P0-1：Consolidation 期间追加到 Session Note 的内容会被删除

涉及文件：

- `src/memory/consolidate.ts`
- `src/memory/memory-store.ts`

当前流程：

```text
读取 Session Note A
→ 释放所有 Lock
→ 模型调用
→ 同一 Session 向 A 追加新内容 B
→ 写入 MEMORY.md
→ replace partial / remove processed stems
```

Consolidation 只校验 `MEMORY.md` 的 base hash，没有记录或重新校验 Session Note hash。`removeSessionNotes()` 也不持锁；`replaceSessionNote()` 会用模型调用前计算的 remainder 覆盖当前文件。

因此：

- 完整 Note 在模型运行期间被追加时，新内容会随文件删除；
- partial Note 在模型运行期间被追加时，新内容会被旧 remainder 覆盖；
- 5 分钟 recency guard 只能降低概率，不能保证 Session 不会恢复或继续写入。

当前 build 已定点复现：在 `complete()` callback 中调用 `writeSessionNote()` 追加内容，Consolidation 返回 `completed`，随后 `listSessionNotes()` 为空。

### 修复要求

增加一个原子的 Consolidation commit：

1. 构建 message 时记录每个 Note 的 content hash；
2. 模型调用在 Lock 外执行；
3. 提交时获取 Memory Lock；
4. 在同一临界区重新验证 `MEMORY.md` 和所有将修改/删除的 Note；
5. 任一 hash 不一致则返回 conflict，Memory 和 Notes 均不改变；
6. 校验成功后在同一临界区写 Memory、写 partial remainder、删除完整 Note、更新 state。

`removeSessionNotes()` 不应继续作为不持锁的公开提交步骤使用。

## P0-2：Memory Lock 会从仍存活的 owner 手中被按年龄夺走

涉及文件：`src/memory/memory-lock.ts`

当前 reclaim 条件：

```ts
if (!Number.isFinite(age) || age > staleAfterMs || !processAlive(owner)) {
  await rm(lockPath, { recursive: true, force: true });
}
```

只要 Lock 年龄超过 `staleAfterMs`，即使同主机 owner 仍存活并仍在临界区，也会删除 Lock。第二个 writer 随后可以进入；原 owner 在 `finally` 中又会无条件删除当前 Lock 目录，可能删除第二个 owner 的 Lock。

使用较短 `staleAfterMs` 运行相同代码路径时，两个 work 同时进入临界区，`maxInside = 2`。默认值 60 秒只改变触发时间，不改变互斥失效逻辑。

### 修复要求

- 同主机 owner 仍存活时不能只因年龄回收；
- 若需要限制最长持有时间，改用有 heartbeat 的 lease，而不是删除活锁；
- owner 增加随机 token/nonce；
- release 前重新读取 owner，只在 token 仍匹配时删除；
- reclaim 和 acquire 也要防止旧 owner 删除新 owner；
- 增加“持锁超过 staleAfterMs 但进程仍活”的测试。

---

# 高优先级正确性问题

## P1-1：32K Consolidation 输入仍不是硬上限

涉及文件：`src/memory/consolidate.ts`

`used` 当前没有精确计入：

- Existing Memory header；
- Session header；
- partial 标记；
- parts 之间的 `\n\n`。

当前 build 可构造：

```text
MAX_CONSOLIDATION_INPUT_CHARS = 32000
message.content.length        = 32028
```

### 修复要求

按实际 framed part 计算预算，而不是使用近似 overhead。返回前必须满足：

```ts
message.content.length <= MAX_CONSOLIDATION_INPUT_CHARS
```

测试至少覆盖 existing Memory + 单个完整 Note、partial Note、多 Note 和 Unicode 内容。

## P1-2：Partial Note 返回 `NO_REPLY` 后会重复提交相同前缀

当 message 只有 partial Note 时：

- `processedStems` 为空；
- `writeConsolidationAttempt()` 写入空 stems；
- 原 Note 不替换为 remainder；
- 下次启动再次提交同一 head 并重复付费。

当 message 同时包含完整 Notes 和 partial Note 时，只有完整 stems 被 declined，partial head 仍会重复。

### 修复要求

`NO_REPLY` 也必须安全提交消费进度：

- 对完整 Note 记录 declined；
- 对 partial Note 把已读 head 视为已消费并写回 remainder；
- 提交前执行与成功路径相同的 Note hash 校验；
- remainder 是新版本，不应继承旧 head 的 declined verdict。

## P1-3：shutdown deadline 只停止等待，没有取消 Memory 工作

涉及文件：

- `src/app-shell/runtime.ts`
- `src/memory/flush-extension.ts`
- `src/memory/memory-runner.ts`

Runtime 使用 `Promise.race()` 等待 background work；deadline 到达后继续 dispose/close，但没有 abort 仍在运行或排队的 Flush/Consolidation。

可能时序：

```text
threshold Flush（最长 60 秒）运行
→ shutdown Flush 排队（最长 15 秒）
→ post-dispose drain 20 秒到期
→ Runtime 返回并关闭资源
→ 两轮 Memory 工作仍在后台继续
```

另外：

```ts
Math.max(drainTimeoutMs, SHUTDOWN_WORK_TIMEOUT_MS)
```

使 headless 产品实际可能等待 120 秒，benchmark profile 为 240 秒，与文档“shutdown work 上限 20 秒”不一致。

### 修复要求

- 为所有 Memory background work 建立独立 AbortController；
- shutdown deadline 到达时取消正在运行及尚未开始的 Memory 请求；
- queue wait 也计入请求 timeout，而不是只限制模型调用；
- 明确区分 Shadow drain 与 shutdown Memory drain；
- 文档与实际 deadline 使用同一语义。

## P1-4：`ensureScaffold()` 没有纳入 Memory Lock

`ensureScaffold()` 执行：

```text
stat missing
→ write scaffold
```

但未持 Lock。两个 Runtime 同时启动时，一个进程可能在另一个进程 `stat` 之后写入真实 Memory，随后被迟到的 scaffold rename 覆盖。

### 修复要求

在 Memory Lock 内重新检查文件是否存在，只对仍不存在的文件写 scaffold。Global 与 Workspace 两个文件可以在同一临界区初始化。

## P1-5：Consolidation 输出仍缺少结构校验

Flush 会拒绝没有 `##` header 的模型输出；Consolidation 只处理空文本和 `NO_REPLY`，其他任意文本都会覆盖整个 `MEMORY.md`。

需要在写入前至少检查：

- 存在合法 Markdown section；
- 输出不是被截断到无完整结构的 partial response；
- 脱敏后仍有有效内容；
- malformed response 返回 failed/rejected，并保留 Notes。

---

# 发布条件与次要问题

## 旧 SQLite Memory 删除仍是显式风险接受

`src/memory/sqlite.ts` 继续删除旧 `memories` 与 `memory_candidates` 表。项目记录的前提是当前没有外部用户，因此接受 destructive migration。

发布前仍需再次确认以下之一：

- 确实不存在需要保留的 v0.1 数据；
- 增加一次性迁移/导出；
- 至少先备份旧表。

这与是否恢复 source fingerprint/stale 无关。

## 测试与文档缺口

### Product trust 集成测试名称与行为不一致

`test/product-memory-integration.test.ts` 中“loads a trusted project's instruction file as instructions”实际只验证默认 untrusted：

```text
instruction-authority=false
```

没有执行 `/trust project`，也没有验证同一 Runtime 下一条消息变为 `instruction-authority=true`。应改名并补充真正的 grant/revoke 测试。

### 多进程压测没有 checked-in harness

`PROGRESS.md` 记录“6 进程 × 30 轮、240 次并发追加零丢失”，但仓库测试只使用同进程多个 `MemoryStore`，没有 `child_process`/worker harness。该压测不能从仓库重放。

建议把最小多进程回归脚本加入 test fixture，至少覆盖：

- 多进程 append；
- owner 创建目录到写 owner file 的认领间隙；
- owner crash；
- 活 owner 超过 staleAfterMs；
- stale takeover 后旧 owner release。

### DESIGN 中 Session Note 路径已过期

`DESIGN.md` 仍写：

```text
sessions/<date>-<sid>.md
```

实现已改为稳定的 Session ID prefix + digest，应同步文档。

### 审查文档状态

本文件已更新至 `3d572e1`。`PROGRESS.md` 当前声称阶段 13/14 已关闭全部审查项，但本轮确认仍有两个 P0 和多个 P1；在修复前应把状态改为“复审中”，避免把通过的测试数量等同于数据一致性已经成立。

---

# 建议修复顺序

1. 为 Consolidation 增加 Note hash 校验和单锁提交，阻止模型调用期间的追加内容被删除。
2. 修复 Memory Lock 活 owner 回收与 owner token release。
3. 精确执行 32K 输入硬上限。
4. 修复 partial `NO_REPLY` 的消费进度。
5. 让 shutdown deadline 真正取消 Memory 工作。
6. 把 scaffold 初始化纳入 Lock。
7. 增加 Consolidation 输出结构校验。
8. 补齐动态 Trust 与真实多进程测试。
9. 同步 DESIGN 和 PROGRESS 状态。
10. 发布前重新确认 destructive SQLite migration 前提。

# 合并验收建议

至少增加以下回归测试：

- Consolidation 模型运行期间向完整 Note 追加内容，提交必须 conflict 且新内容保留；
- Consolidation 模型运行期间向 partial Note 追加内容，不能被旧 remainder 覆盖；
- 活 owner 持锁超过 staleAfterMs 时第二个 work 仍不能进入；
- stale takeover 后旧 owner 不能删除新 owner Lock；
- `buildConsolidationMessage().content.length` 在所有输入组合下不超过 32000；
- partial Note 返回 `NO_REPLY` 后下一轮从 remainder 开始；
- shutdown deadline 到达后 MemoryRunner 确实收到 abort；
- 两个 Runtime 同时初始化 scaffold 不会覆盖真实 Memory；
- malformed Consolidation 输出不会覆盖 `MEMORY.md`；
- `/trust project` 后同一 Runtime 下一条消息获得 instruction authority，revoke 后再次失去；
- 使用独立子进程执行并发 append 和 crash recovery；
- Product Runtime Session 1 → Session 2 recall 继续通过；
- Evaluation Trial 继续不产生长期 Memory 状态。

# 第五轮复审：`4f1e4c2`

## 已确认关闭

- Consolidation 提交会在同一 Memory Lock 内重新校验 `MEMORY.md` 与所有 Session Note hash；模型调用期间追加 Note 会返回 conflict，不再删除新内容。
- 本机 owner PID 仍存活时不再按 heartbeat age 回收，release 会校验 owner token。
- abort 不再作为空文本返回；Consolidation cancelled 路径不修改 Memory、Notes 或 declined state，Flush 也不推进消费进度。
- 32K Consolidation framing、partial `NO_REPLY`、malformed response、scaffold Lock 和 shutdown abort 后的短暂 settle 均已有实现和回归测试。
- 动态 Trust 集成测试已经精确匹配 `instruction:AGENTS.md`，不再被用户输入自身的 instruction authority 误导。
- 干净 checkout 缺少 `dist` 时，多进程测试会先构建并真实启动子进程，不再静默 return。

## 当前验证

```text
git diff --check                                           通过
npm run verify                                             通过
TypeScript typecheck / build                               通过
13 个测试文件、111 个测试                                  通过
npm run clean && npx vitest run test/memory-multiprocess.test.ts
                                                            3 个测试真实运行并通过，约 9.6 秒
```

本轮没有重新执行需要凭据和付费模型调用的 `npm run smoke:memory`。`PROGRESS.md` 中的 smoke 记录来自实现阶段，不是本次复审重新产生的证据。

## P0-1：多个等待者同时回收 dead owner 时仍可破坏互斥

涉及 `src/memory/memory-lock.ts:143-164`。

当前等待者先读取 owner，再执行无条件 recursive `rm(lockPath)`。这不是针对已读取 token 的 compare-and-swap。多个进程同时看到同一个 dead owner 时，较迟完成的 `rm` 可以删除另一个等待者刚创建的新 Lock：

```text
A、B 同时读取 dead owner T
A 删除旧目录并重新 mkdir
B 的延迟 rm 删除 A 的新目录
B 或 C 重新获得目录
A、B 同时进入 work，或 A 在 writeOwner rename 时收到 ENOENT
```

当前 build 的真实子进程定点压测已同时复现两种结果：

- 30 个竞争者中有调用在 `writeOwner()` 的 rename 处因 Lock 目录被另一 reaper 删除而报 `ENOENT`；
- 40 个竞争者回收同一 dead owner 时，两个 150ms 同步临界区发生重叠（一次试验中前两个区间分别为 `2954–3104` 与 `2966–3116`，并有一个进程失败）。

现有测试只覆盖一个 crasher 后接一个 waiter，没有覆盖多个 waiter 同时回收，因此无法发现该竞态。不能继续把当前目录锁描述为“实际上互斥”。修复应使用具备 crash-release/所有权原语的锁实现，或增加写入者校验的 fencing 语义；仅在 `rm` 前再次读取 token 仍是 TOCTOU。

## P0-2：并发 Trust 更新可以撤销用户刚完成的 revoke

涉及 `src/app-shell/trust.ts:58-69`。

`setTrusted()` 在实例缓存上做 read-modify-write，没有跨进程锁，也不是原子合并。两个 Runtime 共用同一 `trust.json` 时，一个进程 revoke 项目 X，另一个进程 grant 项目 Y，可以由后写者把其旧快照中的 X 再写回。当前 build 连续 10 次定点试验均得到：

```json
{ "trusted": ["/x", "/y"] }
```

即 `/x` 的 revoke 丢失。Trust 决定项目文件能否获得 instruction authority，这属于安全边界，不是普通的最终一致性问题。应在跨进程临界区内重新读取、修改并原子 rename；缓存失效策略也不能只依赖可能具有粗粒度的 mtime。

## P1-1：多进程测试可能运行过期的 `dist`

`test/memory-multiprocess.test.ts:38-50` 只检查两个构建产物是否存在。如果工作区保留上一次提交的 `dist`，`npm run verify` 会先运行测试、最后才 build，因此子进程测试的是旧实现，却仍报告当前源码通过。应把 build 放到 test 前，或让 fixture 确定构建产物与当前源码一致；“存在即复用”不足以证明测试有效。

## P1-2：超长 Consolidation 输出仍可能以截断片段提交

`consolidateMemory()` 先 `truncate(..., MAX_CONSOLIDATION_OUTPUT_CHARS)`，再只检查截断内容中是否存在任意 `##`。一个以合法 section 开头、但超过上限的回答会被截断到半句，随后替换完整 `MEMORY.md` 并删除已消费 Notes。上一轮提出的“输出不是 partial response”尚未真正关闭。更安全的处理是对超限响应返回 failed/rejected 并保留 Notes，或使用可验证的完整 framing，而不是静默截断后提交。

## 第五轮合并结论

Markdown Memory 方向和不恢复 project source fingerprint/stale 的决定继续成立；`dc7157d` 与 `f000340` 也确实关闭了上一轮两个直接数据消费 P0。但 dead-owner cleanup 仍可让两个真实进程同时进入临界区，且 Trust revoke 可被并发更新复活。在两个新 P0 修复并增加对应多进程回归测试之前，不建议合并到 `main` 或发布。

# 第六轮复审：`2ceb99c`

## 已确认关闭

- Trust 的普通并发 grant/revoke 已在锁内重新读取，未发生 Lock crash/reclaim 时不再写回旧快照。
- 超长 Consolidation 输出现在返回 failed，保留原 Memory 与 Session Notes，不再截断提交。
- 多进程测试不再仅因 `dist` 存在就复用旧 build。

## P0：dead-owner cleanup 仍可删除新 owner 的 Lock

涉及 `src/memory/memory-lock.ts:178-214`。

`b01d619` 将新 owner 放入 staging directory，再以 atomic rename 发布到 canonical `lockPath`。这只保证多个**获取者**中一次 rename 成功，不能约束已经读取 dead owner、正在异步执行 `rm(lockPath)` 的旧 reaper：

```text
A、B 都读取 canonical Lock 中的 dead owner T
A 的 rm 完成
A 将完整 staging directory rename 到 canonical path 并进入 work
B 较迟完成的 rm 删除 A 的 canonical directory
B 将自己的 staging directory 发布并进入 work
A、B 临界区重叠
```

也就是说，代码注释所称“只有一个原语决定所有权”与实现不符：`src/memory/memory-lock.ts:202-214` 仍先读取 owner/liveness，再无条件 recursive remove canonical ownership primitive。Atomic acquisition 不能防止 acquisition 之后发生 delayed deletion。

本轮使用每个子进程独立 stdout 与同机 `process.hrtime.bigint()` 重新测量，避免共享日志交错误报。预置同一个 dead owner、每轮 8 个子进程、临界区同步占用 100ms：**25 轮中 18 轮发生重叠，零子进程异常**。其中一轮前两个区间为：

```text
36558924979060–36559025025690
36558926973440–36559027042972
```

现有 checked-in `test/memory-multiprocess.test.ts` 仍只覆盖“一个 crasher → 一个 waiter”，没有覆盖多个 waiter 同时回收同一 dead owner，因此 3 项测试通过不能验证该路径。

此问题也削弱 `TrustStore` 的修复：普通竞争可被串行，但若 `trust.json.lock` 来自崩溃进程，多个 Runtime 同时回收时仍可能进入 Trust read-modify-write 临界区并恢复已 revoke 项目。

### 修复要求

不要继续用“读取 owner 后删除 canonical acquisition primitive”实现自动 recovery。至少选择一种具有完整保证的方案：

- 使用进程崩溃时由 OS 自动释放的 advisory lock；
- 使用同机 SQLite transaction 等已有 crash-release 互斥原语；
- 暂时禁止自动 stale reclaim，失败关闭并提供显式维护恢复；
- 或引入由每个最终写入者校验的严格 fencing token。

仅将 acquisition 改为 mkdir/rename、在 `rm` 前重读 token，或继续增加 staging 名称，都不能消除 delayed destructive operation 的 TOCTOU。

## P1：`npm run verify` 当前不稳定

本轮 `npm run verify` 实际失败：`test/memory.test.ts:699` 的 12-way lock contention 在 5 秒后 timeout，最终为 112/113 tests passed。随后单独运行该测试约 366ms 通过，说明是全套测试中的不稳定性，而不是确定性断言失败。

主要诱因是 `test/memory-multiprocess.test.ts` 在 Vitest 已并行运行其他测试时嵌套执行完整 `npm run build`；这既清理/重写 `dist`，也与同轮文件系统密集测试竞争。更稳定的顺序是让顶层 verify 先 build，再 test，并让多进程 fixture 只验证并使用本轮明确构建的产物，而不是在测试进程中嵌套构建。

## 第六轮合并结论

第五轮的 Trust lost update、stale `dist` 和超限 Consolidation 输出问题基本关闭；但最关键的 dead-owner 多等待者互斥问题没有关闭，新的“单一原语”文档结论已被同样的独立子进程计时反证。修复并加入 checked-in 的 8-way dead-owner reclaim 回归测试前，不建议合并或发布。

# 第七轮复审：`5cf3155`

## 方向判断

放弃通用跨进程目录互斥锁、把普通 Memory/Session Note 写入改为 append-only，是明显更简单且更容易验证的方向。它确实移除了普通追加之间的 read-modify-write lost update，也不再需要 heartbeat、dead-owner reclaim 和 token release。

但当前实现只把**写入端**改成 append；Consolidation 仍会改写 `MEMORY.md`、改写 partial Note、删除完整 Note，并更新 snapshot state。Append-only writer 与 destructive compactor 之间仍需要原子提交边界。参考实现声称“duplicate consolidation is idempotent”不能替代本项目自己的提交证明。

## P0-1：Consolidation 的 hash 校验仍不是 CAS，追加内容会被覆盖或删除

涉及 `src/memory/memory-store.ts:248-290`。

`commitConsolidation()` 当前流程是：

```text
read MEMORY.md / Note → 比较 expected hash → await
→ writeFileAtomic(MEMORY.md) / rewrite remainder / rm Note
```

校验与 destructive action 不是同一原子操作。并发 append 可以发生在校验返回之后、rename/remove 之前。已用当前 build 确定性复现两条路径：

1. 在 `readMemory()` 返回旧内容后执行 `appendMemory("## Explicit …")`，commit 仍返回 `committed`，随后 atomic rename 覆盖显式 append；
2. 在 `readNoteState()` 返回旧 hash 后执行 `writeSessionNote("… appended between check and delete")`，commit 仍返回 `committed`，随后 Note 被删除，追加内容永久丢失。

两个并发 Consolidation 也不是幂等提交：以相同 base hash 和 Note hash、不同合法模型输出同时调用，连续 5 次均得到两个 `committed`，最终 `MEMORY.md` 在 A/B 之间非确定地 last-writer-wins。模型输出不是确定性函数，不能假设两个结果等价。

因此 README/ADR/DESIGN 中“提交重新校验即可保证手工编辑和 session append 安全”的说法目前不成立。要保留无锁方向，需要把 compaction 数据模型也改成 immutable/append-only（例如唯一版本文件 + 非破坏消费记录），或为 Consolidation commit 使用真正的事务/CAS；仅使用 best-effort model-call lock 不足以保护最终写入。

## P0-2：Trust 获取超时后会无锁写入并删除别人的 Lock

涉及 `src/app-shell/trust.ts:70-106`。

自旋循环在 deadline 到达时直接 `break`，与成功 `open(lockFile, "wx")` 使用相同出口。随后调用者无条件进入 read-modify-write，并在 finally 中无条件 `rm(lockFile)`。当前 build 定点复现：预置一个 fresh lock 后调用 `setTrusted()`，约 5008ms 后它仍写入 trust，并删除预置 Lock。

这既能让两个 writer 同时覆盖 snapshot，也能让超时调用者释放另一个活 writer 的锁。Trust 决定项目文件是否拥有 instruction authority，不能把“用户可以再操作一次”作为安全边界。最低修复要求是 timeout 必须抛错/失败关闭，且只有明确获得 ownership 的调用者才能 release；更简单的无锁模型是按 project 使用独立 marker，或使用 append-only trust event log，而不是共享 whole-set snapshot。

## P1-1：best-effort Consolidation Lock 在同一进程内必然无法区分调用者

`ConsolidationLock` 只写 PID。两个同进程 caller 并发 acquire 时写入相同值，二者都能回读自己的 PID 并认为获胜。这不是“rare”竞争；嵌入式 API 在一个 Node 进程创建多个 Runtime 时可稳定发生。即使改为随机 token，它也只能减少重复模型费用，不能修复 P0-1 的 destructive commit race。

checked-in 测试只断言四个进程中“至少一个 skipped”，没有断言唯一 winner，也没有覆盖同进程调用者；这与建议锁语义一致，但不能作为 Consolidation 提交安全证据。

## P1-2：`state.json` 仍有无保护的 snapshot lost update

`clearDeclined()`、`commitConsolidation()`、`writeLastConsolidation()` 和 `writeConsolidationAttempt()` 都是读取整个 state、修改、atomic rename。Atomic rename 只防止截断，不会合并并发更新。不同 Session 同时 Flush/Consolidate 时可能恢复已清除的 declined stem，或覆盖另一个 stem 的状态。若继续 append-only 方向，state 也应改成可合并事件/每 stem 独立记录，或明确只保留可丢失的 advisory 字段。

## P2：追加测试只覆盖很短的单次写入

`appendFile(..., O_APPEND)` 能保证写入位置取文件末尾，但跨平台并不自动证明一个高层 `appendFile` 调用的整个 markdown record 不会被拆成多个底层 write 后交错。当前多进程测试仅写几十字节；Flush 允许约 8K，remember 允许 2K。建议按最大记录大小验证 block 完整性，并明确支持的本地文件系统边界。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、115 个测试通过
build             通过
```

本轮没有重新运行需要付费模型的 `npm run smoke:memory`。另外完成了三项当前 build 定点复现：Memory append 在 hash check 后被覆盖、Session Note append 在 hash check 后被删除、Trust timeout 后无锁写入并删除他人 Lock。

## 第七轮合并结论

新方向比通用互斥锁更合理，可以继续保留；明显问题不在 append 本身，而在系统仍保留一个 destructive compactor 和 whole-set Trust snapshot，却把它们当成 append-only/idempotent。关闭两个 P0 前不建议合并或发布。

# 第八轮复审：`267f27d`

## 已确认关闭

- Trust 改为每项目独立 marker 后，不同项目 grant/revoke 不再共享 snapshot，也没有 timeout 后无锁写入路径；读取不缓存，跨 Runtime 变更可见。
- Consolidation 建议锁使用 `pid:uuid`，同进程调用者不再因相同 PID 必然双赢。
- declined verdict 改为每 Note marker，新的 verdict 不再因不同 stem 的 whole-map snapshot 覆盖而丢失。
- `verify` 已改为 typecheck → build → test；本轮 `npm run verify` 通过，13 个测试文件、121 个测试通过。
- 多进程 append 已补约 8K record 完整性测试。

## P0-1：rename claim 没有冻结被认领文件，也没有保护新 canonical path

涉及 `src/memory/memory-store.ts:252-329`。

`rename(source, staged)` 只改变路径绑定，不会撤销在 rename 前已经打开的 append file descriptor。旧 fd 仍可在 `readFile(staged)` 完成 hash 校验后写入 staged inode，随后 commit 删除 staged，新增内容丢失。

即使 appender 在 claim 后才打开文件，canonical path 会被重新创建，当前代码也只读取一次 raced content：

```text
claim MEMORY.md → read canonical raced content
→ appender 重新创建/追加 canonical MEMORY.md
→ writeFileAtomic rename 覆盖 canonical
```

Session partial remainder 更直接：claim Note 后，正常 `writeSessionNote()` 可重新创建 canonical Note；`writeFileAtomic(remainder)` 随后覆盖它。当前 build 已确定性复现三条路径：

1. 预先打开 Note 的 append fd，claim 后写入 staged inode；commit 返回 committed，追加内容不存在；
2. claim partial Note 后通过正常 `writeSessionNote()` 追加；60MB remainder 延长提交窗口后，commit 返回 committed，追加内容不存在；
3. claim `MEMORY.md` 后通过正常 `appendMemory()` 追加；最终 curated rename 覆盖新 canonical 文件，追加内容不存在。

因此“rename 取走此刻全部内容，所以后续 append 会被携带或并入”不成立。现有测试的 `setImmediate()` 没有观测 claim 边界，通常只覆盖 append 发生在 claim 前并返回 conflict 的情况。

## P0-2：进程在 claim 后崩溃会让 Memory/Notes 永久消失

claim 会把公开文件移动成隐藏的随机 `.claimed` 文件，但启动、读取和 Consolidation gate 都没有恢复 journal 或 orphan scan。当前 build 已用真实子进程复现：

```text
claim Session Note
→ 写 100MB remainder 期间 SIGKILL
→ readSessionNote() 返回 undefined
→ sessions/ 仅剩 .<stem>.<random>.claimed
```

同样地，进程在 `MEMORY.md` claim 后、发布新文档前崩溃，会让 curated memory 从标准路径消失。Atomic rename 保证单次目录操作完整，不保证由多次 rename/write/remove 组成的事务可恢复。

这两个 P0 说明 destructive compaction 仍不能建立在 mutable canonical append file 上。更稳妥的无锁模型是：每次 append 先完整写入唯一 immutable segment，再 atomic publish；Consolidation 只读取一个 immutable segment 集合并发布新的 immutable generation/消费记录，不 rename 或删除正在被 writer 使用的 inode。另一选择是把 claim/commit/recovery 放入已有 SQLite transaction 或 OS crash-release primitive。

## P1-1：旧 declined state 无法被新内容清除

`readDeclined()` 每次都 union legacy `state.json.declinedStems`，但 `clearDeclined()` 只删除新 marker。旧安装中已 declined 的 stem 即使追加新内容，仍会永久出现在 `readDeclined()` 中并被 Consolidation 排除。当前 build 已复现。需要一次性迁移/删除 legacy map，或让 clear 记录可覆盖 legacy verdict 的 per-stem generation。

## P1-2：claim restore 可以覆盖 claim 后创建的 live file

`restore()` 直接 `rename(staged, canonical)`。POSIX 上若 concurrent append 已重新创建 canonical regular file，rename 会替换它而不是失败；multi-note 后续 conflict、Memory hash conflict 等恢复路径可因此删除新 append。修复 P0 数据模型时应一并消除，不能依赖 `.catch()` 判断目标已存在。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、121 个测试通过
build             通过
```

本轮没有重新运行付费 `npm run smoke:memory`。此外使用当前 build 完成了四项定点复现：pre-open fd append 丢失、partial Note canonical append 丢失、Memory canonical append 丢失、SIGKILL 后 `.claimed` orphan。

## 第八轮合并结论

Trust marker 和 per-note declined marker 是正确且可保留的改进；Memory claim-before-consume 则仍把多文件事务、并发 writer 和 crash recovery 建立在路径 rename 的时序假设上。关闭两个数据丢失 P0 前不建议合并或发布。

# 第九轮复审：`cddfd03`

## 已确认关闭

- Session Note 不再 rename、truncate 或 delete；消费进度是独立 marker，SIGKILL 不会让 Note 从标准路径消失。
- 通过已打开 fd 和正常 `writeSessionNote()` 落下的追加都保留在 consumed offset 之后。
- Trust marker、per-note declined marker、holder token 和 verify 顺序继续有效。
- `npm run verify` 通过：13 个测试文件、124 个测试通过。

## P0-1：curated `MEMORY.md` 仍是 check-then-rename，显式 append 会丢失

涉及 `src/memory/memory-store.ts:296-306`。

代码在读取并比较 `expectedHash` 后执行 `writeFileAtomic()`。Atomic rename 只让 reader 看见完整旧版或新版，不会把前置 hash check 变成 CAS。代码注释本身已经承认“concurrent append can still land first and lose the race”，但随后所谓 loser 检测只检查结果是否包含模型输出；模型输出本来就在新文件中，因此无法发现被覆盖的 append。

当前 build 已确定性复现：让 `readMemory()` 返回校验用旧内容后、返回调用者前执行正常 `appendMemory("## Late …")`，commit 仍返回 `committed`，最终 `MEMORY.md` 只剩模型输出，显式 remember 内容消失。

Session Note offset 解决不了 curated document 的双写模型。需要把用户/remember append 与 Consolidation generation 分开存储并在读取时组合，或让 curated memory 本身成为带 framing 的 append event/generation log；继续原地替换 canonical `MEMORY.md` 仍需要真正 CAS/事务。

## P0-2：重复 Consolidation 会把相对 consumed length 累加两次

涉及 `src/memory/memory-store.ts:286-315`。

建议锁明确允许 duplicate run。两个 commit 可以都基于同一个 `consumed=0` 验证同一 prefix；写 marker 时却重新读取当前 offset，再执行 `consumed + length`。若 A 先写入 5，B 随后重读 5，就会写成 10，虽然二者都只处理了前 5 个字符。

本轮通过控制 `readConsumed()` 调度确定性复现：两个 commit 均返回 `committed`，marker 从 0 前进到 10，原 Note `AAAA\nBBBB\nCCCC` 的待处理内容直接变成 `CCCC`，`BBBB` 未进入任何模型输出却被跳过。

消费提交必须携带模型读取时的 absolute base offset 与 absolute target offset。提交时若 current offset 不是 expected base，应 conflict 或把同一 target 作为幂等成功；不能在提交阶段基于新 current offset 再做相对加法。

## P1-1：legacy declined 仍可在新内容追加后复活

`writeSessionNote()` 先调用 `clearDeclined()`，但 legacy map 只在之后第一次 `readDeclined()` 时迁移。旧 state 中被 decline 的 stem 新增内容时没有 marker 可删；下一次读取再把旧 verdict 迁移成 marker，于是新内容仍被排除。当前 build 已复现。应在任何 clear 前完成迁移，或让 clear 同时从 legacy state 删除该 stem/写 tombstone。

## P1-2：已消费 Note 的 partial pass 会因前导 separator 永久 conflict

Note 被完整消费后，后续 `writeSessionNote()` 会追加 `\n\n` separator。`listSessionNotes()` 的 pending content 保留该前导空白，但 partial message 使用 `note.content.trim()` 计算 hash/length；commit 则从原始 pending 起点 slice。对于超长新内容，模型调用成功后 commit 固定 hash mismatch。当前 build 已复现。partial offset/hash 必须基于同一份未经 trim 的原始字符串，或显式把 trim offset 计入 absolute consumed target。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、124 个测试通过
build             通过
```

本轮未重新运行付费 `npm run smoke:memory`。此外完成四项当前 build 定点复现：curated append 被覆盖、duplicate commit offset 从 0 错进到 10、legacy declined 新内容被重新排除、消费后超长 pending partial 固定 conflict。

## 第九轮合并结论

offset 模型是上一轮 rename claim 的实质改进，可以保留；但 offset 必须是绝对且幂等的，curated document 也必须停止同时承担 append target 与 replace target。两个 P0 修复前不建议合并或发布。

# 第十轮复审：`1274baa`

## 已确认关闭

- 用户/remember append 与 Consolidation replacement 已分到 `MEMORY.md`、`CONSOLIDATED.md` 两个文件，普通 append 不再被 curated rename 直接覆盖。
- Session Note consumption 使用 absolute from/to；顺序重复提交同一 target 不再重复前进。
- Legacy declined 在 clear 前迁移，新增内容不再被旧 verdict 复活。
- 已消费 Note 后的 separator 通过移动起始 offset 跳过，partial hash 与 commit slice 对齐。
- `npm run verify` 通过：13 个测试文件、129 个测试通过。

## P0-1：超预算 append tail 未进入模型却被全部标记 consumed

涉及 `src/memory/consolidate.ts:159-206,235-255,329-336` 与 `src/memory/memory-store.ts:344-356`。

`readCurated()` 把 consolidated document 与全部 pending append 组合成一个字符串；`buildConsolidationMessage()` 最多只放入其中前 16K 左右，却没有返回 append log 实际送入模型的 absolute range。调用方仍把模型调用前的 `appendedLength()` 整体作为 `foldedAppendsThrough`，commit 随后把整个 append log 标为 consumed。

当前 build 已确定性复现：写入约 25K explicit append，并在尾部放置 `TAIL-MUST-SURVIVE`。Consolidation 输入不包含该 tail，但返回 completed 后 `__appends__` offset 从 0 直接变为 25031，`readCurated()` 中 tail 永久消失。

Append log 必须像 Session Notes 一样独立建模：传入模型的 exact `appendsFrom/appendsTo/hash` 由 message builder 返回，提交只推进到实际读取的 absolute target。不能用文件 snapshot 总长度代表模型消费范围。

## P0-2：两个 duplicate Consolidation 仍可同时提交不同 generation

`CONSOLIDATED.md` 仍是“读取 hash → atomic rename”，不是 CAS。建议锁明确允许两个 caller 都进入；二者可同时读到相同 old hash、分别写入不同合法模型输出、都返回 committed，并把同一 Notes 标为 consumed。当前 build 连续 5 次均复现双 committed，最终文档在 A/B 之间非确定地 last-writer-wins；未被最终 winner 保留的事实已经没有 pending Note 可重试。

拆分 append/replacement 文件只关闭 append-vs-replace 竞争，没有关闭 replace-vs-replace。需要 immutable generation publish + winner/branch 可恢复规则，或最终 commit 的真正 CAS/事务。若继续允许 duplicate run，提交协议本身必须保留 loser 输出及其输入，不能依赖模型结果“等价”。

## P0-3：`/memory forget workspace` 没有清除 workspace memory，并隐藏后续 append

命令仍调用 `writeMemory("workspace", "")`，只清空 append log：

- `CONSOLIDATED.md` 保留，因此用户执行 forget 后仍能读到旧 curated knowledge；
- Session Notes 与 consumed/declined state 保留，之后可把旧内容再次归并回来；
- `__appends__` consumed offset 不重置。清空 log 后写入较短的新 append，`readCurated()` 从旧 offset slice，新内容不可见。

当前 build 复现结果：forget 后仍显示 `## Folded - old`；随后写入 `## New - new`，offset 为 13、append log 长度 14，new 内容仍不可见。对用户可见的清除/遗忘属于数据治理边界，应由一个专用 `forget(scope)` 操作原子或可恢复地清理 consolidated、append log、相关 offsets，以及明确范围内的 pending Notes/declined state，而不是复用底层 `writeMemory()`。

## P1-1：curated freshness 只读取 append log mtime

`readCuratedDocument()` 仍以 `MEMORY.md` mtime 评分。只有 `CONSOLIDATED.md` 更新时，freshness 可能继续显示旧时间；若 append log 不存在则每次 fallback 到 now，使旧 consolidated memory 永远看起来新鲜。应使用两个组成文件的有效最大 mtime，或 generation 自身时间。

## P1-2：消费 offset 缺少文件世代绑定

Consumed marker 只记录数字。若用户删除/截断 Session Note，或同一 Session ID 重新创建文件，旧 offset 会从新文件中直接 slice，可能隐藏全部新内容。Marker 至少需要绑定 file generation/prefix hash，并在文件长度缩短或 generation 改变时安全重置为 0。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、129 个测试通过
build             通过
```

本轮未重新运行付费 `npm run smoke:memory`。另外完成三项当前 build 定点复现：25K append tail 未送模却被消费、两个不同 Consolidation generation 双 committed、workspace forget 后旧内容仍在且新 append 被 offset 隐藏。

## 第十轮合并结论

两文件拆分和 absolute Note offset 是正确方向，但 append consumption、generation publish 与用户 forget 必须各自拥有明确且可恢复的协议。三个 P0 修复前不建议合并或发布。

# 第十一轮复审：`c91fc98`

## 已确认关闭

- 25K/60K append backlog 只推进实际送入模型的 absolute target，未读取 tail 保持可见。
- 同一 base 的两个正常 duplicate commit 由 generation exclusive create 判定唯一 winner；当前测试 135 项通过。
- 顺序执行 `/memory forget workspace` 会清除 consolidated、append、sessions、consumed、declined、generation 与 state。
- Curated freshness 取 append/consolidated 两文件较新 mtime。
- 新 consumed marker 保存 prefix hash，文件截短或替换后读取会归零。

## P0-1：generation publish 在 crash 后永久封死当前 base

涉及 `src/memory/memory-store.ts:417-435`。

当前直接用 `open(successor, "wx")` 创建 `<expectedHash>.md`，再写内容、fsync，最后才替换 canonical `CONSOLIDATED.md`。如果进程在 exclusive create 之后、canonical replacement 之前退出，successor 可能为空、partial 或完整，但 canonical 仍停在 old base。之后所有基于该 canonical hash 的 commit 都因 successor 已存在而返回 conflict，没有恢复路径，也不会清除 claim。

当前 build 有两种确定性复现：

1. 为 empty base 预建对应的空 generation 文件，连续两次合法 commit 均返回 `conflict`，`readConsolidated()` 永远为空；
2. 正常发布 A 后，再归并一次但模型仍输出完全相同的 A（合法 self-generation），第二次返回 committed，但由于 canonical hash 未变，之后基于 A 发布 B 永远 conflict。该路径无需 crash。

Generation key 不能只使用 predecessor content hash；同一内容状态可能有多个按时间顺序发生的 consumption commit。Generation 必须先写 unique temp 并 fsync，再以不会暴露 partial 文件的原子操作发布；更重要的是 published generation 必须持久化恢复 commit 所需的完整元数据和单调 revision，启动/重试能够完成 canonical/offset publish。只有 markdown 输出而没有 consumed ranges 不能恢复 interrupted multi-file commit。另一选择是把 head 与 consumption 放入同一事务。

## P0-2：append range 未绑定模型实际读取的内容

Builder 只返回 `appendsTo`；commit 没有 `appendsFrom` 或 expected range/prefix hash，直接对提交时的当前 append file 调用 `markConsumed(target)`。如果用户在模型调用期间删除、截断或整篇编辑 `MEMORY.md`，commit 会把 offset 绑定到新文件的 prefix，隐藏模型从未读取的新内容。

当前 build 定点复现：模型读取旧 append 的前 500 字符后，将 `MEMORY.md` 替换为更长的 `## New manual edit`；commit 返回 `committed`、offset 变成 500，而新标题从 `readCurated()` 消失。

Commit 必须携带 exact `appendsFrom/appendsTo/hash` 并校验；marker 应绑定模型观察到的 expected prefix，而不是在 mark 时从可能已变化的文件重新计算。这样正常 `O_APPEND` 的稳定 prefix 可提交，replacement race 则 conflict 或令 marker 自动失效。

## P0-3：并发 Consolidation 可在 forget 返回后复活旧内容

`forget()` 逐项 `rm`，但没有 epoch/tombstone，也不取消或 fence 已在运行的 Flush/Consolidation。旧 commit 可以在删除完成后重新创建 `CONSOLIDATED.md`、consumed 和 state。

当前 build 定点复现：启动一个 30M generation commit，在 generation 创建后执行 `forget("workspace")`；forget 返回后旧 commit 仍返回 `committed`，workspace 再次出现 30,000,010 字符的旧 curated content。

Forget 是用户可见的数据治理边界，必须和后台 Memory lifecycle 建立线性化顺序：取消并 drain 本 Runtime 的任务，同时用持久 epoch/tombstone 拒绝其他进程在旧 epoch 上 publish。Flush/session append 也必须遵守同一 fence，否则旧会话可在 forget 后重新写回。

## P1-1：generation 记录与文档声明不符

Loser 在 `open(..., "wx")` 失败时没有写入任何文件，因此“落败者输出保留在磁盘”并不成立。当前 generation 只保存 winner markdown，也未被 read/recovery 使用，本质是永久 claim 文件而非可恢复 generation。ADR 首段仍称 duplicate 模型输出等价，与后文和实现目标自相矛盾。

## P1-2：旧 numeric consumed marker 仍无法识别文件世代

兼容路径允许没有 `prefix` 的旧 marker；只要重建文件长度不短于旧 offset，就继续信任数字并隐藏新 prefix。迁移时应为现有 marker 补录可验证 identity，无法验证时安全归零，而不是无限期保留无绑定 offset。

## P1-3：SIGKILL 子进程测试仍调用已删除的 `consumedLengths`

`test/memory-multiprocess.test.ts` 的 mid-commit child script 传入 `consumedLengths`，但当前 `ConsolidationCommit` 只识别 `consumedFrom/consumedTo`。脚本字符串不参与 TypeScript 类型检查，运行时该字段被静默忽略；断言 Note 仍 pending 因此天然成立，未验证 crash 发生在消费协议的有效路径。应改用当前 contract，并增加 generation publish 各 crash point 的恢复测试。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、135 个测试通过
build             通过
```

本轮未重新运行付费 `npm run smoke:memory`。另完成三个当前 build 定点复现：orphan generation 永久 conflict、append replacement 被错误消费、forget 与在途 commit 竞争后旧内容复活。

## 第十一轮合并结论

第十轮五项顺序路径修复有效，但 generation crash recovery、append range identity 与 forget lifecycle fence 都属于持久性/数据治理协议，而不是补一条 happy-path test 即可关闭。三个 P0 修复前不建议合并或发布。

# 第十二轮复审：`26911cd`

## 已确认关闭

- Generation 不再按 predecessor content hash 占用唯一后继名，identical-output self-loop 不再直接封死 base。
- Consolidation message 已返回 append absolute from/to/hash。
- 主 Consolidation 调用携带开始时 epoch；SIGKILL child fixture 已改用 `consumedFrom/consumedTo`。
- 当前 `npm run verify` 通过：13 个测试文件、141 个测试通过。

## P0-1：单调 revision 仍未提供唯一 generation winner

涉及 `src/memory/memory-store.ts:496-529`。

`latestRevision()+1` 后的 `open(..., "wx")` 只竞争同一个 revision 号。若 A 已创建 revision 1、尚未替换 canonical，B 会看到 1 并成功创建 revision 2。二者随后都可读取同一个 old canonical、都通过 hash check，再分别 atomic rename，仍然双 committed / last-writer-wins。

当前 build 已用 barrier 确定性复现：A 在创建 revision 1 后停于 `readConsolidated()`，B 创建 revision 2 后也停在同一处，再同时释放；结果为 `["committed", "committed"]`，canonical 非确定地为 A 或 B。

当前回归测试没有验证该不变量：只断言 committed 数量 `>= 1`，且检查最终单篇 replacement 是否同时包含 A/B（该条件无论是否双提交都为 false）。必须断言 exactly one committed，并用确定调度覆盖“第二个 caller 看见第一个 revision 后选择下一号”的路径。

Revision number 解决命名 self-loop，不解决 head CAS。需要一个唯一 current-head transition 原语，或把 revision allocation、head publish 和 consumption 放在同一事务中；不能让每个竞争者通过选择不同 revision 绕开 exclusive create。

## P0-2：epoch check 仍是 check-then-publish，forget 也没有覆盖 Flush

Commit 在写 canonical 前读取 epoch，随后才调用 `writeFileAtomic()`；forget 可恰好发生在该读取返回之后、rename 之前。当前 build 通过在第二次 `readEpoch()` 返回旧值前执行 forget 确定性复现：commit 仍返回 `committed`，`readCurated()` 再次出现 `## Old - resurrected`，epoch 已为 1。

另外：

- `#bumpEpoch()` 是无 CAS 的 read-modify-write；两个进程可把 0 都写成 1，使其中一次 forget 对 epoch1 work 不形成新 fence；
- `writeSessionNote()`/Flush 与 `appendMemory()` 不读取 epoch，旧 Flush 仍可在 forget 返回后创建新的 Session Note；
- `GenerationRecord` 不保存 epoch，`recoverGenerations()` 也不校验 epoch，和 forget 并发时可恢复旧 generation。

Forget 的线性化点必须与所有 publish/append 共享不可绕过的 epoch/head 协议。仅在 rename 前多读一次 marker 不能封闭 marker-read → rename 的窗口。

## P0-3：range 校验与 `markConsumed()` 之间仍可替换文件

Append commit 先校验 `contentHash(raw.slice(from,to))`，随后 `markConsumed()` **重新读取当前文件**并按它计算 prefix identity。用户若在这两步之间替换 `MEMORY.md`，marker 会认证新文件的 prefix，并永久隐藏模型未读的新内容。

当前 build 通过在 `markConsumed("__appends__")` 入口替换文件确定性复现：commit 返回 `committed`、offset 为 500，`## New manual edit` 不再可见。Session Note 的“先校验 range、后重新计算 marker prefix”具有相同窗口；`recoverGenerations()` 更是只保存 `consumedTo/appendsTo`，完全没有 expected range identities，恢复时可直接消费已替换文件。

`markConsumed` 必须接收并持久化模型观察到的 expected prefix/file identity，而不是从提交时文件派生；读取发现 identity 不符时归零。若要求 replacement 与 consumption 线性化，则仍需事务或 immutable file generation。

## P1-1：Generation recovery 不是完整可恢复发布

Generation 通过 `open("wx")` 后直接写 JSON；路径在内容完整前已可见，SIGKILL 可留下 invalid JSON。`recoverGenerations()` 只检查 latest、没有自动接入启动/归并路径；SIGKILL 测试把 recovery 结果存进 `afterRecovery` 后 `void` 掉，未断言恢复确实发生。当前行为通常可由下一 revision 重试而不封死，但不能声称 interrupted commit 已被恢复。

若保留恢复语义，record 应先写 unique temp + fsync，再原子发布完整 record，并测试 canonical publish 前后各 crash point 的 document、offset、epoch 恢复结果。

## P1-2：Legacy numeric marker 在最危险的迁移顺序下仍隐藏新文件

无 prefix 的旧 marker 首次读取时被“adopt”到当前文件。若文件已在升级前被替换且长度不短于旧 offset，系统无法知道 identity，却会立刻为新文件补写 prefix 并信任旧数字。现有测试先读取旧文件完成 adoption、再替换文件，只覆盖容易路径。无法验证的 legacy offset 应安全归零，而不是认证当前未知文件。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、141 个测试通过
build             通过
```

本轮未重新运行付费 `npm run smoke:memory`。另完成三个当前 build 定点复现：不同 revision 的 duplicate 双 committed、final epoch check 后 forget 仍被复活、range hash check 后 replacement 仍被 marker 认证并隐藏。

## 第十二轮合并结论

本轮修复补上了必要元数据，但仍把跨文件状态改变实现为多段 check-then-act。Revision、epoch 和 hash 只有在 publish/marker 与其共享不可分割的线性化协议时才能关闭竞态。三个 P0 修复前不建议合并或发布。

# 第十三轮实施结论：当前工作区

## 协议变更

### 唯一 current-head transition

每个 workspace 新增 `coordination.sqlite`，只保存 `revision` 与 forget `epoch` 两个单调整数，不保存知识正文。Commit、workspace append、Session Note append 和 forget 都在 SQLite `BEGIN IMMEDIATE` 的短事务内执行；跨进程只能有一个 writer，进程死亡由 SQLite 自动释放。一个同进程 promise queue 防止同步 SQLite waiter 阻塞持有事务的异步 continuation。

Consolidation 从一个 coordinated snapshot 同时取得 canonical content/hash、revision 和 epoch。模型结果必须提交相同的 `expectedRevision/expectedHash/epoch`；第一个 winner 推进 revision，其他 caller 即使输出相同或选择其他 generation 名也只能 conflict。真实四进程回归结果为 1 committed / 3 conflict。

### 完整且可恢复的 generation journal

Generation record 包含 version、revision、parent revision、epoch、document、Note/appends targets、expected prefix identities、declined state 与 timestamp。Record 先写 unique temp、fsync，再通过 hard link 原子独占发布；canonical markdown、consumed markers 与 state 是该 journal 的 recoverable projections。

任何 curated read、snapshot 或后续 workspace write 都会先恢复连续的完整 journal。Crash 后 canonical 处于 base 或 target 均可幂等完成；若用户在 journal publish 后手工修改 canonical，则保留手工修改、让输入 ranges 保持 pending、推进过该 aborted journal，避免覆盖或永久 wedge。旧版本留下的空/partial claim 被隔离后复用 revision。

### Consumption identity

Message builder 为 append 与每个 Note 计算 exact from/to、range hash，以及模型 snapshot 中 through-target 的完整 prefix hash。Commit 校验 range 后将 **expected prefix hash** 直接写入 marker；绝不在 marker write 时重新读取文件并认证新内容。因此 replacement 即使恰好落在校验和 marker rename 之间，marker 也会对新文件失效并令 offset 安全归零。Recovery journal 携带相同 identity。

没有 prefix 的 legacy numeric marker 无法证明其文件世代，首次读取直接返回 0，不再 adoption 当前文件。

### Forget boundary 与 Flush

Forget 与所有受治理 workspace writer 使用同一 transaction：在事务中推进 epoch、重置 revision并删除 append、consolidated、generation、sessions、consumed、declined 和 state。非 ENOENT 删除错误不再被吞掉，因此命令不会在内容仍可读时宣称成功。

Flush 在模型调用前捕获 epoch，并把它传给 Session Note append。跨越 forget 的旧输出会 conflict；Flush 同时清除旧 previous-note cache 并丢弃该次认领的消息 prefix，避免后台重试再次写回已清除内容。

## 新增或加强的回归

- 同进程 duplicate 必须 exactly one committed，而不是 `>= 1`；
- 四个真实 OS 进程基于同一 snapshot 提交，结果必须 1 committed / 3 conflict；
- identical-output generation 后仍可继续发布；
- complete journal crash recovery同时恢复 document 与 consumed prefix；
- journal publish 后的 manual canonical edit 被保留且不 wedge 下一代；
- append replacement 在 range validation 前或后落下都不会被消费；
- stale Session Note/真实 Flush 跨越 forget 后均被拒绝且不重试；
- SIGKILL、并发 append、同 Session append 与约 8K record 完整性继续通过。

## 验证

```text
git diff --check  通过
npm run verify    通过
13 个测试文件、146 个测试通过
build             通过
```

本轮未运行付费 `npm run smoke:memory`。

## 第十三轮合并结论

此前反复失败的根因是试图用多个 filesystem check-then-act 序列模拟事务。本轮不再增加最终检查，而是把唯一 head、forget epoch 和受治理 writer 放进具备 crash-release 的同一个跨进程事务，并让完整 journal承担跨文件恢复。第十二轮三个 P0 及两个 P1 已关闭；当前实现已合并到 `main`。项目仍处开发阶段且旧数据明确无需保留，因此 destructive 旧 SQLite table DROP 不再构成迁移或发布 blocker。

# 第三轮最终结论（历史）

本轮修改显著改善了 Memory 系统：Consolidation 与 `remember` 已有凭据边界，超长 Note 尾部得到保留，Flush 请求开始排队，usage 可归属，Trust 动态生效，不确定性说明进入 Context Packet，并增加了真实 Product Runtime recall 测试。

拒绝恢复 project source fingerprint/stale 仍是合理且明确的架构决定。本轮发现的问题属于存储一致性、输入预算和 shutdown 生命周期，不改变该决定。

但当前实现仍可能：

- 删除 Consolidation 模型调用期间刚追加到 Session Note 的新内容；
- 从仍存活的 owner 手中夺走 Memory Lock，使两个 writer 同时进入临界区。

在这两个 P0 修复并通过对应并发测试之前，不建议将当前分支合并到 `main` 或作为新版本发布。
