# RedSpace 1.4.0 的依赖升级顺序

状态: proposed

## 范围

2026-12-28 对照根目录和 `packages/{redspace,core,llm,app,ui,desktop,sdk/js,plugin}` 的清单及 `bun.lock`，按包名核对 202 个外部直接依赖和开发依赖。排除工作区引用和 `@types/*`，版本来自 [npm registry](https://registry.npmjs.org/) 的 `latest` 标签，表中只列稳定目标。一个工作区里的多版本按实际引用区分。Git 固定提交和预发布版单独看。前两批已在 dev 落地，其余按 1.4.0 的版本列出。

## 第一批已完成

| 依赖 | 1.4.0 → dev |
| --- | --- |
| [ai](https://github.com/vercel/ai/releases) | 7.0.93 → 7.1.20 |
| [@ai-sdk/openai](https://www.npmjs.com/package/@ai-sdk/openai) | 4.0.59 → 4.0.144 |
| `@ai-sdk/provider` | 4.0.10 → 4.0.43 |
| `@ai-sdk/provider-utils` | 5.0.36 → 5.0.99 |
| `@ai-sdk/anthropic` | 4.0.49 → 4.0.128 |

根目录 `bunfig.toml` 要求发布满 72 小时。12 月 27 日发布的 `ai` 7.1.21、OpenAI 4.0.145、Anthropic 4.0.129 尚未满足条件。

### 为什么工具搜索也要跟着升

先前用 TypeScript 的 `paths` 试编译，只升 OpenAI 有 11 条诊断，四个包一起替换后只剩流事件的穷尽检查。按锁文件实际安装才暴露出第二处冲突。Anthropic 4.0.49 的 BM25 工具使用 `provider-utils` 5.0.36，和 5.0.99 的 Schema 类型标记不兼容。4.0.128 与 OpenAI、ai 共用 5.0.99，保留了两家的原生工具搜索，无需全局覆盖其他适配器的依赖。

`ping` 和 `steering-message` 不计入模型回复。`reset-step` 撤回当前步骤的正文、推理、待补全的工具参数和估算用量。已结算的步骤保留，已派发工具时停止重放。Codex 压缩只接收重放后完整结束的检查点。

## 第二批已完成

Effect、`@effect/platform-node`、`@effect/platform-node-shared`、`@effect/opentelemetry` 和 `@effect/sql-sqlite-bun` 从 4.0.5 同步到 4.2.2。根目录的 overrides 同步锁定，Node 环境沿用项目 CI 的 24 系列。

- 子进程适配器保留 Windows 进程树清理，支持数字文件描述符、脱敏参数和信号退出状态。RedSpace 的目录项类型仍使用小写名称。
- 追踪适配器要求 OpenTelemetry 3。统一 API 1.10.0，追踪 SDK 3.2.0，HTTP 导出器 0.303.0。用本地接收器验证了日志和追踪导出，同时检查文件探针脱敏。
- 复核会话中断、工具并发、重试、压缩和 SQLite 事务。OpenAPI 生成物无变化。

## 后续建议

| 顺序 | 依赖 | 仓库版本 → 稳定目标 | 理由和验收范围 |
| --- | --- | --- | --- |
| 3 | [Electron](https://releases.electronjs.org/release/v45.8.2) 与构建工具 | Electron 44.12.1 → 45.8.2，electron-vite 5.0.0 → 6.0.0，Vite 根目录 8.3.6、GUI 7.3.7 → 8.4.6 | 分别验证运行时和构建链。先测桌面启动、代理、预加载与打包，然后统一 Vite。electron-builder 26.18.0 已对齐。 |
| 4 | 同主版本的供应商包 | `@ai-sdk/google` 4.0.64 → 4.0.149，`@ai-sdk/openai-compatible` 3.0.44 → 3.0.112 | 对齐共享类型后，按使用频率升级。保留多轮工具调用、缓存读和用量映射的请求样本。 |

## 单独迁移或暂缓

| 依赖 | 仓库版本 → 稳定目标 | 建议 |
| --- | --- | --- |
| [ACP SDK](https://github.com/agentclientprotocol/typescript-sdk/releases/tag/v2.16.1) | 0.21.0 → 2.16.1 | 8 个生产源码文件直接导入该包。试编译有 57 条诊断，其中源码 13 条、测试 44 条。先迁移 `AgentSideConnection`、`Agent` 及稳定和实验协议入口，再用编辑器验证会话恢复、分叉和换模。 |
| [Solid](https://docs.solidjs.com/migration/from-solid-1/) | 核心包和插件 1.9.14、GUI 1.9.17 → 2.0.6。Router 0.15.4 → 2.0.1，Kobalte 0.13.13 → 2.1.2 | App、UI 和桌面源码中有 145 个文件直接从旧的 web 或 store 入口导入。连同渲染器、JSX 和组件库一起迁移，先选会话列表和流式消息验证更新时序。 |
| 其他供应商适配器 | xAI 4.0.54 → 5.0.70，Perplexity 4.0.39 → 5.0.55，OpenRouter 2.8.1 → 3.1.0 | 按供应商分开升级，验证工具参数、推理字段和响应格式。 |
| 网络、解析、发布 | Undici 7.29.0 → 8.14.1，htmlparser2 8.0.2 → 12.0.0，Sentry Vite 插件 4.6.0 → 11.29.0 | 分开验证代理与取消、网页抽取与 RCI 符号、构建产物和源码映射。 |
| OpenAPI 客户端生成 | `@hey-api/openapi-ts` 0.90.10 → 0.99.0 | 仓库有针对 0.90.10 的补丁。先确认上游是否已覆盖，比较生成物及 API 漂移检查结果。 |

MCP SDK 1.32.1 → 1.32.3 可随常规维护升级。Drizzle ORM 和 Kit 已用 1.0.0-rc.5，npm 默认稳定标签仍是旧版 0.x，保留当前版本。Zod 4.6.7 已对齐。
