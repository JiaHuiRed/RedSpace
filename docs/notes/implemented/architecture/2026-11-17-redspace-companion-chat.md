# RedSpace 第一阶段：两种产品模式，共享个人档案接续

状态：implemented

## 问题

Soul 定义会话身份，工程记忆维护开发经验，个人档案保存伙伴的经历和日记。把个人 MEMORY 直接拼进 Soul 会混淆两者的生命周期，也受 Soul 文件 16 KiB 上限限制。用户希望在 TUI 和 GUI 里都能和同一位伙伴续聊，同时保留 Code 的工作方式。

## 决策

### 1. 产品模式属于会话，UI 只导航

`Session` 用 `mode` 和 `companionID` 表示归属。增量迁移给旧行设置 Code 默认值，不重建会话或消息表。旧客户端和事件缺失 mode 时仍按 Code 理解。

| 会话 | 身份归属 | 记忆来源 | 执行权限 |
| --- | --- | --- | --- |
| Code | 所选 Soul 的冻结正文 | 全局与项目工程记忆 | Plan / RedMind / Auto |
| Chat 主会话 | 显式绑定伙伴与固定 Soul | 该伙伴的个人档案 | RedMind / Auto |
| Chat 派生子任务 | 继承父会话身份 | 任务输入与父会话指定的上下文 | 子代理规则 |

Chat 根会话只允许在绑定档案目录创建；缺失档案、错误目录、混用 Code 与 companion、冲突 Soul 均明确失败。fork 保留归属。切换顶栏或 TUI 命令只改变导航，不改变既有会话身份。

这取代了[按客户端选择 Soul 或另设第四种姿态的设想](../../archived/architecture/2026-09-18-studio-mode.md)。产品模式与执行权限是两个不同维度。[会话身份冻结](2026-10-07-soul-system-v2.md)仍适用。

#### 伙伴执行模式与跨项目只读

伙伴经常从日常聊天去几个项目来回查资料。GUI、TUI 与内核共用[两档选择规则](../../../../packages/core/src/util/companion-agent.ts)：旧的选择状态可以回退 RedMind，已选 Auto 则保留。显式要求 Plan 的请求和已入队的 Plan 消息不能这样回退，否则会让原本只打算做规划的任务获得写权限。服务端在创建、发消息、命令和队列执行时检查；旧消息不重写，不从历史 Plan 助手消息推断用户已授权实施。

`external_directory` 同时管读、写和 Shell，不能把其他项目加进公共白名单。[伙伴 RedMind 的例外](../../../../packages/redspace/src/session/tools.ts)只给主会话直接调用的内置 `read`、`grep` 和 `glob`，且只能替代内置的默认目录询问。显式规则、文件权限、隔离限制仍照常生效。搜索按本次返回的命中目录复核，避免从上层搜索绕过对子目录的限制。

[已用目录](../../../../packages/redspace/src/session/session.ts)按实际的 Code 主会话目录判断，要求存在未归档会话且有已送达的非合成用户文字或附件。空草稿、后台回执、子任务和共享项目编号不算依据。不能推及同级目录、其他工作树、盘符根或伙伴档案。路径无法核实就照常询问。资格只在一次工具调用内复用，最后一个有效会话归档后下次访问重新判断。

### 2. 一个服务供两端使用

共享 [Companion 服务](../../../../packages/redspace/src/companion/companion.ts)负责伙伴创建、资料与上下文快照、搜索、分页读取和日记。[HTTP 列表](../../../../packages/redspace/src/server/routes/instance/httpapi/groups/companion.ts)只返回资料摘要。[伙伴设置](../feature/2026-11-18-settings-modernization.md#chat-与-code-的身份分离)支持原生创建和可选相识。

| 能力 | TUI | GUI |
| --- | --- | --- |
| 查看已有伙伴 | `/chat` | Chat 页档案列表 |
| 进入 | `--companion <id>`、`/chat` | 显式绑定创建或续接会话 |
| 切回开发 | `/code` 工作区选择 | 顶栏 Code |
| 新建 Chat | `/new` 保留伙伴 | 新建会话保留伙伴 |
| 恢复 | Chat 只续指定伙伴；普通 `--continue` 只续 Code | 按后端 mode / companion 筛选 |

两端连接同一后端、同一数据目录时共享档案，不自动跨机同步。TUI remote attach 不开放依赖本地目录切换的 `/chat`、`/code`。GUI 在会话绑定加载前不写 Code 的最近项目，避免把私人档案注册成开发目录。

### 3. 来源保留与活动资料分开

伙伴目录下的 `workspace/` 放可续写的资料，`souls/` 放身份正文，`profile.json` 记录档案信息。旧的全局引用按[档案 Soul 迁移](2026-11-20-companion-soulid-binding.md)收回档案。

2026-12-15 已[移除 OpenClaw 导入和追加导入](../feature/2026-12-15-client-scope.md)，已有档案仍可用。旧档案的 `source/` 仅作追溯留存；指令、技能、渠道、任务和权限从活动配置目录注册，凭据和机器配置走系统级配置入口。[历史转录](../../archived/feature/2026-11-17-companion-transcript-import.md)中的系统事件、梦境或 `role:user` 标记本身不证明用户说过某句话。

### 4. 启动快照与选择性记忆

Chat 主会话在 Soul 后加载[有界资料快照](../../../../packages/redspace/src/companion/schema.ts)：USER / IDENTITY 各 1 KiB、MEMORY 至多 24 KiB、最近两篇日记尾部各 3 KiB，总计仍受 32 KiB 限制。快照按会话和模型桶缓存，避免每轮重拼全文。显式保存 USER、受管称呼或相识状态后，各桶按 revision 刷新个人上下文，已绑定的 Soul 正文仍冻结。

只有绑定的 Chat 主会话提供 [companion_memory](../../../../packages/redspace/src/tool/companion-memory.md)：

- `search` 只搜索获准的来源，最多 10 条、扫描 8 MiB、序列化结果 8 KiB。有 `nextCursor` 时即使本页为空也要续查。
- `read` 原文最多 16 KiB，第一行是来源和游标元数据。超长行或 CRLF 文本按 `nextByteOffset` 续读，不用行号猜断点。
- `remember` 把至多 8 KiB 的精选内容追加到档案时区的日期日记，记录会话、消息来源和幂等键。等待权限期间跨午夜也沿用已批准的目标。进程内串行与跨进程文件锁保护并发追加，重放不重复记录。
- `retain` 用于明确的长期偏好或纠正，只接受当前用户消息中的原话。

日记写入由搭档按需调用 `remember`：这样既尊重用户不保存的意愿与写入权限审批，也避免把过程片段直接固化成长期经验。普通消息由 Session 保存，核对原话见[同一伙伴的会话检索](../feature/2026-11-17-companion-session-recall.md)。

Chat 主会话和子任务的工程上下文来源按白名单装配（`chat.md` 基线、Soul、个人档案与伙伴家规；工程 AGENTS 和工程 MEMORY 仅 Code 加载），其中[伙伴家规](2026-11-20-companion-agents.md)仅主会话加载。伙伴目录只播种个人档案结构。第三方插件须显式声明适用的产品模式，见[工程记忆边界](../bug-fix/2026-11-17-chat-engineering-memory-boundary.md)。Chat 会话默认私有，分享需显式触发。

## 模型可见四问（0.19.0 首批实现）

1. **内容**：主 Chat 用 `chat.md` 替代工程基线，既有 `agent.prompt` 接在 Chat 契约后，Soul 后增加个人快照和个人记忆工具。Code 保留工程记忆，不带入个人档案。后续调整见[伙伴提示](2026-11-29-chat-friend-first.md)。
2. **用量**：当时 Chat 固定契约 1,941 UTF-8 字节，`Token.estimateReporting` 估算 485 token；旧 default.md 为 9,947 字节 / 2,478 估算 token。未定制 agent.prompt 的 GPT 路由替代 default + gpt + working-style 后，基线约减少 2,702 估算 token，另计个人资料和工具定义。不代表实际账单。
3. **缓存**：新 Chat 从 agent/provider 基线起使用独立前缀，Code 不受影响。个人资料变化影响 Soul 后的相应后缀；工具结果追加到历史尾部。
4. **上限**：首批快照和工具正文预算见上节。`read` 连同元数据小于 20 KiB，单日日记和单个可读文本文件各限 4 MiB。超限结果明确标记或失败。现行上限见[档案定义](../../../../packages/redspace/src/companion/schema.ts)。

## 备选与否决理由

- **整体移植旧网关和调度器**：会同时引入两套权限、会话和客户端生命周期。接续个人资料不需要迁移整套运行时。
- **只做 GUI**：用户长期使用 TUI，两个客户端必须共用后端契约并各自可进入 Chat。

## 验证与边界

首批自动化使用合成档案。真实档案只在临时私有目录离线验证，没有上传模型或加入仓库。旧版曾因整包载入大档案而被系统终止，改为按范围读取后首次导入和重启后重复导入均通过。原 MEMORY 分页拼接与原文一致。首批隔离环境的 Chromium 在建页前报 `socket() failed: Operation not permitted`，浏览器结果来自下节 Windows 复测。

## Windows 本地接入与复测（2026-11-17）

- 目录别名回归先失败、修复后通过：在 Companion 边界解析真实目录，而非放松 Session 的工作区校验。完整档案首次落位报过一次 `EPERM`，原样重跑成功。落位与记忆索引提交复用[有界重命名重试](../bug-fix/2026-09-01-atomic-config-writes.md)。
- 当时的完整目录离线样本含 252 个文件 / 28,178,664 字节、101 个可检索来源，启动快照 17,825 字节 / 4 个来源。逐文件核对原件、副本与 manifest 摘要；仅在隔离副本追加记忆，重复导入没有覆盖已有日记。
- GUI 冷恢复时扣住列表与详情请求，旧版顶栏新建会落到 Code。修复后绑定未就绪时顶栏和快捷键不可用，加载完成仍指向原伙伴。
- 真实隔离后端与 Chromium 验过两个合成伙伴的首次进入、发送、记忆保存、新会话召回、刷新恢复和切回 Code。伙伴 A 能找到刚保存的内容，B 查不到。请求只含对应伙伴资料，Code 仍绑定原 Soul。组合事件与 Enter 交错时只发一次，不代替系统原生 IME 验收。
- 编译版 TUI 通过真实 PTY 和终端仿真验证伙伴绑定、新建、切换、续接和退出。伙伴与会话不匹配时，关闭测试输入后明确退出 1，不能把等待 stdin 误报为 worker 泄漏。

浏览器和合成 provider 结果不代替 Electron 壳、安装包与真实模型的关系体验验收。发布范围见 [0.19.0 更新日志](../../../../CHANGELOG.md#0190---2026-11-17)。
