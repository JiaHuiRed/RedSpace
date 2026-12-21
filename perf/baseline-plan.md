# F-09 性能基线计划（TUI / GUI 统一量化）

审计来源：`docs/reviews/0.19.1-comprehensive-audit.md` §10（F-09，P2，证据 E3）。

## 目标与纪律

建立 TUI 与 GUI 两端共同的量化基线，**先记录数据再谈优化**。审计明确两条红线：

1. 后端测试通过 ≠ 两端性能良好；性能问题可能分别来自终端渲染、SolidJS 响应式、消息同步、工具结果渲染、Electron IPC、sidecar 恢复、大历史加载、prompt 装配。
2. 没数据之前，不把 GUI 卡顿一律归因于 SolidJS，不靠减少测试或禁用功能伪造性能改善。

E3 = 待现场验收：真实 Windows、Electron、用户本机配置、真实模型长对话与实际运行性能。完整表里的多数指标属于 E3，必须真机跑。

## 指标 × 设施对照

§10.2 表格逐项列出「现成设施 / 缺口 / 测量路径」。

| 指标 | TUI | GUI | 现成设施 | 缺口 |
|---|---|---|---|---|
| 冷启动 | 必测 | 必测 | `bench:startup`（`script/bench-startup.ts`，`--mode cli/server`），隔离 HOME/DB、warmup 排除、报 median；GUI 另有 `[timing] sidecar ready`（`packages/desktop/src/main/index.ts:817`） | `bench:startup` 只覆盖 CLI 与 server 进程，不含 Electron 窗口从双击到首帧 |
| 热启动 | 必测 | 必测 | 同上（`--runs` 多次取样） | GUI 冷/热分界（进程常驻 vs 重开窗口）需定义口径 |
| 首次进入 Chat | 必测 | 必测 | 无 | 两端都要新建计时埋点或从外部打点 |
| 100 / 500 / 1000 条消息打开 | 必测 | 必测 | 预算脚本 `bench:budget`（`script/bench-performance-budget.ts`）用 128 vs 2612 条会话测 `filterCompactedEffect` 耗时与内存增长；批量夹具 pattern 见 `test/session/message-v2.test.ts:2292`（500 条）、`llm-idle-guard.test.ts:253`（1000 条） | `bench:budget` 测生产过滤路径，不是「打开会话到首屏可见」的端到端耗时；GUI 时间线埋点（`message-timeline.tsx:429,610,646`）需手动开诊断录制 |
| 长工具结果展示 | 必测 | 必测 | GUI 诊断类型 `timeline.group-build` / `timeline.merge`（`gui-diagnostics.ts:26-29`） | 需构造长工具结果样本 + 手动录制 |
| 首字响应延迟 | 必测 | 必测 | 无现成 baseline 工具 | 真机 + 真实模型；需记录请求发出到首 token 的时间戳 |
| 内存峰值 | 必测 | 必测 | `bench:budget` 报 JS heap + external/native 增长（隔离 DB） | 只覆盖过滤路径，不含完整 TUI/Electron 进程内存 |
| 长会话连续输入响应 | 必测 | 必测 | GUI 诊断 `renderer.longtask`、`ui.input`、`sse.flush` | 需手动录制 + 长会话样本 |
| Chat / Code 切换 | 必测 | 必测 | GUI 诊断 `ui.session.transition` | 需手动录制 |
| 窗口最小化 / 隐藏 / 恢复 | 不适用 | 必测 | 无 | GUI 专属，全部新建 |
| 输入法组合与撤销 | 按终端验证 | Windows 原生验证 | 无 | GUI 用真实 IME + Electron；TUI 按终端能力验证 |

## 现成设施速查

- 启动基准：`bun run bench:startup -- --mode cli|server [--runs N] [--warmup N]`（`package.json:19`）。默认配置来自 `parseBudgetConfig` 的 `startup` 段；环境变量强制隔离 `REDCODE_TEST_HOME` / `REDCODE_CONFIG_DIR` / `REDCODE_DB` / `REDCODE_PURE` / `REDCODE_DISABLE_MODELS_FETCH`，不碰用户数据。
- 测试套件耗时：`packages/redspace` 的 `bench:test` / `profile:test`，方法与边界见 `perf/test-suite.md`（**注意该文档路径仍写 `packages/opencode`，属 F-10 命名债，待统一改名**）。
- 生产路径预算：`packages/redspace` 的 `bench:budget`，有效摘要与空摘要两组、各 128 与 2612 条会话，先硬断言返回条数与折叠边界，再取 median + 放大比 + 内存增长，超预算非零退出；不读用户库/网络。
- GUI 诊断：`packages/app/src/context/gui-diagnostics.ts`。默认关闭（关闭时 `record()` 只做一次布尔判断），录制由用户显式开启；环形缓冲有 `maxRecords=2000` / `maxBytes=512KiB` 上限；导出含 `durations` 的 min/max/avg/p50/p95。事件时间用 `performance.now()`，字符串经过脱敏与匿名 key，导出前仍需人工预览。
- GUI 埋点位置：`timeline.message-read` / `group-build` / `merge` / `measure` 在 `packages/app/src/pages/session/message-timeline.tsx`（429、610、646 行附近）；`ui.input` / `ui.session.transition` / `sse.flush` / `renderer.longtask` 等类型定义见 `gui-diagnostics.ts:18-34`。
- sidecar 启动：`packages/desktop/src/main/index.ts:817` 的 `[timing] sidecar ready` 日志。

## 测量步骤

### A. 当前源码层可跑（不依赖新 exe）

1. `bun run bench:startup -- --mode cli --runs 5 --warmup 1` 记录 TUI/CLI 冷启动 median。
2. `bun run bench:startup -- --mode server --runs 5 --warmup 1` 记录 server 冷启动 median。
3. `cd packages/redspace && bun run bench:budget` 记录大历史过滤的耗时/放大比/内存。
4. 把 1–3 的数字连同命令、日期、机器配置记入本文件的「基线记录」节。

### B. 需更新 exe 后真机跑（E3）

先在隔离环境编译覆盖 `dist`（当前会话占用 exe，需退出 TUI 后操作），然后：

1. TUI：用真实长会话跑「首次进 Chat / 1000 条消息打开 / 长工具结果 / 连续输入 / Chat-Code 切换」，记录墙钟与主观卡顿。
2. GUI：开启诊断录制 → 同一组操作 → 导出 `redcode.gui-diagnostics/v1` JSON，取各 `durations` 的 p50/p95。
3. GUI 专属：窗口最小化/隐藏/恢复耗时；真实 IME 组合与撤销。
4. 首字延迟：两端各发真实请求，记录请求发出到首个可见 token 的时间。
5. 内存峰值：完整进程（非仅过滤路径）在长会话下的 RSS/heap 峰值。

## 基线记录

### A 组 · 生产路径预算 `bench:budget`（2026-11-18，本机 Windows / Bun 1.3.14）

命令：`cd packages/redspace && bun run bench:budget`（隔离临时 DB，不读用户库/网络）。自检 3/3 通过。

基准分两组，先做条数与边界硬断言，再预热 2 次、测量 5 次取中位数：

- **有效摘要**：摘要助手消息带非空 `text` part，`filterCompactedEffect` 按 `tail_start_id` 折叠历史，两个样本都应返回 72 条（压缩触发 + 摘要 + 保留尾重排）。
- **空摘要**：摘要助手消息没有正文，生产代码保留全部原文（失败保护路径），应返回 128 / 2,612 条。

| METRIC | 2026-11-18（一轮完整输出） | 预算 | 结论 |
|---|---|---|---|
| `filter_compacted_small_median_ms`（128 条，有效摘要，返回 72） | 9.12 | — | 基线 |
| `filter_compacted_large_median_ms`（2612 条，有效摘要，返回 72） | 6.76 | ≤50 | 通过 |
| `filter_compacted_scaling_ratio` | 0.74 | ≤6 | 通过 |
| `filter_compacted_large_memory_growth_bytes` | 459 | ≤16777216 | 通过（≈0.45 KiB） |
| `filter_compacted_empty_small_median_ms`（128 条，空摘要，返回 128） | 7.91 | — | 基线 |
| `filter_compacted_empty_large_median_ms`（2612 条，空摘要，返回 2612） | 135.50 | ≤600 | 通过（只防数量级退化） |
| `filter_compacted_empty_scaling_ratio` | 17.13 | — | 只记录 |
| `filter_compacted_empty_large_memory_growth_bytes` | 3192065 | — | 只记录（≈3.05 MiB） |

多次复测（同日，5 轮）：有效组 large 6.5–9.4 ms、放大比 0.74–1.12；空摘要组 large 130–175 ms、放大比 12–17.5。有效组的两个样本返回条数相同，耗时差异落在噪声内，放大比因此可以小于 1——这说明折叠路径在当前构造下是常数级。

**旧数据口径更正。** 本节此前记录的 59.41 / 63.21 ms 与 11.51 / 12.13 放大比来自空摘要构造（摘要消息没有 `text` part），测的是「保留全部原文」的全量回读路径，不是折叠路径，也不是 `filterCompactedEffect` 的算法回归。同口径当日复测落在 130–175 ms，说明那两次 59–63 ms 属文件缓存与机器负载窗口，不能与固定前缀路径混谈。

**空摘要预算的边界。** 600 ms 是灾难守卫（本机区间的约 4 倍），只用于发现数量级退化，不用于跨机器比较——机器负载、OS 文件缓存和同一进程内前序测量留下的堆状态都会改变这个绝对值。若未来挂入 CI，先按目标机器重定阈值再启用。

**结论：** A 组由「待调查信号」转为「两条路径各有基线」。折叠路径（有效摘要）有可解释的绝对耗时与内存数字，预算有余量；空摘要路径的数字单独记录，不再与折叠路径共用一个条数断言。

### 2026-12-21 长会话与流式响应

在 Linux 上用 Bun 1.4.5 比较 `ca7cf76` 与本次改动。主测量从 `SessionPrompt.loop` 开始，到返回最终消息结束，包含实际 SQLite、权限与工具路径、请求组装、回环 HTTP/SSE 和事件分发。供应商用仓库的 [测试服务](../packages/redspace/test/lib/llm-server.ts) 代替，事先写好用户消息和响应。GUI 独立测量。下表单位均为毫秒。

**操作与校验**

- 长会话用[压缩对照](../docs/plans/2026-12-20-rci-compaction.md)中 RedSpace 源码读取结果填入 132 条历史工具消息。每轮连续两次 `read` 本地小文件，最后一次请求回放 1,350 个中英文正文分片。核对 3 次请求、2 次工具完成、每次请求消息条数、分片数、实时拼接和最终落库正文。用量由测试服务提供，不据此推算模型费用。
- 另开短会话，从空历史开始，每轮直接返回 3,600 个分片。两组均在各自会话中追加历史。新旧版本各有一个预热进程，每轮交替先后顺序，另一边等待，计时排除等待。每次切换都保留上轮的数据库及会话缓存。
- 正文段从处理 `text-start` 到 `text-end`。请求准备累计各步从循环读取配置到进入 `handle.process` 的耗时，含历史查询、工具解析、消息转换和前缀校验。工具段从 `tool-call` 到 `step-finish`，可能包含等待。末次检查到返回单列。

**整轮与阿姆达尔估算**

每个场景先各预热一轮。长会话配对 20 轮，单次请求约 1.21–1.38 MB。短会话配对 12 轮。每四轮按 AB、BA、BA、AB 排列先后。p95 取排序后第 ⌈0.95n⌉ 项，样本有限，尾延迟仅作参考。

| 场景 | 均值 ms，原版 → 改后 | 中位数 ms | p95 ms | 新版更快 |
|---|---:|---:|---:|---:|
| 长会话整轮 | 931.15 → 788.86 | 867 → 726 | 1,298 → 1,135 | 15/20 |
| 其中正文段 | 204.07 → 145.17 | 175 → 151 | 309 → 183 | 17/20 |
| 短会话整轮 | 794.07 → 666.35 | 799 → 658 | 1,107 → 821 | 9/12 |
| 其中正文段 | 556.05 → 438.81 | 572 → 419 | 787 → 599 | 9/12 |

长会话进程 CPU 时间均值从 1,437 降到 1,215 ms（多线程累计，含测试服务）。短会话到正文开始的均值 197 → 202 ms，首字未见稳定改善。另按整进程分批测量，每版长会话 28 轮、短会话 14 轮，整轮均值分别下降 26.3% 和 5.2%。这批长会话原版有单次 3.06 秒的慢样本，短会话中位数反而上升。主结论用逐轮配对数据，保留慢样本。

按长会话均值计算，阶段占比为 `f`、阶段加速比为 `s` 时，仅改这一段的整轮加速比为 `1 / (1 - f + f/s)`。下表最后一列是整轮耗时降幅 `f × (1 - 1/s)`，仅作分解，无法用联合改动的结果单独证明某行代码的贡献。

| 互斥区间 | 原版占比 | 原版 → 改后 ms | 对整轮降幅的贡献 |
|---|---:|---:|---:|
| 3 次请求准备 | 15.81% | 147.19 → 101.02 | 4.96 个百分点 |
| 2 次工具调用 | 3.44% | 32.02 → 29.24 | 0.30 个百分点 |
| 正文流处理 | 21.92% | 204.07 → 145.17 | 6.33 个百分点 |
| 各步结束到下一次循环 | 4.34% | 40.38 → 22.94 | 1.87 个百分点 |
| 最后一轮检查和返回 | 2.05% | 19.12 → 7.32 | 1.27 个百分点 |
| 其余，包括 HTTP、测试服务、等待事件 | 52.45% | 488.36 → 483.18 | 0.56 个百分点 |

准备和正文两段合计约 11.3 个百分点，整轮实测下降 15.3%（1.18 倍速）。若每轮另有固定且不重叠的 10 秒推理等待，同样省 142 ms 只相当于 1.3%。实际网络流会与本地处理重叠。准备段内部的前缀生成与校验从 34.93 增至 39.47 ms，后续可用相同请求体复测序列化成本。保留全量前缀检查，避免漏报原地修改。

**各处省在哪里**

独立测量按 A、B、B、A 各启动一次，每次测 10 轮，去掉前 2 轮后取每版 16 次的中位数。单项数据只用来定位原因，不能再加到整轮收益上。

| 路径 | 原版 ms | 改后 ms | 核对结果和取舍 |
|---|---:|---:|---|
| 已开库，64 次 `Database.use` 各执行 `SELECT 1` | 43.18 | 0.16 | 只在打开时解析运行配置。嵌套复用当前事务，提交后才发副作用，回滚时不重放回调 |
| 2,612 条消息、7,836 个分片，当前轮命中最近 24 次调用 | 17.96 | 0.55 | 用消息时间、消息 ID 和分片 ID 排序。取数包含 SQL、解码及输入脱敏 |
| 同样的密集历史，限定轮次未命中 | 3.61 | 2.12 | 此时仍要检查旧消息。另测仅 9 次调用的稀疏历史，两版约 2 ms，新版没有稳定优势 |
| SDK 事件转换，4,800 个分片 | 25.24 | 13.99 | 展开已生成的非空数组，保留顺序与逐事件检查 |
| 流式标记扫描，同样的 4,800 个分片 | 42.25 | 20.68 | 直接找候选左括号。跨分片、代码块、非括号提示和闭合检查保留 |
| 事件发布 4,800 次，含全局监听 | 93.77 | 61.07 | 复用实例上下文，缺省工作区不再抛异常，直接生成 16 位十六进制时间部分。每进程观察到 48,000 条事件 |
| 2,612 条消息的用量汇总，缓存命中 | 1.26 | 0.32 | 输入、输出、推理、缓存读写和计费结果一致。单次计费换算两版均低于 0.01 ms |
| 复用消息的上下文快照 | 0.16 | 0.14 | 两版估算均为 274,657 token。未改估算、前缀校验、压缩阈值或用量口径 |

只补会话条件时，刚导入历史且统计信息未更新的库仍可能先扫工具分片，再全量排序。用 `EXPLAIN QUERY PLAN` 核对后，改用带等值条件的 `CROSS JOIN` 固定 SQLite 的外层循环。沿 `message_session_time_created_id_idx` 倒序取消息，再用 `part_session_tool_idx` 定位工具，满足条数即可停。没有增加索引或写入负担。

**GUI 单独计时**

Node 24 + Happy DOM 运行生产版 `createSessionFeed` 和 `createReaderTurns`，末条正文绑定 DOM。每批检查文字，核对订阅事件数和响应式更新次数。两版各启动两次，每次先预热一组再测两组，表中为每组总耗时除以批数后取中位数。手动触发原来的批处理回调，排除定时器等待，包含构造事件和更新 DOM 的开销。

| 负载 | 批数 | 原版 ms/批 | 改后 ms/批 |
|---|---:|---:|---:|
| 400 行窗口追加消息、正文和两个增量 | 160 | 8.11 | 3.43 |
| 末行 32 个分片，连续 12 个增量 | 550 | 0.163 | 0.048 |
| 末行 128 个分片，连续 24 个增量 | 120 | 1.002 | 0.100 |
| 单分片单增量 | 5,000 | 0.016 | 0.018 |

另开真实 16 ms 定时器，40 行、末行 4 个分片、每批 12 个增量，两版从送入事件到 DOM 文字可见的中位数均约 16.5 ms。长列表更新更省时，轻负载等待主要来自刷新间隔。这里没有测 Electron 排版、绘制与 IPC。

复核历史读取可在两个版本的 `packages/redspace` 各执行 `bun run bench:budget`。本机 2,612 条消息的有效摘要返回 72 条，6.43 → 1.90 ms，空摘要保留全部历史，124.89 → 37.90 ms。该命令只覆盖历史过滤。线上复核按上方 B 组步骤，在同模型、档位、缓存状态下分别记录发送到首字、工具完成到下一次请求、长列表滚动和尾部恢复，单列网络等待及 GUI p95。

### B 组（E3 真机）

尚未采集——等 exe 更新后按上方「B. 需更新 exe 后真机跑」步骤补。

## 相关文件

- 审计：`docs/reviews/0.19.1-comprehensive-audit.md` §10、证据 E3 定义（约 62 行）
- 启动基准：`script/bench-startup.ts`、根 `package.json:19`
- 预算：`script/check-entry-graphs.ts`（`parseBudgetConfig`）、`packages/redspace/script/bench-performance-budget.ts`
- 测试套件：`perf/test-suite.md`、`packages/redspace/script/{bench-test-suite,profile-test-files}.ts`
- GUI：`packages/app/src/context/gui-diagnostics.ts`、`packages/app/src/pages/session/message-timeline.tsx`、`packages/desktop/src/main/index.ts`
