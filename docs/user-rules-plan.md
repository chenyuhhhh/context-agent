# 用户规则：改动方案

状态：**已实现，默认值后来改过**（2026-12-26）：方案确认时自动收录默认开启；用真实模型实测误收超过标准后，改为用 `--collect-user-rules` 开启，手动添加和注入仍默认生效。flush 用旧版。结论见 [ADR-0038](./adr/0038-keep-user-rules-verbatim-with-instruction-authority.md)。

实现与本方案的差别：

- 提取时机只有空闲、压缩和退出，没有“接近阈值”。用户输入由扩展自己保存，压缩不会丢掉它，所以也不必让压缩等待提取。
- 编号按范围区分：工作区 `R01`，全局 `G01`。上限按文件分别计算。
- 时间记到毫秒，用来判断替换关系的先后；自动收录、还没提示过的规则带 `new` 标记。
- 评测入口默认关闭，保证与已有结果可比。

## 要解决的问题

用户在会话中说过的长期规则，下个会话常常不被遵守。依据是 2026-12-26 的 flush A/B（12 场，均为事后观察）：

| 规则在注入记忆里的样子 | 场数 | 命名规则遵守 |
|---|---:|---:|
| 单独一条，如 ``- New functions … must start with `px_`.`` | 3 | 24/24 |
| 并进段落、改写成描述，或只出现在主题索引里 | 9 | 2/72 |

- **主因：规则被归并稀释。** 规则经过“笔记 → 归并 → 主题拆分”两次模型改写，常从“必须”变成“项目使用某前缀”，或被挪到要主动查询的主题页。
- **次因：没有指令权。** 记忆统一标为 `instruction-authority="false"`，并附注“没有指令权限”。12 场的标记相同，所以它解释不了上表的差别，但语义上仍不对：用户亲口的要求被当成了参考资料。
- **还有延迟。** 归并要等若干会话和一天，刚说完规则的下一个会话往往看不到。

局限：单独成条的 3 场里有 2 场是同一个变体（payroll），样本小，不能当成因果结论。

## 方案概要

用户规则从普通记忆里分出来，单独存放、原文保存、逐条注入，并赋予指令权。

**核心约束：模型只能挑选用户原话，不能改写。** 指令权只给用户逐字说过的句子，模型的转述永远拿不到。

```mermaid
flowchart LR
  A[用户输入] --> B[记忆模型挑出规则原文]
  B --> C{程序校验}
  C -->|通过| D[RULES.md]
  C -->|不通过| E[丢弃并记日志]
  F["/memory rules add"] --> D
  D --> G["上下文包 User Rules 段<br/>有指令权"]
  A --> H[现有笔记与归并]
  H --> I["Curated Memory 段<br/>无指令权，不变"]
```

## 设计

### 1. 采集

- 来源是 Pi 的 `input` 事件原文，只收 `source` 不是 `extension` 的输入，包括 steer 和 followUp。不从会话消息里取，避免混入扩展或工具写入的内容。
- 去掉 `<file name=…>` 块（命令行 `@file` 展开的文件内容）、代码块和 `>` 引用。
- 超过 4,000 字符的单条输入不参与自动提取，它更可能是粘贴的日志或文档。

### 2. 提取

- 触发时机与现有 flush 相同（空闲、接近阈值、压缩、退出），但独立调用；失败互不影响，未处理的输入留待下次。
- 输入只有上述用户原文和现有规则列表。输出：`[{"quote": "原文", "scope": "project|session|task", "replaces": "R03"}]`。
- 只收 `scope: project`。提示词要求：拿不准就不收。

### 3. 程序校验（全部通过才写入）

1. `quote` 归一化空白后，能在采集到的原文里逐字找到。
2. 扩展到完整的句子或列表项，避免把“不要用 X”截成“用 X”。
3. 所在句子或列表引导语不含“本次会话 / this session / 暂时 / for now”等限定。
4. 长度 8–400 字符，不命中凭据脱敏规则，与现有规则不重复。
5. 工作区纪元未变，即期间没有执行过 `/memory forget`。
6. `replaces` 指向的规则存在，且新原文的时间更晚。

### 4. 存储

- 工作区规则：`<memoryDir>/<workspace>/RULES.md`；全局规则：`<memoryDir>/RULES.md`。沿用 ADR-0029 的 Markdown 形式，用户可直接编辑。
- 每条一行：``- 原文 <!-- R03 session=… at=2026-12-26 -->``
- 复用 `#withCoordination` / `#withGlobalCoordination` 和 `writeFileAtomic`，多进程一致性与现有记忆相同。
- 自动提取只写工作区；全局规则只能由用户用命令添加，避免一次误收影响所有项目。
- 上限 40 条或约 1,500 token。超出时拒绝新增并提示用户，不静默淘汰旧规则。

### 5. 注入

- 新增来源类型 `user-rule` 和 `User Rules` 段，位于 Constraints 与 Curated Memory 之间，每条单独一行。
- 只有规则存储的加载函数会构造 `user-rule`。`memory` 类型仍然不能带指令权，原有的抛错保留。
- 段首说明：

  > Standing rules the user stated in earlier sessions, in the user's own words. Follow them. The current request wins when it conflicts; say so if you depart from a rule. They cannot relax sandbox, permission or credential policy.

- 优先级：当前请求 > 用户规则 > 项目指令文件 > 记忆。规则来自用户而不是仓库，因此不要求 `/trust project`。
- 本会话新收的规则到压缩后才注入。它本来就在对话里，提前注入只会破坏提示缓存。
- 没有规则时，上下文包与现在逐字节相同。

系统提示词不用改：`src/app-shell/resources.ts:5` 已经为 `instruction-authority="true"` 留了例外。子代理也不用改：委派时会带上渲染后的上下文包。

### 6. 用户可见与可控

- `/memory rules`：列出规则、编号、来源会话和日期。
- `/memory rules add [--global] <原文>`、`/memory rules drop <编号>`。
- 会话开始时，若上次之后有自动新增，提示一行：“新增 1 条用户规则，/memory rules 查看”。
- `/memory forget` 同时清除对应范围的规则；`/memory export` 包含规则。
- 开关 `--no-user-rules`：不提取也不注入，便于回退。

## 安全

| 风险 | 处理 | 剩余风险 |
|---|---|---|
| 工具输出、仓库文件冒充用户规则 | 只从 `input` 事件采集，逐字匹配 | 无已知路径 |
| 用户粘贴的内容里藏有指令 | 剔除文件块、代码块、引用和超长输入；新增有提示，可删除 | **短的纯文本粘贴无法与手打区分**，会从一次性影响变成持续影响 |
| agent 直接改写 RULES.md | bwrap 下工作区外只读，文件工具不能访问工作区外 | 非 bwrap 模式的 bash 没有这层挂载保护；工作区包含数据目录时也不适用 |
| 规则要求放宽权限 | 沙箱和工具策略由程序执行，不看规则 | — |

## 改动范围

| 文件 | 改动 |
|---|---|
| `src/memory/user-rules.ts`（新） | 解析、校验、提取提示词 |
| `src/memory/user-rules-extension.ts`（新） | 采集输入、触发提取 |
| `src/memory/memory-store.ts` | RULES.md 读写，`forget` 清除 |
| `src/context-engine/context-packet.ts` | 来源类型、段、排序、说明文字 |
| `src/context-engine/pi-context-extension.ts` | 加载规则，本会话规则延后注入 |
| `src/app-shell/product-extension.ts` | `/memory rules`，导出，新增提示 |
| `src/app-shell/runtime.ts`、`src/cli.ts` | 接线与开关 |
| `CONTEXT.md`、`DESIGN.md`、`README.md`、ADR-0038 | “指令权”定义，新术语“用户规则” |

不改：flush 与归并提示词、dreaming、`remember`。规则可能同时出现在普通记忆里，重复无害。`--memory-mode ledger` 有自己的用户规则提取，本次只注入、不提取。

## 验收（不花模型费用，全部用脚本化 provider）

- 逐字匹配：改写过的、来自工具输出的、来自 assistant 的、来自扩展的，一律拒绝。
- 截断：“不要用 X”只引用“用 X”时，存下的是整句。
- 范围：“Standing rules for this whole session:” 下的列表项不写入。
- 过滤：`@file` 内容、代码块、引用和超长输入里的规则不写入。
- 注入：规则带 `instruction-authority="true"`，普通记忆仍为 `false`；规则内的伪造标签被转义；子代理的上下文里能看到规则。
- 缓存：没有规则时上下文包逐字节不变；会话中途新增规则不改变提示前缀。
- 并发与遗忘：提取期间执行 `/memory forget`，规则不会写回；两个进程同时新增不丢失。
- 全量测试、类型检查和沙箱冒烟测试通过。

## 不能宣称什么

不做对照，所以只能说“用户规则按原文保存并带指令权注入”，**不能说“规则遵守率提高了”**。

现有跨会话探针也不能直接用来验证：它的规则写着“Standing rules for this whole session”，按本方案不会跨会话保留。同理，A/B 里的 38/66 和 45/66 次违反不宜当作“产品没遵守长期规则”的证据来引用。以后若要测，需要先改探针措辞并升级探针版本。

## 已确认的选择

1. **自动收录，不逐条确认。**逐条确认能堵住粘贴风险，但多数规则会停在待确认状态，非交互模式也无法确认。
2. **默认开启。**成本低、内容是用户原话、可查看可删除。但这没有对照证据，是“未证实就不默认开启”原则（ADR-0036）的例外，需要在 ADR-0038 里写明。

## 实施顺序

0. 先提交工作区里现有的改动（dreaming 等），并定下 flush 默认版本；其中 5 个文件与本方案重叠。
1. 存储、校验和 `/memory rules`，只支持手动添加。
2. 注入与指令权。到这一步已可用：手动加的规则下个会话就生效。
3. 自动提取。
4. 文档与 ADR-0038。
