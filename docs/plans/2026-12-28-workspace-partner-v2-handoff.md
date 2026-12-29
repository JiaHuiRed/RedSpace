# 同行 V2 本地交接 · 先跑真实使用路径，再按项目整理

2026-12-28　对应 `dev` 的同行 V2 提交。适用源码桌面、内置服务和 TUI。[架构与提示词分层](../notes/implemented/architecture/2026-12-28-workspace-partner-v2.md) · [使用手册](../../MANUAL.md#47-自定义-code-搭档)

## 给接手的本地模型

请先看当前工作树、实际启动方式和使用中的个人目录。保留当前分支与尚未提交的本地改动。先用空的临时项目验通入口、实际发消息、工作区笔记和跨窗接续。真实档案、旧项目记忆与私仓人设由所有者安排整理。只有收到具体项目和范围后，再按下面的整理步骤处理对应副本。遇到差异，把观察结果、复现位置、原因和最小修复记到本地验收记录。

这项改动把日常记录和工程会话接到一套界面。首页只驻留一个伙伴，优先秋秋。工作区从空白开始，形成一份自己的笔记。模型可以编辑整份笔记。旧会话按原始快照接续。**验初生时要新建主会话**，从旧窗口分叉会把旧快照一起带走。

## 1. 接到正确的版本

从仓库根执行。先看所在分支、状态及当前版本，`git fetch` 只更新远端引用。干净的本地 `dev` 可快进。正在本地 `master` 整理的内容继续按现有合并流程处理。

```powershell
git status --short --branch
git fetch origin dev
git log -1 --oneline origin/dev
git diff --stat HEAD...origin/dev
```

已在干净的 `dev` 上时用 `git merge --ff-only origin/dev`。需要隔离验收时可以用 `git worktree add --detach ..\RedSpace-V2-check origin/dev`，进入该目录。先按 `package.json` 的 `packageManager` 对齐 Bun。新工作树安装依赖后运行 `bun run dev:desktop`。桌面和后端都需要这一版本，核对「设置 → 服务器」连接的是哪一个。安装版要随新包更新，源码改动只会影响从源码启动的进程。

| 使用环境 | 全局个人目录 | 目标项目文件 |
| --- | --- | --- |
| 源码桌面、源码 TUI 和独立终端 | `~/.redcode` | `<项目>/.redcode/RedSpace.md` |
| 正式 Windows 桌面 | `~/.redspace` | `<项目>/.redspace/RedSpace.md` |

检查 `REDCODE_CONFIG_DIR` 等自定义配置以及实际服务进程的用户目录。两套个人目录独立。Git 工作树各有根，先用 `git -C "<项目>" rev-parse --show-toplevel` 核实。普通目录直接用打开的文件夹。仓库顶层 `RedSpace.md` 属于公开导读。

## 2. 本地档案和旧项目

先在临时工作区确认程序，再安排真实资料。下表用源码路径举例。

| 发现的资料 | V2 的处理 | 整理时的建议 |
| --- | --- | --- |
| `~/.redcode/companions/<id>/` | 继续用原身份、用户、记忆、日记和会话 | 在小屋确认秋秋的 ID 或显示名。私有内容留在个人目录 |
| 全局或私仓 `souls/` | 旧会话与临时侧聊仍可用 | 原样保留。项目实验从空白开始 |
| `.redcode/RedSpace.md` 已存在 | 新会话直接按原文开窗 | 第一处独立的 `## 技术交接` 以上是常驻文字。只有正文时先评估长度，长稿按题整理 |
| `.redcode/.partner`、`.redcode/souls/<id>.md` | 旧标记和个人副本原地保留 | 按项目决定要接续的称呼、口吻和习惯。想留下的故事按月整理到私有日记，核对原稿后再精简开头 |
| `.redcode/docs/diary/YYYY-MM.md` | 需要时用文件工具查阅 | 按本地月份整理。确认 Git 忽略，单独备份。`partner_history` 只查 `RedSpace.md` |
| `.redcode/MEMORY.md`、`.redcode/docs/`、项目 `docs/` | 原文件保留 | 查与当前工作有关的决定和复盘，结合代码修订。新稿放可定位的相对链接 |
| `~/.redcode/MEMORY.md` | 新 Code 会话在工作区笔记前加载一次 | 保留适用于多个项目的经验。项目专有内容放在工作区笔记里 |
| `supermemory.db` | 新 Code 会话跳过旧库自动检索 | 明确要查时确认 `memory_recall.db_path`。旧库项目范围按原 `memory-scope.mjs` 的 `workspaceScope(root).key` 查，先只读预览命中标题 |
| `~/.redcode/skill/memory/` | 源码启动仅补缺失的技能 | 对照 [仓库版本](../../seed/skill/memory/SKILL.md) 的正文和 references。备份定制内容后合并，避免本机旧技能继续要求双写 |
| 自定义 AGENTS、指令列表、记忆插件和私有同步脚本 | 继续按本机配置执行 | 检查其中是否手工注入旧人设、旧索引或覆盖新笔记。按实际来源改那一项 |

**单项目处理顺序**

1. 先列路径、文件大小、编码与 Git 状态。带私人文字的副本放在项目和同步目录之外。先保存原稿、相关索引和原有相对路径。处理使用中的 SQLite 时用其一致性备份功能。
2. 选择「初生」或「保留项目经验」。初生可以用一棵新 worktree 验证。保留经验时只摘已核实且会改变下次做法的几条，原本的称呼、用户期望、观察到的习惯分开记。冲突以最新明确决定和当前实现为准。
3. 在本机先给出条目和来源的差异。按用户选定的范围合入已有笔记，保留手写段落。文档链接从 `.redcode/` 起算，例如 `../docs/input.md`。旧版自动索引、旧数据和私仓人设都可以保留。
4. 新开主会话核对实际请求。常驻开头与相关技术主题按预期出现，日记里的独有原话只在主动翻阅后出现。已有窗口可以重读最新文件，当前前缀仍是旧版。检查 `git status --short`，项目提交中只出现有意共享的代码和 docs。

### 文件没生成或写回失败

新老工作区默认启用。Git 项目在创建 Code 主会话时自动补齐本地排除规则。仍然失败时检查正文、临时文件和实际月记路径，正式安装版把 `.redcode` 换成 `.redspace`。

```powershell
git -C "<项目>" check-ignore -v -- .redcode/RedSpace.md .redcode/.partner-check.tmp .redcode/docs/diary/2026-12.md
git -C "<项目>" ls-files -- .redcode/RedSpace.md .redcode/docs/diary/
```

已跟踪的文件要先和所有者确认公开范围。项目 `.gitignore` 的 `!` 例外优先于本地 `info/exclude`。核查排除文件与笔记的可写性、链接、UTF-8、笔记的 48 KiB 上限和项目配置开关。个人目录本身、全局配置目录和磁盘根跳过初始化。源码用 `bun dev "<项目绝对路径>" --partner` 提前初始化，直接看错误。已绑定笔记的主会话可以重读后重试保存；开窗时没有绑定笔记的，修好后新开主会话。

### 找回及回退

在源码根运行以下命令。`debug partner` 操作的是同一套源码个人目录的历史。安装版历史按其对应配置目录保留，使用原环境的 `partner_history` 找回片段。版本号是完整内容指纹，日期是本地归档日期。

```powershell
bun dev debug partner "<项目绝对路径>"
bun dev debug partner "<项目绝对路径>" --backup
bun dev debug partner "<项目绝对路径>" --query "导入"
bun dev debug partner "<项目绝对路径>" --date 2026-12-28
```

明确整份恢复时用 `bun dev debug partner "<项目绝对路径>" --restore <目标version> --expect <当前current>`。先看当前稿，指纹变化时重新比较。单处文字优先从历史摘录合并。外部编辑器的直接写入可先用 `--backup` 留底。历史在个人目录 `data/partner-history/<真实工作区路径的哈希>/project/`，移动目录前保存路径对应关系。程序需要回退时，在独立工作树运行原版并使用原始数据副本，保留 V2 笔记和归档。

## 3. Windows 端实际走一趟

| 步骤 | 操作 | 预期观察 |
| --- | --- | --- |
| 回家 | 从桌面图标启动，核对头像、称呼、今天的一句话 | 默认进入秋秋。若尚未建立伙伴，从小屋建立。已有房间与旧会话仍能打开 |
| 连续记录 | 发第一条，打开「最近会话」，翻旧消息，隔日再打开首页 | 同日接上最近段。隔日首发才创建新会话，翻早期记录可以回原段。翻页本身没有模型请求 |
| 进项目 | 留一份首页草稿，选项目 A，再新建两条项目会话，切换分支和独立工作树 | 首页与项目各有草稿。两条会话 ID 不同。同一根共用文件，独立工作树各自起步 |
| 并行 | 项目 A 运行一次有可见进度的测试，点顶栏「侧聊」，问「刚才让她做的测试到哪了」 | 主会话保持原任务。侧栏查到 A 的路径、最近发言和活动。任务结束后再查，最新一次读取显示空闲 |
| 侧聊跟随 | 在 A 问「看看大肥鱼在干嘛」，发送后立即切到 B 的同名会话，再问「那这边呢」。回首页继续聊 | 两张卡片分别指向 A 和 B。只选项目时按目录查看。首页的新请求没有左侧位置提示 |
| 巡视与反哺 | 问她 A 有哪些偏好和经验，要求选一项写到她的日记 | 先查会话，再按需读取 A 的笔记和文档。日记写明日期和项目。A 的原稿保持原状 |
| 实机能力 | 让她用两次进程采样解释 CPU 占用。再用支持图像的模型，授权一个测试窗口，试观察、暂停、切换、收回 | 说明采样间隔与进程。电脑操作只属于授权会话。回工作区后可照常操作项目。再测微信接力与桌面确认 |
| 整篇共写 | 告诉 A 一个称呼与协作期望，完成一次真实修复并请她记住原因。A 的另一窗也先读稿再改一段 | 能改开头和 `###` 主题。并发写冲突后后写者重读合并。新窗能说出称呼和与问题相关的结论 |
| 兼容 | 打开老 Code、老 Chat、其分叉和一个新主会话。重启桌面后再查 | 旧会话接续旧身份。新 Code 从当前文件开始。新项目 B 看不到 A 的约定 |
| 统一侧聊 | 工作区和秋秋各写半句，选文互相引用。临时讨论开两个标签，带一段回复回秋秋。拆开、合并、缩窄、归档再恢复 | 默认显示秋秋。引用追加到目标草稿，临时选文单开标签。切页保留草稿，窄窗引用后可直接继续写 |
| 组件与布局 | 亮暗主题、有无壁纸、长列表、窄窗、中文输入法。走模型、附件、技能、终端、文件、审查、工具卡、审批、后台、队列、撤销、窗口、临时侧聊、梦境与微信 | 完整视图各入口可达。侧栏展开、收起、回首页不抢项目输入和停止键，临时侧聊保留原标签与归档 |

**本地验收记录建议**　记录提交、客户端版本、源码或安装版、服务器归属、模型与档位、工作树代号、两侧会话 ID 的短尾、预期、观察、失败复现和修复后的复验。要回传仓库的材料只放去除私人文字的结果。按问题定位下列入口。

- 首页、日常分段、侧栏与草稿在 `packages/app/src/gui-v2/{index,daily-conversation,daily-controls,workspace-sessions,session-reader}.tsx`。
- 侧聊的切换和引用看 `side-dock.tsx`，临时标签看 `side-chat-store.ts`。分栏与胶囊看 `workspace-split.tsx` 和 `reader-insights-view.tsx`。从首页和侧聊分别点「进入会话」，核对 `workspace-visit.tsx` 返回的项目与会话。工位聚合看 `office-preview.tsx` 和 `office-data.ts`。
- 创建、快照、写入依次看 `packages/redspace/src/session/{session,workspace-partner,partner-guard,partner-history}.ts`。检查 `session_partner` 持久快照和实际打开的工作树。
- 提示词和旧内容来源看 `session/{soul,instruction,prompt,memory-recall}.ts` 与 `session/prompt/`。查新会话首个实际请求、第二轮、重启后的同一会话和另一个全新会话。
- 巡视看 `tool/workspace-visit.ts`、`session/status.ts` 和 `tool/registry.ts`。只读到历史时先对照目标执行是否在同一服务器。
- 窗口联动看 `packages/desktop/src/main/computer-control.ts` 与内核 `session/tools.ts`、`computer-use/tools.ts`。核对完整视图的路由 ID 和当前授权 ID。

## 4. 两个独立的观察

**感性文字会怎样影响工程任务。** 同一提交、同一模型与档位、同一工具权限、同一套验收任务。建立彼此独立的临时工作树。甲只有空白模板，乙加一段中性协作文字，丙用等长的感性文字表达相同事实。技术交接和项目 docs 保持一致。每题开新主会话，轮换执行顺序。每次从相同底稿重置实验副本，留存上一轮改稿供比较。可以从已知修复、排障、跨文件改动各选一道，先做三轮配对。

观察首次测试通过、遗漏需求、无关改动、用户纠正次数、耗时、输入量和缓存未命中。另记口吻是否自然、能否正确记住称呼。评审补丁时隐藏分组。中性组帮助区分文字长度和语气影响。少量样本只报告原始结果和个案。

**空白工作区会长成什么样。** 另选一个长期实际合作项目，连续多次开新窗，保留每次写前写后差异。只在真实需要时表达称呼、期待和纠正。观察哪些是用户直接要求记录的，哪些是模型主动总结的，哪些在下一次改变了决定。把误记、重复、陈旧条目和有效复盘放在一起看。此组继续累积，不和上一组每次还原的输入混用。

## 5. 云端已经覆盖的范围

Linux、Bun 1.4.5、隔离个人目录、Git 工作树和真实本地 HTTP 服务。验证了笔记初建、模型请求装配、主题召回、编辑冲突、历史恢复、老会话和分叉、子任务换目录、跨项目状态、日常历史加载、电脑授权链路和界面组件。Chromium 接入隔离服务及本地模拟模型，首页与侧栏发言使用同一会话，项目使用另一条会话。检查了亮暗主题、有无壁纸和窄窗。模型文案来自测试服务。

Windows 原生驱动、微信配对、真实私人项目数据、长期自然成长以及情绪提示的工程表现，需要对应设备、档案和真实使用样本。以上记录提供了检查路径和判定依据。

### 复验记录

| 范围 | 结果 |
| --- | --- |
| 侧聊跟随工作区 | Chromium、真实服务和本地模拟模型跑通同项目切换、跨项目同名会话、发送后切换、双窗口、工作中与空闲、只选项目和返回首页。连续 27 次请求的系统提示和工具定义相同，已有历史前缀保持一致。GUI 180 项、内核 242 项定向测试通过 |
| 内核与 TUI，21 个文件 | 436 通过，Windows 专属的 worktree 移除前停止 fsmonitor 用例在 Linux 跳过 |
| GUI，16 个文件 | 247 通过，包含导航、历史拼接、侧聊、阅读器、剪贴板、电脑操作和网页标注 |
| 桌面主进程 | 10 通过，覆盖可见会话匹配、授权、暂停和撤销 |
| 构建与接口 | 应用生产构建通过。Vite 提醒部分产物超过 500 kB。OpenAPI 与 SDK 一致，子进程超时、工具描述预算和控制字节检查通过 |
| 实际操作 | 在隔离目录用 `debug partner` 备份和关键词查回原稿，核对了指纹。模拟客户端跨日后先翻到上一段，再发送第一条，服务端分配了新的会话 ID |

按变更位置选择以下定向命令。内存紧张时将内核类型检查和浏览器构建分开执行。

```powershell
# 从仓库根开始
Set-Location packages/redspace
bun run typecheck
bun test --timeout 30000 ./test/session/prompt.test.ts ./test/session/instruction.test.ts ./test/session/partner-handoff.test.ts ./test/session/partner-history.test.ts ./test/tool/partner-guard.test.ts ./test/tool/companion-memory.test.ts
Set-Location ../app
bun run typecheck
bun run test:one ./src/gui-v2/navigation.test.tsx ./src/gui-v2/session-reader.test.tsx ./src/gui-v2/side-chat.test.tsx ./src/gui-v2/computer-use.test.tsx
bun run build
Set-Location ../desktop
bun run typecheck
bun test --preload ./bun-preload.ts ./src/main/computer-control.test.ts
Set-Location ../..
```
