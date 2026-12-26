# 调度闭环修复

针对 `d6ad49f` 首轮接线的后续修复；不把单元测试通过等同于模型路由效果已改善。

## 实现边界

- **任务不等于 agent run**：新增 `task-lifecycle-extension.ts`，只在新的空闲用户输入时创建 taskId、计划范围和直接修改预算。重试、压缩续跑、扩展 follow-up 保留原任务；执行期间的 steer/followUp 用户输入按当前任务的补充要求处理。任务在 settled 后仍可被 advisory 重新打开。Context、委派、Main 日志与 Shadow 共用该 id，异步委派日志使用派发时捕获的 id。
- **派发不再可选校验**：Research / Execution 均要求有效 plan、stepId、匹配 owner、running 状态及全部 completed 的依赖。Shadow 作为观察者不受步骤执行条件约束。同一步骤不允许并发重复派发；排队取消不会继续占用容量或留下 Execution 屏障。
- **并行入口真正接通**：Research 工具使用 parallel；计划变更、Execution 和 Main 的 edit/write/bash 使用 sequential，避免同批 Research 与直接修改/构建重叠。Execution 的项目租约与 Research 屏障继续保留。
- **记录、授权、验收分开**：`record_task_plan` 仅创建 proposed；`approve_task_plan` 调用现有审批策略，风险/跨文件计划在 UI 中确认，非交互执行需主机显式 `--auto-approve` 或 SDK `autoApprove: true`。模型不能通过工具参数自行开启自动批准。审批等待期间计划 id/revision 改变时拒绝旧批准。评测适配器显式传入授权，不根据评测模式暗中豁免。
- **收尾有明确入口**：`update_task_status` 支持 completed/blocked/failed/cancelled/running；completed 要求步骤全部 completed/skipped，并逐条说明验收判断。步骤更新需任务为 running。失败的多步转换原子回滚；重新记录计划单调增加 revision、撤销旧批准，且须先收尾运行中的步骤。
- **结构检查不是证据验收**：`plan-settlement-extension.ts` 独立于 Shadow 执行，不再用空 evidence 和伪造的 recorded 标志调用完整 completion gate。日志使用 `plan_settlement` 与 `scope: plan_structure_only`。未收尾任务至多自动提醒一次，blocked/failed/cancelled 被视为明确停止而非无限要求继续。
- **过期审查不串任务**：Completion Shadow 在派发时捕获目标文本、任务 id、计划 id/revision；过期返回保留原任务的用量审计并标记 stale，但不投递给新任务，也不读取新计划作旧任务验收。
- **策略拒绝必须是错误**：Guarded 工具改为抛出错误；SDK 不会把工具返回对象中的 `isError: true` 当作失败，旧写法会把被拒绝的修改记录为成功。

## 验证

新增三个回归测试文件：

- `plan-policy.test.ts`：缺少 plan/stepId、角色错配、状态/依赖未满足、重复执行、排队取消、审批拒绝/过期、事务回滚、显式验收与停止/重开。
- `completion-lifecycle.test.ts`：用户任务边界、压缩/重试/补充输入的状态连续性、独立结构检查、提醒去重、异步旧任务/旧 revision/关闭时的审查归属。
- `delegation-integration.test.ts`：真实产品会话中的自动重试、advisory follow-up 与下一用户任务；验证实际文件修改预算、plan 更新和 Context/Main 日志 id 一致。真实 SDK 工具调用链验证双 Research 并行，以及结构提醒自动续跑并收尾同一计划。

运行 `npm run verify` 执行类型检查、构建和完整测试。所有测试使用脚本化 provider，不涉及付费模型或网络 trial。

## 尚未证明的部分

验收 explanation 是 Orchestrator 的判断，不是经工具证据交叉验证的事实；完整逐标准证据归集仍未实现。计划仍为内存态，不支持跨进程恢复。真实模型的成功率、耗时、成本、重复调查与无效委派变化，仍需要后续 A/B trial；Research 调用次数本身不是成功指标。
