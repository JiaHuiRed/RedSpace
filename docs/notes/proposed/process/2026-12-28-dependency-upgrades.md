# RedSpace 1.4.0 的依赖升级顺序

状态: proposed

## 范围

2026-12-28 对照根目录和 `packages/{redspace,core,llm,app,ui,desktop,sdk/js,plugin}` 的清单及 `bun.lock`，按包名核对 202 个外部直接依赖和开发依赖。排除工作区引用和 `@types/*`，版本来自 [npm registry](https://registry.npmjs.org/) 的 `latest` 标签，表中只列稳定目标。一个工作区里的多版本按实际引用区分。Git 固定提交和预发布版单独看。以下提议不改变 1.4.0 的依赖锁定。

## 优先升级

| 顺序 | 依赖 | 仓库版本 → 稳定目标 | 理由和验收范围 |
| --- | --- | --- | --- |
| 1 | [AI SDK](https://github.com/vercel/ai/releases) 与 [OpenAI 适配器](https://www.npmjs.com/package/@ai-sdk/openai) | `ai` 7.0.93 → 7.1.21，`@ai-sdk/openai` 4.0.59 → 4.0.145，`@ai-sdk/provider` 4.0.10 → 4.0.43，`@ai-sdk/provider-utils` 5.0.36 → 5.0.99 | 同步更新根目录 catalog、core 和 redspace。补齐流事件映射，复核工具调用、压缩回放和重试记账。当前版本已支持显式压缩。 |
| 2 | [Effect](https://www.npmjs.com/package/effect) | 4.0.5 → 4.2.2 | `effect`、`@effect/platform-node`、`platform-node-shared`、`opentelemetry`、`sql-sqlite-bun` 同批处理，包括 overrides。检查会话取消、流收尾、SQLite 事务和 Bun 运行。 |
| 3 | [Electron](https://releases.electronjs.org/release/v45.8.2) 与构建工具 | Electron 44.12.1 → 45.8.2，electron-vite 5.0.0 → 6.0.0，Vite 根目录 8.3.6、GUI 7.3.7 → 8.4.6 | 分别验证运行时和构建链。先测桌面启动、代理、预加载与打包，然后统一 Vite。electron-builder 26.18.0 已对齐。 |
| 4 | 同主版本的供应商包 | `@ai-sdk/anthropic` 4.0.49 → 4.0.129，`google` 4.0.64 → 4.0.149，`openai-compatible` 3.0.44 → 3.0.112 | 对齐共享类型后，按使用频率升级。保留多轮工具调用、缓存读和用量映射的请求样本。 |

### 为什么 AI SDK 要一起升

在独立目录安装目标版本，用 TypeScript 5.9.3 的 `paths` 指向目标声明，对 `packages/redspace` 做 `--noEmit` 试编译。当前锁定版通过。这里统计的是编译诊断，包含测试文件，数量不代表独立故障数。正式升级仍需由 Bun 重新解析整套依赖。

| 试验 | 结果 |
| --- | --- |
| 只替换 OpenAI 适配器 | 11 条诊断。新旧 provider 对模型元数据及 JSON 类型的定义不兼容。显式压缩与回放的本地协议样例仍能运行。 |
| 同时替换上表第 1 组的四个包 | 只剩 `src/session/llm/ai-sdk.ts` 的 1 条穷尽检查错误。新增 `ping`、`steering-message`、`reset-step`，需分别处理保活、插话和步骤重置，避免重复记账或保留已撤销的输出。 |
| 再加入 ACP 2.16.1 | 新增 57 条 ACP 相关诊断，其中源码 13 条、测试 44 条。连接构造、分叉、模型切换及用量类型需要迁移。 |

## 单独迁移或暂缓

| 依赖 | 仓库版本 → 稳定目标 | 建议 |
| --- | --- | --- |
| [ACP SDK](https://github.com/agentclientprotocol/typescript-sdk/releases/tag/v2.16.1) | 0.21.0 → 2.16.1 | 8 个生产源码文件直接导入该包。先迁移 `AgentSideConnection`、`Agent` 及稳定和实验协议入口，再用编辑器验证会话恢复、分叉和换模。 |
| [Solid](https://docs.solidjs.com/migration/from-solid-1/) | 核心包和插件 1.9.14、GUI 1.9.17 → 2.0.6。Router 0.15.4 → 2.0.1，Kobalte 0.13.13 → 2.1.2 | App、UI 和桌面源码中有 145 个文件直接从旧的 web 或 store 入口导入。连同渲染器、JSX 和组件库一起迁移，先选会话列表和流式消息验证更新时序。 |
| 其他供应商适配器 | xAI 4.0.54 → 5.0.70，Perplexity 4.0.39 → 5.0.55，OpenRouter 2.8.1 → 3.1.0 | 按供应商分开升级，验证工具参数、推理字段和响应格式。 |
| 网络、解析、发布 | Undici 7.29.0 → 8.14.1，htmlparser2 8.0.2 → 12.0.0，Sentry Vite 插件 4.6.0 → 11.29.0 | 分开验证代理与取消、网页抽取与 RCI 符号、构建产物和源码映射。 |
| OpenAPI 客户端生成 | `@hey-api/openapi-ts` 0.90.10 → 0.99.0 | 仓库有针对 0.90.10 的补丁。先确认上游是否已覆盖，比较生成物及 API 漂移检查结果。 |

MCP SDK 1.32.1 → 1.32.3 可随常规维护升级。Drizzle ORM 和 Kit 已用 1.0.0-rc.5，npm 默认稳定标签仍是旧版 0.x，保留当前版本。Zod 4.6.7 已对齐。
