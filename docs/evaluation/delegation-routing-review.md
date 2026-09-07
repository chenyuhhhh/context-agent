# 多 Agent 交接与任务分配审查

> 下文保留首轮审查记录。其“每个 agent turn renew”“ownership 已强制执行”及 completion gate 接线结论存在缺口；后续实现与验证以 [调度闭环修复](delegation-routing-follow-up.md) 为准。

审查对象：`main` @ `5e231a5` 的 Orchestrator / Research / Execution / Shadow 协同路径。方法为静态阅读加针对性验证，未运行付费模型；结论中凡涉及运行时行为的部分均以既有 `benchmark-results/` 数据或临时测试佐证。

## 结论

交接的**机制层**是可靠的：越权被确定性拒绝，而不是被劝阻。真正的问题在**语义层与状态层** —— 决定"哪个任务交给哪个子代理"的唯一依据是提示词措辞，而支撑该决策的 Task Plan 从未在产品中存在过。

## 一、交接控制：强

隔离写在代码里，不在提示里：

- [`contracts.ts`](../../src/agent-runtime/contracts.ts) 冻结角色契约，Research/Shadow 的 `toolNames` 不含 `bash`/`edit`/`write`；
- [`guarded-tools.ts`](../../src/tool-policy/guarded-tools.ts) 的 `ROLE_TOOLS` 二次校验，提示注入拿不到工具；
- [`pi-session-factory.ts`](../../src/agent-runtime/pi-session-factory.ts) 用 `noTools: "builtin"` 与空 `roleResourceLoader` 组装子会话，子代理**拿不到 `delegate_*` 工具** —— 递归委派在结构上不可能，而非依赖 "Do not create other agents" 这句话；
- [`run-manager.ts`](../../src/agent-runtime/run-manager.ts) 按 toolCallId 校验证据，`validationStatus` 在观测到工具报错时把自称 `passed` 强制降级为 `new_failure`，子代理谎报通过拦得住。

并发与互斥也正确。用真实 scheduler 构造"execution 屏障下 research 重入"场景，事件序列为 `r1 → ex → r2`，无饥饿无死锁；[`delegation-scheduler.ts`](../../src/orchestration/delegation-scheduler.ts) 的 recheck-after-queue 逻辑成立。该验证为一次性临时测试，未保留。

## 二、任务分配：四个确认问题

### 1. Task Plan 从未接入，step ownership 校验一次都没执行过

`DelegationScheduler.#validatePlan` 写了完整校验，其中包含唯一能把路由变成不变量的规则 —— 只有 `owner: "execution"` 的步骤才能交给 Execution。但 `delegation-tools.ts` 调 `schedule()` 时从不传 `plan`，该函数首行 `if (!request.plan) return;` 即返回。**对每一次真实委派都是空转。**

连带失效：`uiState.plan` 全仓库无赋值，`/plan` 恒返回 "No active structured Task Plan."；`evaluateCompletion` 只在 `index.ts` 导出和 `stage7.test.ts` 中被调用，产品运行路径从不执行。

这类缺陷比普通 bug 更难发现：未接线部分的单元测试全部通过。

### 2. `activeTaskId` 每会话只生成一次

[`runtime.ts`](../../src/app-shell/runtime.ts) 中 `if (event.type === "agent_start" && !activeTaskId)` 的 `!activeTaskId` 条件意味着整个会话只创建一个 task id。而 `DirectOperationBudget` 按 taskId 记账"一次原子单文件修改"，因此**一个会话内 Orchestrator 总共只能直接改一个文件**，此后所有直接编辑永久被拒。这会把本该自己做的小改动推向委派。

### 3. 路由已塌缩为单角色 Execution

| 数据来源 | Research | Execution |
|---|---:|---:|
| `benchmark-results/2026-08-22T09-12-39.232Z/`（四任务） | 0 | 16 |
| `build-cython-ext` 路由修复后 | 0（修复前 9） | 2 |

`four-task-coordination.md` 明确记录 "No Research run was requested in these four tasks"。成因是工具描述的不对称：Research 由**一串禁令**定义（no shell/Python/git/package/network/build/test/import/runtime），Execution 由**能力**定义；叠加 Research 契约要求混合任务"立即 blocked 且不得部分执行"，委派 Research 的期望收益被压到最低。结果是 `maxResearch: 2` 的并行能力与免锁优势闲置，只读调查按 Execution 的价格支付。`build-cython-ext` 修复后成本由 $1.97 升至 $4.22 亦与此一致。

### 4. 正则式只读拦截会误杀已验证正确的路径

`EXPLICIT_READ_ONLY_EXECUTION` 按**措辞**而非**能力**判断并直接抛错。用它匹配那次 4/4 全部成功的四任务 pilot 的真实委派文本，命中 2 条：`"final read-only runtime verification"`、`"final read-only/runtime verification"` —— 正是 `four-task-coordination.md` 记录为正确行为的两次（qemu-alpine-ssh 的最终验证，以及 sqlite-with-gcov 中响应 Shadow 证据缺口、随后通过外部 verifier 的那次严格只读验证）。

该规则惩罚把意图说清楚的委派，放过措辞含糊的；且 Orchestrator 自身 bash 受预算限制，在容器隔离下未必能触及 Execution 可达的运行环境，硬拒后可能无退路。

## 三、修复

按依赖顺序实施，详见 [ADR-0033](../adr/0033-enforce-delegation-routing-through-the-task-plan.md) 与 PROGRESS.md 阶段 25。

| # | 问题 | 修复 |
|---|---|---|
| 1 | Task Plan 未接线 | 新增 `PlanRegistry` 与 `record_task_plan` / `update_task_step`；委派携带 plan，`#validatePlan` 的 ownership 校验真正生效 |
| 2 | task id 只生成一次 | 每个 agent turn renew；`agent_end` 且 `willRetry` 为假时清除（重试仍属同一用户任务） |
| 3 | 路由塌缩 | 两个工具描述改为能力导向；Research 交付混合任务的静态部分并标注其余为越界，仅在无静态部分时 blocked |
| 4 | 只读硬拒 | 改为附在结果上的 advisory，不再拒绝 |
| 5 | 完成门未执行 | 在 completion 扩展中运行 `evaluateCompletion`，未结步骤作为 advisory 随 Shadow 报告一并送达 |

第 5 项保持 advisory 而非硬阻断，遵循 ADR-0028：只有 Orchestrator 判断任务状态。

## 四、验证

```text
npm run typecheck  通过
npm test           13 个测试文件、149 个测试通过（修复前 144）
npm run build      通过
npm run verify     通过
```

新增测试覆盖：plan 送达 scheduler、research-owned 步骤委派给 Execution 被拒、plan 随任务切换丢弃、direct budget 逐任务续期、以及 `record_task_plan` / `update_task_step` / `delegate_*` 出现在真实装配的产品会话中（与"记忆静默禁用"同型的回归）。

任务 id 续期本身引入一个需要确认的次生问题：清除时机若早于仍要读取该 id 的观察者，审计会丢失归属。实测事件顺序为 `agent_start → message_end → agent_end → agent_settled`，因此写在 `message_end` 的 orchestrator 审计条目仍持有 id；而 `agent_settled` 上的 completion Shadow 读的是 `uiState.taskId`（由 context 扩展维护），与 `activeTaskId` 无关。

> 该结论在第二轮被推翻的部分：按 `agent_start` 续期本身就是错的 —— 它把重试、压缩续跑与扩展 follow-up 都当作新用户任务。第二轮改由 `task-lifecycle-extension.ts` 只在新的空闲用户输入时开启任务，两条 id 也随之统一。详见[调度闭环修复](delegation-routing-follow-up.md)。

`stage9.test.ts` 中一条断言旧措辞的用例改为断言新行为，其中只读委派由 `rejects.toThrow` 改为断言 advisory 且请求照常下发。

## 五、未做与限制

- **未做真实模型 trial。** 以上为静态与确定性验证。路由塌缩是模型行为问题，工具描述改写是否真能把 Research 调度率拉回，必须由付费 pilot 判定；本次不运行。
- 完成门只使用了 `unsettled_step` 一类阻断。逐验收标准的证据与校验目前不在委派运行之外跟踪，`acceptanceEvidence` / `validation` 以已记录值传入，其余 blocker 尚不可判定。
- 计划为内存态、按任务丢弃，不跨会话持久化。
