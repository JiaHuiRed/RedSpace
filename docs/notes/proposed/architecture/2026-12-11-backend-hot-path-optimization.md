# 后端热链路优化：先减少每步重复读取，再治理高频写放大

状态: proposed

## 问题

2026-12-11 对 `packages/redspace` 的后端热链路做了一轮只读复审，重点是长会话 Prompt 装配、摘要计算、会话列表和同步事件写入。

本轮复审没有修改业务代码，也没有重新执行性能基准。收益判断来自调用链、SQL 形态、现有索引和代码中保留的历史实测，不能把历史数值当成本轮基准结果。

## 实施进展

- **P0-1 已实现，尚未提交**：`MessageV2.page()` 增加可选 `projection: "prompt"`，在 SQL 出口对 user 消息执行 `json_remove(data, '$.summary.diffs')`；`stream()`、`filterCompactedEffect()` 透传投影，native history、主 Prompt 和压缩路径启用。普通 GUI 读取仍返回完整 Info。
- 回归测试覆盖约 384KB 的 user diff patch，验证完整/投影分页的 ID、游标和下一页一致，user 其他字段不变，assistant 的 `summary: true` 不被误删。
- 验证：核心包类型检查通过；`messages-pagination`、`native-context`、`compaction`、`prompt` 四个测试文件共 329 项通过。尚未重新测量读取字节数和耗时，因此当前只确认语义与测试结果，不宣称性能数值。

当前最明显的两类成本：

1. **长会话每一步重复读取和解析大 JSON**。即使 Prompt 不需要 user 消息的 `summary.diffs`，`MessageV2.page()` 仍会先读取完整 `MessageTable.data`。
2. **流式更新事件触发全局数据库维护**。`message.part.updated` 会进入 `SessionChanges.record()`，每次写入都执行全局计数和裁剪。

已有注释记录的历史数据说明问题值得优先处理：

- 2,612 条消息的会话：全量路径 53 页、33.7MB、约 213ms；按压缩边界懒停 14 页、7.4MB、约 44ms。
- 历史 user 行最大约 32.5MB：完整读取约 85ms，`JSON.parse` 约 106ms。
- 目标 user 行约 32MB 时，一次整行重写约 129ms。

这些数字说明，当前首要矛盾不是某个局部算法，而是**不必要的读取、解析和重复写入**。

## 现状与证据

### Prompt 历史读取

`packages/redspace/src/session/message-v2.ts` 的 `page()`：

- 使用 `select()` 读取完整消息行。
- 读取完成后才执行 `input.filter`。
- `hydrate()` 只对过滤后的行加载 parts。

`packages/redspace/src/session/native-context-runtime.ts` 的 `history()`：

- 把 covered 过滤下推到 `MessageV2.stream()`。
- 该过滤已经避免加载被覆盖消息的 parts。
- 但 `MessageTable.data` 仍完整读取，user 的 `summary.diffs` 也会进入 JS。

因此，已有优化减少了 parts 读取，但还没有减少消息元数据中的大 blob。

### 摘要与可见性复核

`packages/redspace/src/session/summary.ts` 的 `summarize()`：

- 每一步调用 `MessageV2.snapshotParts()`。
- 会话 span memo 命中后，snapshot 查询仍会执行。
- 写前可见性复核调用 `MessageV2.getVisibleInfo()`。

`MessageV2.getVisibleInfo()`：

- 读取会话内所有消息的 `role/parentID/selectedChildID`。
- 不把完整 `data` 返回 JS，但 SQLite 仍需逐行读取大 JSON 并执行 `json_extract`。
- 最后才读取目标消息完整行。

`MessageV2.snapshotParts()`：

- 已使用 `part_session_snapshot_idx`，不是无索引全表扫描。
- 但仍返回所有 snapshot-bearing step 行。
- JS 端只取首个 `step-start` 和最后一个 `step-finish`，中间行属于重复读取。

### Diff 文件读取

`SessionSummary.diff()`：

- 无论 `patch=false` 还是指定单个 `file`，都先完整读取并解析 `session_diff/<sessionID>.json`。
- `patch=false` 在解析完成后才剥离 patch。
- 单文件查询也在完整数组解析完成后才过滤。

### Session 列表

`packages/redspace/src/session/session.ts` 的 `listByProject()` 和 `listGlobal()`：

- 使用 `select()` 读取 Session 表全部列。
- 包括可能很大的 `summary_diffs`、`permission`、`revert`。
- `withUserMessages` 过滤会为候选 session 执行 `EXISTS` / `NOT EXISTS` 子查询。

`packages/redspace/src/session/session.sql.ts` 当前有：

- `(project_id, time_updated, id)`
- `(workspace_id)`
- `(parent_id, time_updated, id)`

没有全局 `(time_updated, id)` 索引。无项目等值前缀的全局列表可能需要额外排序，需用执行计划确认，不能仅凭 schema 断定。

### 同步写放大

`packages/redspace/src/session/session.ts` 的 `updatePartDelta()`：

- 只发布 `message.part.delta`。
- 不直接写 `session_change`。

`packages/redspace/src/sync/index.ts`：

- `message.updated`、`message.removed`、`message.part.updated`、`message.part.removed` 会进入 `SessionChanges.record()`。

`packages/redspace/src/session/changes.ts` 的 `record()` 每次执行：

1. Session 存在性查询。
2. 插入 change marker。
3. 按 session 保留上限裁剪。
4. 按保留时间裁剪。
5. 全局 `count(*)` 后按总量上限删除。

因此，问题应描述为**高频流式更新事件触发全局维护**，不是每个 token delta 都执行全局计数。

### 其他重复工作

- `tool/plan.ts` 的 `plan_exit` 为找最后一条带 model 的 user 消息，加载整个会话和 parts。
- `tool/task.ts` 的 `findParentTrace()` 先点查确认存在，再加载父会话全部消息和 parts。
- `auth/index.ts` 的 `all()` 每次读取并解码 `auth.json`。
- `session/llm.ts` 每次 LLM 请求会重复获取 provider、config 和 auth 信息。
- `session/prompt.ts` 每步仍解析工具定义；已有 overlay 缓存稳定最终 schema，但不一定避免 skill/agent 的重复扫描。
- `provider/provider.ts` 的自定义 fetch 可能对大 body 执行 `JSON.parse` 后再 `JSON.stringify`。
- `provider/transform.ts` 的 `normalizeMessages()` 已有多轮遍历和原地修改，代码中也有低效标记。

## 建议决策

### P0：优先减少每步重复读取

#### P0-1 Prompt 历史 slim projection

为 `MessageV2.page()` 增加明确的 metadata/projection 读取模式：

- 普通 GUI 读取保持完整 Info。
- Prompt/native history 路径对 user 消息剔除 `summary.diffs`。
- 只保留模型历史实际消费的字段。
- 保持分页游标取原始 slice 末行，不能按过滤后的末行编码游标。

预期收益：减少每步大字段读取、JSON 解析和内存分配。

主要风险：字段投影遗漏会改变模型输入，必须逐项核对 user/assistant 的消费路径，并用新旧结果做结构化对比。

#### P0-2 `getVisibleInfo()` 分支点查

将全会话节点读取改为：

- 从目标消息沿 `parentID` 向上追溯。
- 对分支选择执行点查或递归 CTE。
- 仅在确认可见后加载目标完整行。

预期收益：摘要写前复核从全会话扫描降为路径长度查询。

主要风险：分支改选、queued 消息、revert 和 detached 行的语义必须与 `visiblePath()` 一致。

#### P0-3 Snapshot 端点查询

将 `snapshotParts()` 的“读取全部、JS 取首尾”改为端点查询：

- 会话级首个 `step-start`。
- 会话级最后 `step-finish`。
- turn 级对应的首尾 endpoint。
- 保持现有 `(time_created, id, part.id)` 的稳定排序语义。

预期收益：长会话摘要路径不再随 snapshot 行数线性读取。

主要风险：`spanOf()` 与 `endpoints()` 的语义必须一致；memo 命中时也不能悄悄改变端点选择。

#### P0-4 Diff 元数据与 patch 拆分

将 `session_diff` 拆成：

- 轻量 metadata：文件路径、增删行数、patch 引用。
- 独立 patch 内容：按文件或内容哈希存储。

`patch=false` 和单文件查询只读 metadata。旧 JSON 格式保留惰性兼容读取，不强制一次迁移。

预期收益：改善会话打开、列表和 diff 面板的读取成本。

主要风险：涉及存储格式、写入顺序和事件消费者，应独立于前三项提交。

### P1：治理写放大和列表成本

#### P1-1 `SessionChanges` 批量化

高频事件只负责插入 marker；以下维护按阈值或定时触发：

- 每会话数量裁剪。
- TTL 裁剪。
- 全局总量裁剪。

全局计数可以改为有界维护或抽样检查，但必须保证 `max_total_events` 的硬上限语义。

主要风险：过度延迟裁剪会破坏 catchup 的连续性判断，必须复用现有缺口检测和 reset 行为。

#### P1-2 Session 列表投影与索引

- 列表查询只读取列表需要的列。
- 详情读取再补齐大字段。
- 为全局排序增加 `(time_updated, id)` 索引。
- 用 `EXPLAIN QUERY PLAN` 验证是否消除临时 B-tree。

主要风险：新增索引有建树成本和写放大；列表投影不能改变 API 返回契约。

#### P1-3 点查与缓存

- `plan_exit`：单行查询最后一条带 model 的 user。
- task trace：按 `request_id + task_session_id` 直接定位 text part。
- Auth：按 mtime/size 或写失效缓存，`set/remove` 主动失效。
- 工具描述：缓存 skill/agent 扫描和 trigger 求值结果，配置变化时失效。

主要风险：缓存失效不完整会返回陈旧权限、模型或工具定义，必须优先保证正确性。

### P2：确认瓶颈后做微优化

- Provider 对无需修改的请求增加 body 快路径，避免完整 parse/stringify。
- 合并 `normalizeMessages()` 的通用遍历。
- 为子代理、工具执行和后台任务增加明确并发预算。
- 暂不把 `snapshot/index.ts` 作为首要目标；该模块已有等锁、批量 `cat-file`、diff 上限和后台高亮等优化。

## 备选与否决理由

- **先做全局 ORM 缓存**：暂不推荐。缓存键、失效和跨实例一致性成本高，容易掩盖真实 SQL 问题。
- **立即把 Message/Part JSON 全部规范化成关系表**：暂不推荐。改动面过大，应先用 slim projection 和索引解决主要成本。
- **每个 token delta 都批量写库**：否决。当前 delta 走事件发布，不应为了尚未证明的收益改变流式语义。
- **先微调 snapshot 模块**：暂不推荐。当前更明确的成本在 Prompt 大 JSON 读取和同步事件维护。
- **一次性重写 Prompt、摘要、存储和同步四条链路**：否决。难以定位回归，也不符合小步验证原则。

## 实施顺序

建议拆成独立提交：

1. Prompt 历史 slim projection，附新旧模型输入对比测试。
2. `getVisibleInfo()` 分支点查，附分支语义回归测试。
3. Snapshot 端点查询，保持 `spanOf()` 行为不变。
4. `session_diff` metadata/patch 拆分，保留旧格式回退。
5. `SessionChanges` 裁剪批量化，先补硬上限和缺口恢复测试。
6. Session 列表投影与索引。
7. Auth、工具描述、`plan_exit`、task trace 点查。
8. Provider 和消息遍历微优化。

每项单独验证，不在同一个提交里混合读取语义、存储格式和同步行为。

## 验证方式

### 定向测试

- `test/session/message-v2.test.ts`
- `test/session/summary-snapshot-parts.test.ts`
- `test/session/summary-span-memo.test.ts`
- `test/session/changes-config.test.ts`
- `test/session/changes.test.ts`
- `test/server/session-list.test.ts`

实现后还应补充：

- 大 `summary.diffs` 会话的读取字节数和解析耗时对比。
- `patch=false` 与单文件 diff 的读取字节数对比。
- 高频 `message.part.updated` 下 SQL 执行次数和写事务耗时对比。
- 分支改选、queued、revert、detached 场景的可见性回归。
- 缓存写入、外部文件修改和环境变量覆盖后的失效回归。

### 性能验证

在隔离的临时数据库中构造不同规模：

- 500 / 2,000 / 10,000 条消息。
- 含单个 32MB 级 user summary。
- 含多个 snapshot step。
- 高频 part updated 流。

记录：

- SQL 次数。
- 读取行数与估算字节数。
- p50 / p95 耗时。
- 写事务次数和锁等待。
- 模型输入的结构化哈希。

只有新旧输出哈希一致、行为测试通过后，才把耗时下降作为有效收益。

## 后果与边界

- 本文件是优化提案，不代表相关改动已经落地。
- 当前没有新增配置协议；后续实现应沿用各模块已有配置入口。
- 任何改变模型可见输入的修改，都需说明字段投影、缓存位置和注入上限。
- 新增索引必须同时评估建树时间、磁盘空间和持续写入成本。
- 性能收益必须在真实规模或可复现的临时数据库中重新测量，不能只引用代码注释中的历史数字。
