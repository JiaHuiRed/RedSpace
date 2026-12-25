# MCP 真懒启动与工具目录稳定化：从 codex 195 commits 借的两个设计

状态：implemented（方案 A 已落地 261111；方案 B 未开始）

日期：2026-11-11
来源：`E:\AI\codex`（HEAD `5228d94a27`）2026-11-06..11-11 的 195 个 commit

## 问题

2026-11-11 前 30 天的 `redcode.db` 样本覆盖 409 个活跃会话。各 MCP 的用量极不均衡：

| MCP | 30 天调用 | 覆盖会话 | 备注 |
| --- | --- | --- | --- |
| jcodemunch | ~2,220 | 296 | 主力 |
| fff | 2,033 | 110 | 主力 |
| webqa | 1,688 | 60 | 前端调试刚需 |
| mcp-process-mgmt | 725 | 51 | 长驻进程刚需 |
| indexgraph | 83 | 22 | 单文件 HTML 专用 |
| web-search | 67 | — | 低频 |
| markitdown | 6 | — | 极低频 |
| su-prememory | 3 | — | 极低频 |
| chrome-devtools | 0（末次 08-12） | 0 | 已闲置 |

后三个（markitdown / su-prememory / chrome-devtools）合计 30 天 9 次调用，但**每次启动仍然 spawn 进程并握手**。chrome-devtools 挂了两个月零调用，纯粹是启动开销。

原先 `connectAll` 只给启动留 1.5 秒宽限期，超出的后台继续连。这样能缩短首屏等待，却没有减少进程、握手和重试。

## codex 的做法

### 1. `mcp_lazy_stdio_startup`（commit `af9a98b074`，#60039）

> Regular chats start MCP servers eagerly even when cached tool definitions are available and the servers go unused. Allow those chats to use the cached catalog and defer eligible stdio servers until first use.

实现上的三个约束值得抄：

- **分级**：只对 `startup_readiness = "catalog"` 的服务器允许 defer；需要 live 启动连接的保持 eager。显式 reconnect 永远 eager。
- **缓存目录先用**：deferred 服务器的工具定义从缓存直接进工具表，模型看不到"少了一组工具"。
- **状态可见**：启动摘要排除 dormant 服务器，TUI 让它们在后续轮次独立上报"我启动了"，避免用户以为服务器挂了。

配套两条（#60038 / #60037）：缓存调用准备失败时**要报错而不是静默**；延迟启动不能破坏 MCP 的共享发现。

### 2. 工具目录作为增量 world state（commit `55897425e8` / `2bc8e7f545` / `60163` 等）

`codex-rs/core/src/context/world_state/top_level_tools.rs` 头注释：

> Diffs the one-level Responses Lite catalog: namespaces of callable tools and built-ins. Missing state starts a fresh catalog; this section does not migrate legacy history. One developer notice precedes each incremental namespace batch; catalog hashes are unchanged. Whole namespace removals subsume their members in the removal notice.

即：工具目录不再每轮全量重发，而是作为历史里的状态段做 diff（新增发 developer notice、变更发完整替换、删除发通知，删整个 namespace 时成员并入一条）。`exec` 不可用时保留 entry hash，恢复后对齐。测试里专门断言 "incremental requests preserve input prefixes"。

## 决策

### A. 按需连接

[连接实现](../../../../packages/redspace/src/mcp/index.ts)复用已有的磁盘工具目录。原来缓存工具只能等后台连接；若只跳过启动而不改首次调用，等待就会超时。

- `startup` 默认 `eager`。只有显式配置 `lazy`、类型为 `local`、工具目录缓存有效且非空时，`shouldDeferStartup` 才保留快照，`connectAll` 标为 `deferred` 并跳过创建。冷启动缺缓存仍要连接取清单。
- [本地目录键](../../../../packages/redspace/src/mcp/catalog.ts)区分服务名、命令、工作目录和配置的环境变量。像 RedGD 这样目标项目固定的服务，应在本机配置把 `cwd` 固定到目标项目，避免每开一个无关目录都重新扫描。工作区相关的服务仍按目录隔离。
- `tools()` 使用快照构造工具，仍检查启用状态和工具名单。首次调用时，`serverWaitConnected` 触发 `connect()`，复用创建锁并有界等待。`deferred` 不是连接失败，也不同于手动断开的 `disabled`。
- 连上后与普通工具共用 `mcpToolExecute`。是否[重试](../../../../packages/redspace/src/mcp/retry.ts)看重试模式、本地是否确认未发送，以及工具是否声明只读或幂等。不能凭 `unknown tool` 等远端文字断定可以重放。

### B. 工具目录冻结（未实施）

首轮冻结整份工具表会让本会话看不到后来增加的工具。只有实际请求仍频繁因工具表变化丢失缓存，才值得重新评估。现有[按需发送工具定义](../feature/2026-10-26-search-tools-gated-activation.md#扩展到-mcp-和短调查)控制模型能看到什么，与服务何时启动是两件事。

## 备选与否决理由

- **Responses-style 增量 tool 声明**：否决——wire 层在供应商手里，OpenAI 的 `incremental_tools` 不是 Chat Completions 的公开字段，我们无法表达"这次只改 namespace B"。
- **默认 lazy**：否决——高频服务会把启动延迟转嫁给首次调用，按服务器显式选择更合适。
- **用 pin 里的工具表完全替代 live defs**：否决——服务器升级删了工具后，模型会一直调用不存在的工具；只能作为"启动窗口内的临时"存在。

## 后果

- 有效缓存能省掉未用服务的启动开销，代价是首次调用等待连接，过期工具名也可能导致调用失败。等待上限取决于生效的超时配置。
- `MCP startup exceeded its budget` 说明创建超时。先区分冷启动取清单和首次调用触发的连接，不能凭这条日志判断懒启动失效。
- 若 `timeout` 大于 60 秒却在约一分钟报 `-32001`，检查 `Client.connect` 的第二个参数。传输层外部计时器不能覆盖 SDK 自己给 `initialize` 设的 60 秒默认值，二者须使用同一配置。

## 落地记录（261111）

[生命周期回归](../../../../packages/redspace/test/mcp/lifecycle.test.ts)覆盖有缓存不启动、无缓存立即连接和首次调用触发创建。真机对照需固定项目和配置，分别量冷启动、暖启动及首次调用的进程数和延迟；不能把原样本的预期进程数当作实测。
