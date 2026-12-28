# search_tools 按会话启用工具

状态为 implemented。2026-12-28 随同行 V2 更新。

## 日常和工作区

秋秋可以边聊天边看电脑、翻旧事、看左边的工作进展。工作区经常要定位源码、编辑、验收和委派。让高频动作直接可用，省下查找工具的往返。低频工具在需要时才将完整说明和参数放入模型上下文。选择依据是会话归属，切换侧聊焦点或聊天话题只更新当轮信息。

| 位置 | 常用工具 | 按需启用 |
| --- | --- | --- |
| 日常首页与秋秋侧聊 | 环境与 CPU、Shell、日常档案和记忆、会话回顾、工作区巡视、文件读写、图片和网页读取 | Git、代码检索三件套、委派与进度、待办读写、WebQA、fff |
| 工作区 | Shell、文件读写、代码检索、Git、委派与进度、待办、WebQA | 环境概览、会话查询、项目笔记历史 |
| 两边共用 | 技能、提问、工具发现、已配置的网络搜索、启用原生压缩后的本会话回读 | 片段读取、结构化搜索、配置开放的 LSP 与参考仓库工具、文档转换、外部记忆、进程管理 |

未绑定伙伴的会话与子任务沿用各自的身份和能力范围。读写按模型选择 edit/write 或 apply_patch。桌面操作仍走现有的设备与授权流程。上表列出分工，最终以当前注册表、权限和模型配置为准。

## 查找和启用

订阅、兼容网关和启用 `run_code` 的会话使用两个固定入口。

- 知道 ID 就调用 `search_tools({"enable":"code_refs"})`。工具结果给出对应组的名称、说明和参数。比如读取工作区环境时，先用 `search_tools({"enable":"env"})` 获取说明，随后调用 `call_tool({"name":"env","arguments":{}})`。已发现的工具可以直接复用。
- 用 `{"query":"subagent_type"}` 搜名称、说明或一级参数，传 `{}` 浏览。内置工具最多 16 项，每条摘要 120 字符。MCP 最多 12 项、共 4 KiB。精确 ID 优先。参数说明每页最多 8,192 个 UTF-16 代码单元，按返回的 `offset` 续读。
- `search_tools` 的名单预算 512 字节，内置工具优先。管道与伪终端分组，分别列出 start_process 和 pty_spawn。WebQA 交互与截图同组。服务、模型或用户显式指定常驻的工具保留直接入口。关闭发现入口时，按位置分配的工具直接注册，旧版默认隐藏项沿用原配置。
- [调用分发](../../../../packages/redspace/src/session/tool-discovery.ts)把原始参数交给目标工具，沿用它的校验、权限、钩子和结果处理。界面和执行记录显示目标名称与参数，模型回放还原 `call_tool` 的封装。

直连 [OpenAI Responses](https://developers.openai.com/api/docs/guides/tools-tool-search) 和 [Claude Messages](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool) 时，[请求组装](../../../../packages/redspace/src/session/llm/tool-search.ts)按服务、SDK、地址和模型选择原生搜索。此路径始终发送同一组声明，给低频函数设置 `deferLoading`。服务端返回搜索结果后，模型按函数原名调用。回放保留结构化搜索结果以及调用、结果的先后顺序。

## 前缀与恢复

旧版 `3178611` 将新定义放到工具表末尾。该位置仍在历史消息前，改变这里会缩短可复用的公共前缀。现版按会话位置和配置排列常驻声明，启用工具只在对话尾部增加调用和结果。读图提示按可用的委派能力生成。首次加载带来参数说明及模型往返的开销，后续可以直接调用。

[工具注册表](../../../../packages/redspace/src/tool/registry.ts)按 sessionID 保存成功启用的 ID，重启时读取该会话已完成的 `search_tools` 分片中 `state.metadata.activated` 和 `state.metadata.enable`。分叉会话沿用复制的记录。每次调用使用当前可用的定义与权限。换模型、修改授权、改变服务连接或升级工具定义时，前缀可能随配置变化。原生搜索使用供应商的结果格式。

## 同配置对照

Linux 本地 OpenAI 兼容采集端，RedMind、测试伙伴和工作区，WebQA 1.4.0 与原生压缩。每种编辑方式分别新建日常和工作会话，连发两条普通消息。工具数按出站 `tools` 数组统计，token 取上下文面板 `Token.estimateReporting` 估算，仅计工具定义。原版为 `50f3a5b`，追加版为 `3178611`。

| 会话与编辑方式 | 原版 → 现版工具数 | 原版 token | 追加版首轮 token | 现版固定 token | 相对原版降幅 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 秋秋 edit/write | 30 → 20 | 10,434 | 4,668 | 4,772 | 54.3% |
| 工作区 edit/write | 28 → 25 | 9,137 | 6,211 | 6,315 | 30.9% |
| 秋秋 apply_patch | 29 → 19 | 9,932 | 4,485 | 4,589 | 53.8% |
| 工作区 apply_patch | 27 → 24 | 8,635 | 6,028 | 6,132 | 29.0% |

相比追加版，两个固定入口合计多 104 个估算 token。工作区 bash 从 946 降到 554，task 从 776 降到 518，WebQA 交互从 745 降到 631。秋秋 companion_memory 从 782 降到 422。保留 PowerShell 版本差异、后台任务回执、编辑缩进与 TAG 重试、分页单位、记忆原话和来源等容易用错的说明。

采集端按脚本返回调用，RedSpace 实际执行。逐次比较启用前后的完整工具表、系统说明和已有消息，追加版 0/10 一致，现版 10/10 一致。现版为秋秋和工作区分别加入 120 万字符历史，核对了 43 组请求。26 次调用涵盖 CPU 采样、记忆、巡视、代码定位、WebQA、文件读写、会话及项目笔记。另接入进程服务，双方均可分别启用 6 项管道操作、7 项伪终端操作，逐项关闭仍生效。

重启回放验证加载 env 后可以直接调用。两套官方 SDK 的离线回放均完成搜索、执行 env、再次发送结构化结果。Claude 随消息移动的 `cache_control` 标记单独处理。上述数据衡量出站内容与执行链。线上命中率取供应商返回的缓存用量，工具首选准确率需由模型自由选取工具后统计。

## 初版问题与取舍

## 问题

`GATED_TOOLS`（`tool/registry.ts`）把零调用低频工具默认从模型工具表剔除，省固定前缀 token；但恢复只有一条路——用户改配置 `provider.<id>.models.<id>.tools.<id>=true`。模型在会话中无法自助：常驻的 `search_tools` 能搜到 gated 工具的名字，却调不了，只会诱导模型走弯路。

外部参照：dsh-ops（`E:\AI\dsh-ops`，DeepSeek Harness 插件）的 discovery 组件用 `ops_discover_tools` 做渐进式工具披露——常驻只留 read/discover 两个入口（242 tokens），15 个高级工具 schema 按需激活、下一供应商请求生效。其宿主 API（`ctx.tools.register`、pre-step 提示重组）与 RedCode 的 Effect registry 不同，整包不可移植。

初版只对 `GATED_TOOLS` 开放激活，2026-12-28 起目录同时覆盖按位置分配的内置工具和已连接的 MCP。预览式调用沿用注册表视图，实际模型请求使用当前会话的目录。

## 备选与否决

- **独立 `discover_tools` 工具**：否决——与 `search_tools` 职责重叠，多占一份常驻 schema token。
- **插件实现**：否决——RedCode 插件 `tool.definition` hook 只能改 description/parameters，不能增删工具表成员；渐进披露必须动 registry。
- **从请求内存消息恢复**：否决——`SessionTools.resolve` 输入可能已压缩，不能作为持久激活事实来源。
- **revert 时主动失效、TTL 或后台清理**：不做——激活只放宽工具可见性，权限 deny 与配置显式 `false` 仍优先；revert 后缓存最多残留一个可用工具的可见性，执行时仍受权限 deny 校验约束。会话删除后只遗留该实例缓存中的少量字符串，不引入额外清理机制。

激活缓存的作用域为注册表实例。启用后的可见性持续到会话结束，模型显式关闭和权限限制始终生效。

## 验证

`test/tool/registry.test.ts` 覆盖会话隔离、持久 part 懒恢复、`activated: false` 不恢复、无 sessionID 隐藏、显式关闭与 permission deny 优先，以及原有搜索/拒绝路径。`bun run test test/tool/registry.test.ts --timeout 30000`：39 pass / 0 fail。`bun run typecheck`：tsgo 崩溃后自动回退 TypeScript 5.9.3，零错误。

同一套件中，`test/session/prompt.test.ts` 检查日常首轮能力，`test/session/prompt-pin-restart.test.ts` 在启用 env 后重启服务，核对请求前缀并调用 env。`test/tool/companion-memory.test.ts` 覆盖带文件变更摘要的工作区原话。

## 扩展到 MCP 和短调查

内置 gated 工具继续用上面的持久激活集合。外部工具可能随连接、子任务能力和当前用户开关改变，`session/tools.ts` 在每次构造请求时建立 `McpCatalog`。只索引授权且可执行的工具，丢弃与当前工具表冲突的名称。目录按次保存检索字段、参数和分组，执行句柄只在本次请求内有效。

- [MCP 目录](../../../../packages/redspace/src/tool/mcp-catalog.ts)按角色划分已知服务。其他服务按名称稳定排序，list/search/read/get 优先。前八项常驻，余项合计达到 2 KiB 时按需发送。计算时先划定集合，再应用会话启用记录，避免每启用一项就挪动门槛。模型显式开启的工具单独保留。
- 搜索支持名称、说明和一级参数名。MCP 增量最多 12 项、4 KiB。`enable` 返回当前分组的说明和参数。后续调用经过原工具的钩子、授权和审计。
- 只有原件已保存、已有截断的单个成功 JSON 页才考虑预览，保留行数、最多五项、分页信息和原件路径。只使用不超过 4 KiB 且短于现有输出的预览。附件、异常、未识别的元数据、大整数和程序嵌套调用沿用原路径。
- `explore` 接到 `FIND quick` 等快速定位任务时，回传上限为 8 KiB。普通调查仍为 32 KiB。超长时保留首尾和完整结果的子会话标识。

早期独立实验使用另一套配置。40 个构造的 MCP 定义中，按参数查找首位命中 40/40。以 o200k_base 对紧凑 JSON 计数，初次工具表从 10,762 降到 2,154，启用一项后为 2,423。另有一次搜索及启用的参数与简短结果合计 61，未计消息封装与额外轮次。真实首个结果时延取决于是否需要发现、服务和模型往返。排查可查看 `mcp.catalog` 的目录字节数、延迟项数和所省定义字节。
