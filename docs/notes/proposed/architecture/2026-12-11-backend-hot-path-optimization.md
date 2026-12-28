# 后端热链路优化：先减少每步重复读取，再治理高频写放大

状态: proposed

## 问题

2026-12-11 对 `packages/redspace` 的后端热链路做了一轮只读复审，重点是长会话 Prompt 装配、摘要计算、会话列表和同步事件写入。

初稿复审没有修改业务代码，也没有重新执行性能基准。初稿的收益判断来自调用链、SQL 形态、现有索引和代码中保留的历史实测；后续实现与验证按下方进展记录，不能把历史数值当成本轮基准结果。

## 实施进展

### 2026-12-21 可见性与写入复核

摘要写回前的 getVisibleInfo 改用单条 SQL。先判旧线性历史，有分支时从根按 selectedChildID 正向遍历，UNION 使环终止，命中即停。最多返回一行，不加索引。280 组随机图共 2,664 次点查与原 visiblePath 结果相同，另有[边界回归](../../../../packages/redspace/test/session/summary-snapshot-parts.test.ts)。

隔离 WAL 文件库，Bun 1.4.5、SQLite 3.54.1，合成一万条消息，每三条一条用户消息，含 4 KiB 补丁。查询尾部用户消息，预热四次后 AB/BA 交错 60 次。单位为毫秒，列内为 p50 / p95，仅测点查。

| 形态 | 原路径 | 单条 SQL |
| --- | ---: | ---: |
| 旧线性 | 24.30 / 37.46 | 18.54 / 23.22 |
| 显式全选链 | 36.63 / 63.71 | 37.41 / 61.63 |
| 跳过中间 80% 未选中行 | 36.23 / 56.77 | 7.31 / 21.23 |
| 80% 行已脱离 | 24.72 / 37.65 | 7.17 / 10.43 |

全选链中位增加 2.1%，500 行时也增加约 0.4 ms。保留此取舍，收益集中在分支多或未选分支很大的会话。另测两千条消息含一条未选中的 32 MiB diff，12 组中位 34.95→1.69 ms。不能外推为整轮模型加速。

SessionChanges.record 在默认一万条已满时，每次事务五条 SQL，插入和裁剪各一行。100 次预热、500 次串行写入，事务 p50 / p95 为 0.121 / 0.451 ms，单独热测计数为 0.006 / 0.013 ms。十万上限分别为 0.243 / 0.689 和 0.076 / 0.252 ms。默认规模下保留精确计数和硬上限，待真实锁等待或写入负担显著时再评估。

### 前期记录

- **P0-1 已随 `70eaee0d` 提交**：`MessageV2.page()` 增加可选 `projection: "prompt"`，在 SQL 出口对 user 消息执行 `json_remove(data, '$.summary.diffs')`；`stream()`、`filterCompactedEffect()` 透传投影，native history、主 Prompt 和压缩路径启用。普通 GUI 读取仍返回完整 Info。
- 回归测试覆盖约 384KB 的 user diff patch，验证完整/投影分页的 ID、游标和下一页一致，user 其他字段不变，assistant 的 `summary: true` 不被误删。
- P0-1 原提交验证：核心包类型检查通过；`messages-pagination`、`native-context`、`compaction`、`prompt` 四个测试文件共 329 项通过。该提交未重新测量读取字节数和耗时，不宣称性能数值。
- **P0-3 本次在 dev 实现**：`MessageV2.snapshotSpans()` 用单条 SQL 同时返回会话与本轮端点，替换 `snapshotParts()` 及 JS 侧的整组分片遍历。先按消息归并首末分片 ID，`MATERIALIZED` 窄结果只执行一次底表关联，选择端点后最多四次按 part 主键读取哈希；不增加索引或迁移。
- P0-3 定向验证：`summary-snapshot-parts`、`summary-cap`、`summary-span-memo` 共 15 项通过，覆盖端点排序、同轮多段 assistant、空值与缺端、detached/queued 范围和摘要写前可见性保护。核心包 `bun run typecheck` 通过；本环境为 Node 检查进程设置 `NODE_OPTIONS=--max-old-space-size=6144`。

初稿识别的两类主要成本：

1. **长会话每一步重复读取和解析大 JSON**。原先即使 Prompt 不需要 user 消息的 `summary.diffs`，`MessageV2.page()` 仍先读取完整 `MessageTable.data`。P0-1 已减少返回应用层的大字段；SQLite 内部读取、JSON 运算与端到端收益仍需分别测量。
2. **流式更新事件触发全局数据库维护**。`message.part.updated` 会进入 `SessionChanges.record()`，每次写入都执行全局计数和裁剪。

已有注释记录的历史数据说明问题值得优先处理：

- 2,612 条消息的会话：全量路径 53 页、33.7MB、约 213ms；按压缩边界懒停 14 页、7.4MB、约 44ms。
- 历史 user 行最大约 32.5MB：完整读取约 85ms，`JSON.parse` 约 106ms。
- 目标 user 行约 32MB 时，一次整行重写约 129ms。

这些数字说明，当前首要矛盾不是某个局部算法，而是**不必要的读取、解析和重复写入**。

## 现状与证据

### Prompt 历史读取

`packages/redspace/src/session/message-v2.ts` 的 `page()`，P0-1 落地后：

- 普通读取返回完整消息行；`projection: "prompt"` 在 SQL 出口剔除 user 消息的 `summary.diffs`。
- 读取完成后才执行 `input.filter`。
- `hydrate()` 只对过滤后的行加载 parts。

`packages/redspace/src/session/native-context-runtime.ts` 的 `history()`：

- 把 covered 过滤下推到 `MessageV2.stream()`。
- 该过滤已经避免加载被覆盖消息的 parts。
- 已透传 Prompt 投影，user 的 `summary.diffs` 不再进入 JS。

因此，Prompt 路径已同时减少被覆盖消息的 parts 加载和大 diff 返回；不将这一结果外推为 SQLite 不再访问原 JSON。

### 摘要与可见性复核

`packages/redspace/src/session/summary.ts` 的 `summarize()`：

- 每一步调用 `MessageV2.snapshotSpans()`，只接收会话与本轮两个 span。
- 会话 span memo 命中后，snapshot 查询仍会执行。
- 写前可见性复核调用 `MessageV2.getVisibleInfo()`。

`MessageV2.getVisibleInfo()`：

- 读取会话内所有消息的 `role/parentID/selectedChildID`。
- SQL 仅 SELECT 所需字段以减小返回 JS 的行体积，但 SQLite 引擎侧仍需逐行解析大 JSON 执行 `json_extract`。
- 最后才读取目标消息完整行。

`MessageV2.snapshotSpans()`：

- 沿用 `part_session_snapshot_idx`，只扫描带 snapshot 的 step 候选并关联 message。
- 按消息取最小 start 分片 ID、最大 finish 分片 ID，物化窄结果；再按消息时间与 ID 选择会话和本轮端点，返回一行四个字段。
- 保留消息时间、消息 ID、分片 ID 的排序，以及空 snapshot 的忽略规则；不新增 detached/queued 过滤。
- 数据库内部仍扫描候选并对窄结果做 top-1 排序，不宣称常数时间或只访问四条底表记录。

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

#### P0-2 `getVisibleInfo()` 分支点查（已实现）

先证明新查询与 `visiblePath()` 等价，再减少全会话节点读取：

- 可见链由 `selectedChildID` 正向连接；`assistant.parentID` 指触发本轮的 user，多段 assistant 可共享同一 parent，不能当作线性前驱反向回溯。
- 优先评估从当前根沿选中链的点查或递归 CTE，保留旧线性历史、根选择、断链和环的处理。
- 仅在确认可见后加载目标完整行。

预期收益：减少不在选中路径上的节点读取。长线性会话的路径仍可能接近全会话长度；需比较 SQL 次数和实际访问行数，不能只凭复杂度名称承诺收益。

主要风险：分支改选、queued 消息、revert 和 detached 行的语义必须与 `visiblePath()` 一致。

#### P0-3 Snapshot 端点查询（已实现）

`snapshotSpans()` 在一次 SQL 读取中选择：

- 会话级首个 `step-start`。
- 会话级最后 `step-finish`。
- turn 级对应的首尾 endpoint。
- 保持现有 `(time_created, id, part.id)` 的稳定排序语义。

应用层只接收两个 span，不再随 snapshot 数量创建整组行对象和执行过滤遍历。候选扫描与窄结果排序仍在 SQLite 内，实际耗时按下方验证记录说明。

选择按 message 归并端点分片 ID，再从物化结果中取会话与本轮首末消息，最多四次 part 主键回查得到哈希。底表关联一次，单条语句维持一致视图；同组 message 时间和 parent 恒定，组内 min/max part ID 保留第三层排序语义。

比较后未采用两种候选：窗口排名加条件聚合在 10,000 消息的 SQL 微基准中没有中位耗时收益；保留每个 step 的窄 CTE 虽在 Node 裸 SQL 测量中较快，但真实 Bun/Drizzle/Effect 路径中位数基本持平。最终以真实调用栈的分组方案对照作为依据，收益判定以真实调用链耗时为准，返回行数减少仅作辅助指标。

端点选择与原 `spanOf()`、内存路径 `endpoints()` 保持一致；memo、diff 计算与写前分支复核沿用原逻辑。

#### P0-4 Diff 元数据与 patch 拆分

将 `session_diff` 拆成：

- 轻量 metadata：文件路径、增删行数、patch 引用。
- 独立 patch 内容：按文件或内容哈希存储。

`patch=false` 只读 metadata；单文件完整 diff 查询读取 metadata 和该文件的 patch。旧 JSON 格式保留惰性兼容读取，不强制一次迁移。

预期收益：改善会话打开、列表和 diff 面板的读取成本。

主要风险：涉及存储格式、写入顺序、引用完整性和事件消费者。作为独立阶段，排在保持现有契约的局部查询优化之后。

### P1：治理写放大和列表成本

#### P1-1 `SessionChanges` 批量化

保留 marker 的写入与序列语义，减少每次写入都执行全局维护的成本：

- TTL 等清理可按阈值或定时摊销。
- 单会话与全局容量达到阈值时，在写入事务内执行必要裁剪。
- 容量计数必须考虑跨连接、删除与重启，不能仅依赖进程内计数器。

必须保留 `max_total_events` 的硬上限语义；定时或抽样检查不能单独承担硬上限约束。

主要风险：过度延迟裁剪会破坏 catchup 的连续性判断，必须复用现有缺口检测和 reset 行为。

#### P1-2 Session 列表投影与索引

- 先用 `EXPLAIN QUERY PLAN` 确认全局排序是否存在临时 B-tree，再决定是否增加 `(time_updated, id)` 索引。
- 字段投影单独核对调用方：当前 `fromRow()` 会返回 `summary.diffs`、`permission`、`revert`，不能直接裁掉并宣称 API 不变。
- 在调用方确实只消费轻量字段的路径上使用投影，详情读取保持完整。

主要风险：新增索引有建树成本和写放大；列表投影不能改变 API 返回契约。

#### P1-3 局部点查

- `plan_exit`：定向查询当前可见历史中最后一条带 model 的 user。
- task trace：按 `request_id + task_session_id` 定位 text part，保持原有可见历史范围和选择顺序。

主要风险：替换后必须严格保持原有可见历史分支范围（扩大到任意持久化行会改变语义），需单独核对分支范围，与缓存改造解耦提交。

### P2：确认瓶颈后做缓存与微优化

- Auth：确认重复文件读取成本后，采用可靠的变更检测与写失效，覆盖 `set/remove` 和外部修改。
- 工具描述：确认 skill/agent 扫描与 trigger 求值成本后缓存，明确配置、权限及资源变化的失效边界。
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

建议拆成独立提交；P0/P1 编号保留用于追踪主题，不代表严格施工次序：

1. Prompt 历史 slim projection，已随 `70eaee0d` 提交；性能收益与语义验证分别记录。
2. Snapshot 端点查询，本次已实现；保持原端点选择、排序和查询范围，记录执行计划与实际收益。
3. 修正方案后的 `getVisibleInfo()` 查询，先证明与正向可见链等价，再做分支语义回归。
4. Session 列表执行计划与索引，以及保持可见历史语义的 `plan_exit`、task trace 点查。字段投影另核对 API 消费者。
5. `SessionChanges` 裁剪批量化，先补硬上限和缺口恢复测试。
6. `session_diff` metadata/patch 拆分，独立处理旧格式回退和写入一致性。
7. Auth、工具描述缓存，按实测成本和失效方案决定是否实施。
8. Provider 和消息遍历微优化。

第 5、6 项可根据流式写入和大 diff 打开的实际瓶颈交换。每项单独验证，不在同一个提交里混合读取语义、存储格式和同步行为。

## 验证方式

### P0-3 本次实现验证

在 Linux 上用 Bun 1.4.5 / SQLite 3.54.1 运行真实 `MessageV2.snapshotSpans()`，经现有 Drizzle / Effect 路径与旧查询及 JS 端点扫描对照。使用隔离的文件数据库、热缓存，每种规模预热 5 次、交错计时 30 次；每次比较端点结果，保持 schema 不变。

合成夹具每三条消息含一条 user，user 带 4KB diff，assistant 带快照 step 与 2KB 无关 tool 输出；另有多 step、消息时间相同、ID 与时间次序不同、detached/queued 数据。计时只包括查询和端点构造，不包括 git diff、摘要写入或 UI。

| 消息数 | 旧实现 p50 / p95 | 本次实现 p50 / p95 | 返回应用层的行数 |
| ---: | ---: | ---: | ---: |
| 500 | 2.10 / 5.22 ms | 1.90 / 2.94 ms | 706 → 1 |
| 2,000 | 5.42 / 9.83 ms | 5.03 / 5.46 ms | 2,822 → 1 |
| 10,000 | 26.29 / 39.41 ms | 26.30 / 34.66 ms | 14,116 → 1 |

10,000 消息的中位耗时基本持平；本轮三个规模的 p95 较低，但小样本尾部受运行时波动影响，不能外推为整个会话的固定提速比例。明确收益是避免向 JS 返回整组 step 行，并减少相应对象与数组遍历；不将它描述为常数时间查询。

捕获实际 SQL 的 `EXPLAIN QUERY PLAN`：一次 `part_session_snapshot_idx` 候选扫描、一次 message 主键关联、最多四次 part 主键回查；物化结果仍需扫描和 top-1 排序。组内 message 时间和 parent 恒定，最终端点与旧实现逐轮一致。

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

按受影响路径从以下场景中选取，在隔离的临时数据库中构造前后对照；不要求每项改动重复整个矩阵：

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

- 本文件保留未完成事项的提案状态；已落地范围以实施进展和对应提交为准。
- 当前没有新增配置协议；后续实现应沿用各模块已有配置入口。
- 任何改变模型可见输入的修改，都需说明字段投影、缓存位置和注入上限。
- 新增索引必须同时评估建树时间、磁盘空间和持续写入成本。
- 性能收益必须在真实规模或可复现的临时数据库中重新测量，不能只引用代码注释中的历史数字。
