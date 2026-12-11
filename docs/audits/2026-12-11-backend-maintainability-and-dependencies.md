# RedSpace 后端维护性与依赖升级复审

2026-12-11 · `JiaHuiRed/RedSpace` · [dev 基线 2c368db6](https://github.com/JiaHuiRed/RedSpace/commit/2c368db69034eeca90f64486b8988b86bc10ed6e)

**优先改会话追加时的链尾查询，并修正伙伴 ZIP 的覆盖统计。** 前者在两种运行时都有可测收益，改动只涉及查询返回的字段。后者已经能用同一份资料稳定复现。常驻内存方面，两张会话锁表的条目会随服务接触过的会话数增长。维护成本方面，最值得复审的是 3,242 行的 Drizzle 适配包，官方驱动已经能承担其中一部分职责。

## 后端是否在变得更难维护

从 11 月 30 日到当前基线，核心服务生产 TS/TSX 增长 3,010 行，约 3.17%。达到 1,000 行的文件始终是 19 个。新增文件包含伙伴梦境状态、提醒和历史分片缓存，增长有具体功能归属。更值得关注的是，同一组会话读写规则需要在不同入口反复维护。

| 生产源码范围 | 11 月 30 日 `a093cb92` | 12 月 6 日 `2c0e80bf` | 本次 `2c368db6` |
|---|---:|---:|---:|
| `redspace/src`，扣除 `cli/` | 435 文件 / 95,093 行 | 441 / 97,068 | 444 / 98,103 |
| `core/src` | 122 / 13,579 | 122 / 13,589 | 124 / 13,620 |
| `llm/src` | 56 / 8,949 | 56 / 8,948 | 56 / 8,948 |
| `effect-drizzle-sqlite/src` | 20 / 3,242 | 20 / 3,242 | 20 / 3,242 |
| `http-recorder/src` | 9 / 902 | 9 / 902 | 9 / 902 |

在两个端点之间，`session/prompt.ts` 被 15 个非合并提交改过，3,357 → 3,414 行。`session/message-v2.ts` 被 13 个改过，2,038 → 2,198 行。Prompt 分页已经在 SQL 出口剔除大型 diff，摘要端点也已改为窄查询。写入侧的链尾探测却仍把同一个大字段带回 JS。下一次修改这些入口时，明确“为了这个决定到底要读哪几个字段”，比单纯拆文件更容易产生实际收益。[Prompt 投影](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/message-v2.ts#L1515) · [追加路径](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.ts#L1339) · [已有后端计划](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/docs/notes/proposed/architecture/2026-12-11-backend-hot-path-optimization.md)

## 一、会话追加只取链尾判定所需的字段

`resolveChainTail()` 通过时间和 ID 倒序取两行。快速路径只用消息 ID、角色、选中的子消息 ID，以及父字段是否缺失。现实现却读取 `MessageTable.data` 整列，Drizzle 会将完整 JSON 解析成 JS 对象。前一条消息只要带有大段 `summary.diffs`，追加下一条消息就会为它付费。乱序后继的逐点读取已经只选了子 ID，可以沿用这个模式。[链尾探测与历史修复](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.ts#L1339) · [JSON 列和现有索引](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.sql.ts#L112)

**改法。** 只缩小前两行的 SELECT，保留查询条件、排序和原有回退。用 `json_type(data, '$.parentID') IS NULL` 表达“字段缺失”，与显式 JSON `null` 区分。上一个版本遗留的父边修复、乱序后继循环检测、旧线性会话第一次物化均沿用现有逻辑。

| 前一条 user 消息的 patch | Bun 1.4.5 当前 → 窄投影，p50 / p95（ms） | Node 24.24.0 当前 → 窄投影，p50 / p95（ms） | 两行结果序列化大小，当前 → 窄投影 |
|---|---|---|---:|
| 空 | 0.047 / 0.112 → 0.046 / 0.143 | 0.061 / 0.141 → 0.070 / 0.163 | 179 → 129 B |
| 384 KiB | 0.263 / 2.587 → 0.203 / 0.277 | 0.596 / 1.119 → 0.225 / 0.329 | 393,395 → 129 B |
| 4 MiB | 2.907 / 4.383 → 1.937 / 3.241 | 6.034 / 25.372 → 1.956 / 2.233 | 4,194,483 → 129 B |

两种驱动均使用 Drizzle rc.5 和 SQLite 3.54.1。内存库含 1,000 条合成消息，沿用生产的过滤条件及索引，每种输入预热 8 轮、交错采样 40 轮。缺失父字段、显式 null、排队、待引导、分离消息和子边均做字段等价检查。表中测量范围是数据库查询到 JS 行映射；序列化大小只描述应用层数据量。小消息没有稳定加速，大消息的收益主要来自少搬运、少解析。整次发消息、磁盘冷读以及 Windows 实机延迟需要另外测量。

## 二、伙伴 ZIP 导入和覆盖报告应使用同一条相对路径

解包时，导入器先识别 `backup/` 这样的外层目录，再用剥掉前缀的路径读取正文。随后统计覆盖率时又遍历原始文件名。`classifySource()` 只识别从 `agents/` 起始的路径，于是正文成功导入，报告却称扫描了零份记录。[入口和两个路径处理位置](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/companion/archive.ts#L545) · [覆盖指标的生成处](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/companion/archive.ts#L450)

| 同一夹具，调用真实 `readArchive()` | 会话资料扫描数 | 已提取消息 / 可检索历史文件 | 轨迹 / 已删除会话计数 | 未覆盖来源 |
|---|---:|---:|---:|---:|
| 普通目录 | 1 | 1 / 1 | 1 / 1 | 2 |
| ZIP 根目录直接放资料 | 1 | 1 / 1 | 1 / 1 | 2 |
| 同一份 ZIP 多一层 `backup/` | **0** | **1 / 1** | **0 / 0** | **0** |

三组的个人资料摘要、历史摘要、导入文件名和内容哈希均相同。建议在确定归档根以后，用同一份相对路径完成分类与条目收集，先统计再过滤掉无需导入的轨迹和删除记录，同时排除选定根以外的条目。保留文件名检查、读取上限和 CRC 校验。zip.js 2.25.1 还兼容现有的 `checkSignature`，上游已经将它标为弃用，修此处时可以改成 `checkCrc32: true`。这个参数改名本身没有测速收益。[zip.js 选项说明](https://gildas-lormeau.github.io/zip.js/api/interfaces/EntryGetDataOptions.html)

## 三、两张会话锁表需要能释放闲置条目

`queueLocks` 和 `appendLocks` 在同一个 Session 服务层持有，都是按会话 ID 永久缓存信号量。锁用完以后字典仍持有 ID 和信号量，直到这层服务释放。某些队列操作持有 queue 锁时还需要进入同会话的 append 锁，因此两张表必须有独立的互斥域。[队列锁](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.ts#L681) · [嵌套拿锁](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.ts#L922) · [追加锁](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/session.ts#L1294)

仓库已有两个可用实现。编辑文件时用引用计数，等待者和持有者全部释放才删键。存储层则已在用 Effect 的 `RcMap` 与局部 scope。建议优先复用文件锁的引用计数模式，在会话服务保留两组实例；文件路径规范化仍归文件编辑入口。单纯在解锁时直接 `delete` 会让第三个调用与原先还在排队的调用拿到两把不同的锁。[现有引用计数锁](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/tool/edit.ts#L38) · [现有 RcMap 用法](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/storage/storage.ts#L224) · [Effect RcMap](https://effect.website/docs/v4/api/effect/RcMap)

用同款 Map 依次处理 2,000 个不同 ID，结束后每个经过该表的 ID 仍占一项。`RcMap` 原型收回至 0 项，并验证同键串行、异键可继续、等待者取消以及 queue → append 嵌套。另测 Bun 上空临界区，每批 600 次，预热 5 批并轮换顺序取 20 批中位数。永久 Map 为 0.29 µs/次，引用计数为 0.78 µs，`RcMap` 为 2.89 µs。这里的目标是减轻常驻内存负担；实际消息吞吐不能用这个微基准推算。

## 四、Drizzle 官方驱动已覆盖查询，但事务契约有差异

私有工作区包 `effect-drizzle-sqlite` 有 20 个生产文件、3,242 行，其中 `src/sqlite-core/effect/` 的 11 个文件占 2,407 行，包含查询构造器、会话基类和迁移代码。上游从 rc.4 提供 Bun、Node 等 Effect SQLite 驱动。本次从锁定安装的 rc.5 解析到 `drizzle-orm/sqlite-core/effect`、`drizzle-orm/effect-sqlite-bun` 和 `drizzle-orm/effect-sqlite-node`。主服务生产入口实际使用同步的 Bun/Node Drizzle 驱动，仓内没有查到其他包对这份私有适配包的生产导入。这里主要有维护收益。[本地适配契约](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/specs/storage/effect-sqlite-package.md) · [Bun 生产入口](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/storage/db.bun.ts) · [Node 生产入口](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/storage/db.node.ts) · [Drizzle rc.4](https://orm.drizzle.team/docs/latest-releases/drizzle-orm-v1rc4)

在隔离目录使用相同的 Bun、Effect SQLite 连接层、锁定依赖和原测试文件，分别接本地实现与官方 Bun 驱动。只替换测试导入的驱动工厂和迁移入口，未改断言。两套均通过 6/6，覆盖查询、提交、回滚、显式回滚、RETURNING 和迁移幂等。10 月交接文档所记的三项旧失败，在本次版本已不复现。

| 第一个连接已入事务、尚未写入时，第二个连接尝试 `BEGIN IMMEDIATE` | 本地适配 | 官方 Bun 驱动配当前 Effect SQLite 客户端 |
|---|---|---|
| 默认事务 | 可拿写锁 | `SQLITE_BUSY` |
| 显式 `deferred` | 可拿写锁 | 运行时传入额外参数仍为 `SQLITE_BUSY` |
| `immediate` | `SQLITE_BUSY` | `SQLITE_BUSY` |

官方 rc.5 已移除该事务配置参数。用仓库依赖做 TS 探针，官方 `transaction(fn, { behavior: "deferred" })` 报 TS2554。本地适配按调用指定 BEGIN 模式，接收通用 Effect `SqlClient`，官方驱动要求具体平台的 `SqliteClient`。**维护优先级是先尝试复用官方查询构造器，保留本地的通用连接和事务职责。** 2,407 行是可对照的范围，实际能删多少取决于类型导出、保存点、锁语义和迁移契约的回归。主服务的提交后通知和嵌套事务也有独立语义，本次没有理由迁移主库。[本地 BEGIN 行为](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/effect-drizzle-sqlite/src/effect-sqlite/session.ts#L144) · [主服务事务和提交后通知](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/storage/db.ts#L149) · [Drizzle rc.5 发布说明](https://orm.drizzle.team/docs/latest-releases/drizzle-orm-v1rc5)

## 五、Bun.Image 在缩略图上有收益，先限定调用范围

文件预览和工具附件的缩略图共用 `thumbnail()`。大张静态图片会走 Photon/WASM 的解码、缩放和编码。把 Bun 1.4.5 自带的 `Bun.Image` 只用于这一步，就能用一条 resize → WebP 管线覆盖常见操作。[缩略图](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/image/thumbnail.ts#L8) · [文件读取入口](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/file/index.ts#L552) · [附件读取入口](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/server/routes/instance/httpapi/handlers/session.ts#L371) · [Bun Image](https://bun.com/docs/runtime/image)

| 输入，均为 2,964 × 488 | 现有缩略图 p50 / p95 | Bun.Image 候选 p50 / p95 | WebP 结果，现有 → 候选 |
|---|---:|---:|---:|
| 仓库 PNG 夹具 | 26.74 / 30.51 ms | 16.53 / 24.61 ms | 6,234 → 8,292 B |
| 同源预先编码的 JPEG | 40.31 / 41.47 ms | 11.21 / 13.47 ms | 6,402 → 8,550 B |

同机交错测量 12 轮，另预热 3 轮。两种实现均输出 320 × 52、低于 96 KiB 的 WebP。候选使用相同取整尺寸、线性滤镜、无损 WebP、项目像素上限与 `autoOrient: false`。这组结果编码后约大三分之一；本次核验了格式、尺寸和字节上限，尚未逐像素或目视评估画质。

项目已升 Bun 1.4.5，但 `@types/bun` 仍钉 1.3.13，本次直接引用 `Bun.Image` 实测报 TS2339。建议先对齐类型，再限于 Bun 端静态缩略图试用；保留 Node 路径、小图透传、原有动画判定、像素上限和超出字节预算时的 JPEG 回退。Windows、透明边缘与带 EXIF 方向的素材是下一步验收对象。生成图片的最终透明度验证和原图交付有不同契约。[类型版本](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/package.json#L47) · [生成图最终校验](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/image/generated.ts#L72) · [Bun 图像构造选项](https://bun.com/reference/globals/bun/Image/ConstructorOptions)

## 本轮保留的写法

- **会话历史与目录的缓存版本读取。** 两处都读 `PRAGMA data_version`，用途是在同一连接上发现外部提交。双连接实验中，复用 prepared statement 也能发现外部写入，但单次中位数只从 2.10 → 0.69 µs（Bun）、2.38 → 1.40 µs（Node）。先保留前后两次检查；为省这点时间引入通用语句缓存收益很小。[历史缓存](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/history-parts.ts#L55) · [目录缓存](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/session/outline.ts#L244) · [SQLite data_version](https://www.sqlite.org/pragma.html#pragma_data_version)
- **会话资料的 JSONL 逐行导入。** 当前实现记录原始物理行号，坏行后能继续，会重置发言归属，并分批让出事件循环。Bun 的 `JSONL.parseChunk()` 遇错给出此前的值和错误位置。直接换成一次批量解析会改变坏行之后的处理；没有这条冷路径的瓶颈证据。[当前逐行语义](https://github.com/JiaHuiRed/RedSpace/blob/2c368db69034eeca90f64486b8988b86bc10ed6e/packages/redspace/src/companion/transcript.ts#L95) · [Bun JSONL](https://bun.sh/docs/runtime/jsonl)
- **已迁移的交互依赖。** 本批 OpenTUI 0.5.7 → 0.9.17 影响终端显示，差异查看器已使用渲染器动画帧。Shiki 3.20.0 → 4.6.0、@pierre/diffs 1.1.0-beta.18 → 1.7.2 的主要调用在共享 UI，Electron 44.9.3 → 44.12.1 属于桌面壳。后端直接相关的是 Bun 1.3.14 → 1.4.5 与 zip.js 2.7.62 → 2.25.1。Effect 4.0.5、Drizzle rc.5 是 10 月批次，AI SDK 7.0.93 是 9 月批次，12 月锁文件刷新并不等于这些库重新升版。[12 月依赖升级](https://github.com/JiaHuiRed/RedSpace/commit/9e45922112094c07f72adbc6129e28994d0b4f9f) · [OpenTUI 迁移](https://github.com/JiaHuiRed/RedSpace/commit/606dae35362cd08700719d2a3fef92c6d71cd339) · [渲染器动画帧](https://github.com/JiaHuiRed/RedSpace/commit/00ce34d36afd92752e017f1f248574f129c23ada) · [Effect 与 Drizzle](https://github.com/JiaHuiRed/RedSpace/commit/0edd8e5447635b171644a7e02f85f57637f0fd37) · [AI SDK](https://github.com/JiaHuiRed/RedSpace/commit/1390135460cfc03b044b1aa24ad9ebff4a569c48)

## 范围与验证

结构统计取 Git 中三个快照的生产 `.ts`、`.tsx` 物理行，含注释与空行，排除测试、夹具、声明文件。核心服务另外排除 `cli/`，避免把终端组件计入后端趋势。改动次数按快照区间内触及该文件的非合并提交计数。实验在 Linux、热缓存、合成数据或仓库自带夹具上运行；数据库和图像基准均按轮交换执行顺序。各项数字仅适用于标明的路径和输入。复审在上述基线上进行，文中的优化建议保留为后续实现项。
