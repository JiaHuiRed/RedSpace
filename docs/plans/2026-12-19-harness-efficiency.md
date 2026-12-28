# RedSpace Harness 计划 · 代码检索与整任务 Token 效率

目标是让同一个模型在更少输入、更少往返和相同权限下完成更多可验证的工作。Code 与 Chat 共用执行核心。Code 关注定位、修改、验证与复查。Chat 关注表达连续性、偏好更正和记忆隔离。Windows 桌面与 CLI 采用同一套工具契约。

## 1. 实施顺序

各项独立交付、对照和回退。先做 P0，排序、多语言和目录变更分别验证。主线保持三个 RCI 入口，新增常驻进程和常驻 MCP 的目标均为零。

| 编号 | 交付 | 验收依据 |
| --- | --- | --- |
| P0.1 | code_context 先保留各文件命中，再扩上下文，探索默认 4 KiB | 同一候选集逐题与 8 KiB 比较。保住原 49 条目标，首包减少，显式大预算仍可用 |
| P0.2 | Bun 测试与 CI 结构化取证，失败优先 JUnit，日志次之 | 4 次 Windows 作业中 7 条失败均可定位。失败与超时不能被摘要显示成成功，混排退回原件 |
| P0.3 | 同一可见上下文内重复 read 与相交行区间折叠 | 同一行不反复发送。新行、变更行及邻行保留，权限、编辑校验、手动原文回读仍然有效 |
| P1.1 | 主流语言符号、引用与 Godot 资源关系 | 分语言验证定义、重载、实现、调用、编辑后重查、有无语言服务 |
| P1.2 | 召回截断、自然语言排序与局部依赖 | 单列已知退化、中文问题、测试意图和短标识符。分开看文件、符号、代码区间和最终修改 |
| P1.3 | 子代理交接、MCP 目录和大型结果投影 | 请求总量、首个有效结果耗时、工具发现率和权限测试同时通过 |
| P2.1 | 提示词、Skill、压缩与记忆回归评测 | 比较有无某条指令或技能时的任务质量、误触、漏触和费用 |
| P2.2 | 跨模块按需地图、专业能力和桌面质量验证 | 在具体项目验证新增收益，检查首用、空闲、回收与冷启动资源 |

### 统一验收

每组对照固定模型、推理档位、工具版本、权限、工作树、初始上下文和预算。冷、热缓存分别交错运行。调参样例与最终验收分开。至少增加一个不同语言的外部仓库，覆盖查找、修复、测试、改错后恢复和交付。离线定位改善只用于决定试验方向，发布默认值前复查整任务表现。

- 用同一用户目标归集父会话、子任务、重试、压缩、恢复以及为该任务触发的后台调用。按真实请求 ID 去除重复观测，实际重试照计。无法归属的用量分列。
- 每成功任务的输入与输出分别用全组总量除以通过验收的任务数，失败成本保留。通过数为零时只列总量与失败。另报通过率、错误改动、补读轮数、中位数与 P95 耗时、工作集峰值和空闲进程。
- [请求观测](../../packages/redspace/src/session/request-evidence.ts)区分原始上报、仅输出估计及缺失。缓存读取、写入、非缓存输入按供应商口径归一。总输入已含缓存量时不重复累加，推理同理。真实金额有数据才展示。工具文本统计只用于归因。
- 优先复用飞行记录仪的请求与工具事件。统计每个工具返回字节、截断率、重复行字节、补读比例、子代理输入占比及首个前缀差异。只留长度、计数、归属和版本信息。先核对已有字段，避免重复采样、原文留存和额外轮询。
- 任一权限、路径隔离、证据完整性或编辑前置条件回归均阻止推广。与基线相比，若整任务消耗反升、关键任务漏证据或延迟显著恶化，单独撤回对应变更。

## 2. P0 · 先减少重复输入

### 2.1 RCI 首包

沿用 [RCI 现行契约](../notes/implemented/feature/2026-12-18-rci.md) 的实时磁盘查询、目录范围、忽略规则、真实路径与读权限检查。词数、匹配数、读取上限、文件排序、相邻窗合并和去重保持独立，先只改 [输出装配](../../packages/redspace/src/tool/rci.ts)。

1. 在最多 10 个文件、16 个已选片段中，每文件先留最高分命中行、相对路径和绝对行号。行过长时围绕匹配裁剪。
2. 依次补上下各一行，再试完整合并窗口。剩余字节追加同文件次要命中。整窗放不下时保留已放入的短块。预算包含分隔符和不完整提示。
3. 默认探索 4 KiB。显式 maxBytes 仍支持 512–16,384 字节，复杂查询用 8–16 KiB。code_symbol 保持 8 KiB。极长路径按 UTF-8 边界裁剪，截断结果不能证明不存在。
4. 复测同名、跨包、极小预算、多字节、合并窗口、源文件变更、拒绝读取和隔离工作树。工具说明与实际默认值同步。

### 2.2 测试与 CI

- 在 [现有排障入口](../../seed/skill/diagnose/SKILL.md) 附带按需读取器。用 github 的 pr_checks 或作业信息确定提交、run、attempt 与 job，优先匹配 [nightly](../../.github/workflows/nightly.yml) 的 `nightly-unit-windows-<attempt>`。读取本地 ZIP 或 XML，失败再读原始 Bun 日志。不新增全局命令代理。
- 初次只给测试计数、失败文件、用例、失败行列、期望与实得、超时或错误。区分用例定义行和断言行。摘要目标 8 KiB，报告截断和未展示数量。退出状态从执行器或作业结论获取，缺失时标未知。
- 本地长 Bun 单测输出仅在格式已识别、总数可核对、原件可恢复时精简。保持命令、授权、进程退出码、完整落盘、进度预览和回读路径。未知命令、复合命令、混排、失败写盘、中断和超时走原路径。
- 后续按格式分别验证 tsc 同类诊断归组、Git 按任务取统计或补丁、JSON 字段投影、MCP 分页。后台命令沿用 [redspace-poll](../../packages/redspace/src/tool/shell/poll.ts) 增量游标，补测轮转、短写、跨会话和状态丢失。审查任务需要的 diff 和原件可直接查看。
- 大型输出沿用 [工具结果预算](../notes/implemented/feature/2026-09-23-tool-result-token-budget.md)。原件在原权限下留存。先按关键字和邻行回读，证实同一日志多次检索时再评估短期全文检索。

### 2.3 重复读取

[read](../../packages/redspace/src/tool/read.ts) 已能对整文件复读折叠未变化区域。将比较扩展至可靠的分页输出，按绝对行号求交。对仍可见、同会话同路径、未压缩的实际返回文本逐行比较，缺失片段不推断相等。保留变更行上下三行、当前文件标签和下一页入口。连续未变至少 8 行且达到节省门槛才折叠。

- 每次照常授权、读盘和登记文件版本。遇到裁剪、模型预算截断、格式不可靠、换会话、历史缺失时重发所需内容。目录、移动审批摘录、二进制、图片与 PDF 不参加。
- 折叠后的区间要有可操作的原文恢复方式，避免模型反复得到同一条省略提示。附加指令和 snippet 注册独立处理。
- 跨工具按文件版本和范围衡量 code_context → code_symbol → read 的重复量。RCI 可能裁剪命中行，不能仅凭坐标省略精确编辑所需正文。先看同一可见证据能否完整恢复，再决定跨工具折叠。

## 3. P1 · 让检索覆盖常用软件工程任务

| 需求 | 入口 | 默认结果与扩展 |
| --- | --- | --- |
| 中文或英文任务找入口 | code_context | 高相关文件与所在函数，必要时按 scope 缩小或按 import 展开一跳 |
| 精确声明、方法与文件大纲 | code_symbol | 父级路径、签名、类型、1 起算 UTF-16 坐标。重名先消歧，唯一且短再展开正文 |
| 影响分析 | code_refs | 分开列语义引用、实现、调用者、被调用者与文本线索。按文件和调用者归并，区分读写与导入所需证据 |
| 已知路径、错误码、正则与资源名 | read、fff、grep | 精确读取或匹配行，保留忽略与截断说明 |
| 测试红灯回溯到实现 | 失败摘要 → RCI | 先从断言与被测函数入手。明确找测试时调整默认测试降权 |

### 语言与语义

复用 [语言服务](../../packages/redspace/src/lsp/lsp.ts) 的 documentSymbol、workspaceSymbol、implementation、incomingCalls 和 outgoingCalls。hasClients 只表明可能匹配服务。先复用已有连接，语义请求按权限启动，普通文字搜索不唤醒语言服务。名称自动解析须满足扫描完整、唯一且非启发式声明，并在磁盘核实坐标。拒绝授权直接停止。服务缺失、歧义或范围不足时交付带来源的候选。

| 批次 | 目标 | 必测边界 |
| --- | --- | --- |
| A | TS、TSX、JS、JSX、HTML 内联脚本 | 同名成员、别名、重导出、重载、脚本偏移与 Unicode |
| A | Python、Go、Rust、Ruby | 嵌套、接收者、impl、模块与候选升级条件 |
| A | Java、C#、C/C++ | 方法、构造、接口实现、partial class、头文件与实现、宏和模板。短样例中 Java/C# 漏方法，C/C++ 漏声明 |
| A | GDScript、TSCN、Shell、PowerShell | 区分 # 注释、func、signal、真实调用、connect、场景 connection。修正 Shell 名称起始列，验证短名与空白 |
| B | PHP、Kotlin、Swift、Dart、Lua、Vue、Svelte、SQL | 验证本机服务、单文件脚本区块偏移和 SQL 对象名。缺少解析器时保留字面量检索 |

Godot 先用 [公开示例](https://github.com/godotengine/godot-demo-projects/tree/master/viewport/screen_capture) 串起节点、ExtResource、script、connection 的 to 和 method。继承场景、动态绑定和无法解析的资源保留候选。使用 [Godot 语言服务](https://docs.godotengine.org/en/stable/tutorials/editor/external_editor.html) 时复用运行中的匹配工程。每种语言都要验证编辑后重新搜索、无服务、权限拒绝和跨目录同名。

### 召回与排序

先隔离 3,000 条匹配前的截断，再比较路径词、完整标识符、近邻共现、稀有词、注释与字符串降权。为高置信标识符保留候选，避免高频双字母子串耗尽预算。固定顺序和逆序都跑，覆盖 PR / pr、大小写、纯中文、中英混合及查测试。项目词映射如“侧聊 → side-chat”只在查询阶段试验。不要把词表放进固定前缀。

### 子代理、目录和缓存

- [历史样本](2026-12-18-rci-v0.1.md)中，旧检索 304/634 次用于仓库或索引管理，84/85 次排序上下文请求来自子代理。以 explore 的短任务为首批回归集。父级传约束、必要事实、文件和范围。子级回结论、坐标、改动、验证与风险，父级按需核实。
- MCP 的延迟启动解决进程占用。继续量 [会话工具装配](../../packages/redspace/src/session/tools.ts) 送出的定义。保持高频集合和顺序稳定，扩展 [search_tools](../../packages/redspace/src/tool/registry.ts) 对低频 MCP 的名称、参数与描述检索。发现和执行均按权限、角色、钩子与审计过滤。权限撤销即时生效。
- [run_code](../../packages/redspace/src/tool/run-code-sdk.ts) 保留现有调用边界和 12,000 / 24,000 字节分级预算。优先在本地过滤、聚合和分页。比较省下的 schema 与新增发现调用，缓存明显退化则恢复原目录。
- 按[缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching/)稳定指令和工具排列，动态目录、运行状态与反馈置于本轮。避免为去重反写旧消息。前缀复用、总输入量与费用分开验收。

### P1 交付与对照

[RCI 契约](../notes/implemented/feature/2026-12-18-rci.md)记录声明来源、关系查询和一跳导入。[目录与交接](../notes/implemented/feature/2026-10-26-search-tools-gated-activation.md)记录可见性、预览和回传上限。未增加常驻进程。语言服务接口用测试替身验证，以下检索实测关闭语言服务。

抽取 Requests、chi、Gson、Dapper、cJSON、fmt、ripgrep、Godot demos、Symfony Routing 和 Moshi 共 372 个文件。每个项目六个声明任务，最后两个项目在排序代码冻结后加入。每题按 3、8 或 16 行短读及单独 40 行精读两种深度比较。四组都按源码核对目标文件、行号和正文，补读后各 60/60 通过。

| 路径 | P0 前 | P0 | P1 | P1 相对 P0 节省 |
| --- | ---: | ---: | ---: | ---: |
| 已知名称，短读 | 20,329 | 20,328 | 14,614 | 28.1% |
| 已知名称，40 行 | 37,161 | 37,160 | 32,388 | 12.8% |
| 关键词，短读 | 95,059 | 57,664 | 56,373 | 2.2% |
| 关键词，40 行 | 112,129 | 75,389 | 74,151 | 1.6% |

用 o200k_base 逐次统计工具返回与紧凑参数。缺声明时用已知名称补 grep，再从首个缺行 read 到目标末尾。符号直接命中从 24 增至 60，关键词第一文件命中从 47 增至 56，仍有四题借助准确名称回退。此口径只量取证阶段，未包括生成、协议、前缀重传、真实缓存或端到端改码。真实账户的整任务费用与延迟仍需按统一验收另测。

### RCI 追加回放（2026-12-20）

以 [P1](https://github.com/JiaHuiRed/RedSpace/commit/c78f3670d0f332a0d43c8c885ecd5af63c3e7848) 为基准，先加入 Express、Flask、Sinatra、Hono，再在[排序规则冻结](https://github.com/JiaHuiRed/RedSpace/commit/0f9e10cbe5f29ce1d5010fcf16155693be1881a3)后加入 Alamofire、Dart HTTP、LuaSocket。17 个项目的 479 个文件共 102 题。问题中有准确名称的 69 题走 `code_symbol`，其余 33 题走 `code_context`。沿用上面的参数、回退、补读和正文校验口径。两档深度分别核对，双方都通过 102/102。

| 路径 | 短读 token | 40 行 token | 两档调用次数 |
| --- | ---: | ---: | ---: |
| P1 | 56,661 | 86,214 | 178 / 211 |
| 本轮默认 | 38,199（省 32.6%） | 68,555（省 20.5%） | 172 / 199 |
| 已知名称时传所需行数 | 33,091（省 41.6%） | 59,509（省 31.0%） | 139 / 143 |

最后三个项目的 18 题，指定行数路线在首次回放时节省 39.5% 和 30.4%。修正命名参数、回调作用域和 Lua 模块函数排序后，按相同问题回放节省 41.3% 和 32.0%，已计入上表。全部改用关键词时，102 题首包直接命中预期声明从 92 增到 102。另写 56 个纯中文问题，首包给出目标文件 46 次，选对声明 27 次。人工转换成源码词后分别为 55 和 45 次。中文测试不借助答案推算节省率。

RedSpace 的 64 个问题只计目标文件排序。固定 160 个源码文件时，前十命中从 53 增到 63。扩大到核心包的 1,196 个源码和测试文件，三次回放从 45–46 增到 59–61。宽检索触顶时会受文件扫描顺序影响。以上都是固定样本，不能代替模型自主选工具和端到端任务评测。

## 4. P2 · 提示词、记忆与专业工具

扩展 [prompt-eval](../../packages/redspace/script/prompt-eval.ts) 的真实参数契约和模拟返回，保留 suiteHash、stimulusHash、calls、errors、usage。独立只读调用可换序，读后写、写后验证及拒绝后的行为按相对顺序验收。先做删句、移到工具描述、移到按需技能三组对照。通用权限和交付原则留在 default.md，模型纠偏沿用 [prompt-patches.yml](../prompt-patches.yml)，Soul 只承载人物表达。

- 比较 diagnose、tdd-flow、ce-code-review、simplify、gui-regression 的正例和相似反例。有无 Skill 两组同时记录误触、漏触、成功率和耗时。自动生成技能仅作可恢复的整理提议，保护手写与内置内容。
- context_search/read/restore 优先定位原话和局部上下文，摘要可追溯证据。Chat 测偏好更正、时间、无依据时的回答，Code 测过期命令、不同工作树与项目经验。工程记忆与个人日记隔离。
- 只在跨模块任务对本次已读文件做 import 与一跳引用排序。先测字面量、项目同义词、局部关系，再考虑按需语义召回。暂缓常驻向量库、平行搜索工具、全局命令重写、每次小模型总结和自动修改线上提示词。

## 5. 实验基线与外部实现索引

[调研快照 c6c3ce1b](https://github.com/JiaHuiRed/RedSpace/commit/c6c3ce1b0143216f09a288726b652aaee9ea4b94) 的 tool、session、mcp、lsp 四个源码目录共 160 个 TS 文件。以每题一个预设目标文件进行 48 + 16 条离线回放。使用 [o200k_base](https://github.com/openai/tiktoken/blob/main/tiktoken_ext/openai_public.py) 对纯文本首包计数，未包含消息外壳、补读、推理与缓存计费。语料和候选固定，本表不推算真实模型成功率。

| 方法 | 64 次回包 Token | 平均每次 | 出现目标文件及命中坐标 | 还保留命中行两侧邻行 |
| --- | ---: | ---: | ---: | ---: |
| 当前 8 KiB | 120,994 | 1,891 | 49 / 64 | 47 / 64 |
| 原逻辑直接降到 4 KiB | 62,868 | 982 | 48 / 64 | 42 / 64 |
| 原逻辑直接降到 2 KiB | 32,727 | 511 | 40 / 64 | 28 / 64 |
| 原逻辑直接降到 1 KiB | 16,240 | 254 | 34 / 64 | 16 / 64 |
| **先留命中行，4 KiB** | **62,650** | **979** | **49 / 64** | **49 / 64** |
| 先留命中行，2 KiB | 32,306 | 505 | 49 / 64 | 41 / 64 |
| 试验排序与命中行分配同时开启，4 KiB | 62,592 | 978 | 53 / 64 | 53 / 64 |

首包平均少约 912 Token。如果每五题多一次 4,000 Token 的补读，平均只余约 112 Token 的静态收益。新排序前三命中 36 → 45，前十新增 5 题、丢失 1 题。“MCP 错误信息如何脱敏”由第 10 降至第 16。纯中文 12 题直接加路径权重时前三 6 → 5。3 题命中超 3,000 行，两条含 PR 的查询反转扫描顺序后由漏候选变为第一。保留这些反例，排序与预算分配单独比较。

| 运行 | 测试项 | 失败次数 | 50 KiB 尾部信息齐全 | 提取后信息齐全 |
| --- | ---: | ---: | ---: | ---: |
| [49753011339](https://github.com/JiaHuiRed/RedSpace/actions/runs/49753011339/job/153268796499) | 7,469 | 2 | 0 | 2 |
| [49935785571](https://github.com/JiaHuiRed/RedSpace/actions/runs/49935785571/job/153910779043) | 7,479 | 1 | 0 | 1 |
| [50166770569](https://github.com/JiaHuiRed/RedSpace/actions/runs/50166770569/job/154703937426) | 7,519 | 3 | 1 | 3 |
| [50394520332](https://github.com/JiaHuiRed/RedSpace/actions/runs/50394520332/job/155480927995) | 7,543 | 1 | 0 | 1 |

四份日志合计 5,328,586 字节。失败来自 3 个不同测试名，其中 recovery-restart 重复出现 4 次。先看了三份样本制定规则，再用 49935785571 独立检查一次。每次断言要求名称、路径、失败行列、期望与实得值同在。超时要求名称、路径与超时说明。这里只检查字段可见性，未据此推断根因或当前分支仍会失败。

| 每次首读方式 | 四次合计字节 | 纯文本 Token | 能定位的失败次数 |
| --- | ---: | ---: | ---: |
| 原始尾部 50 KiB | 204,800 | 79,351 | 1 / 7 |
| 原始尾部 8 KiB | 32,768 | 12,837 | 0 / 7 |
| 按失败抽取，最多 8 KiB | 2,504 | 710 | 7 / 7 |
| 直接读取 JUnit 的失败项，最多 8 KiB | 2,679 | 728 | 7 / 7 |

首读窗口按下载的原始日志模拟，时间戳会放大差异。检验的是定位字段是否同在，不证明根因正确。任务对照还要统计补读、模型二次裁剪与实际费用。

### 设计参考与采用边界

以下是按问题查阅的实现索引。优先读 Probe、CodeSpelunker、Serena、RTK 和 Context Mode。引用代码前分别核对许可证、依赖、Windows 分发和内存。低频外部工具按项目启用，提交到公共服务的内容限公开标识符和最小问题。

**代码检索**

- [Probe](https://github.com/probelabs/probe)　ripgrep 缩小范围，语法树恢复结构，按预算返回并去重。
- [CodeSpelunker](https://github.com/boyter/cs)　无预建索引的相关性排序、路径、代码字段和噪声降权。
- [Serena](https://github.com/oraios/serena/blob/main/src/serena/tools/symbol_tools.py)　类与方法的层级路径、深度、仅列符号或展开正文。
- [ContextBench](https://github.com/EuniAI/ContextBench)　同时评估文件、符号、代码区间和实际编辑位置。
- [ContextFlux](https://github.com/divyanshu-iitian/ContextFlux)　按任务意图分配证据预算，在最终输出上核算。
- [Aider Repo Map](https://aider.chat/docs/repomap.html)　依赖关系和当前目标一起决定优先级。
- [ast-grep](https://ast-grep.github.io/reference/api) 与 [Tree-sitter 导航](https://tree-sitter.github.io/tree-sitter/4-code-navigation.html)　各语言的声明、引用捕获规则，动态加载语法。
- [Universal Ctags](https://docs.ctags.io/en/stable/man/ctags-json-output.5.html)　按语言提取符号，JSON Lines 可带类型和作用域。
- [SCIP](https://github.com/scip-code/scip/blob/main/scip.proto) 与 [Codanna](https://github.com/bartolli/codanna)　分开记录定义、读、写、导入等角色，按调用关系组织影响面。
- [tree-sitter-gdscript](https://github.com/PrestonKnopp/tree-sitter-gdscript) 与 [TSCN 格式](https://docs.godotengine.org/en/stable/engine_details/file_formats/tscn.html)　语法节点和场景资源各有含义。

**工具与上下文**

- [RTK](https://github.com/rtk-ai/rtk)　命令分类、通过项折叠、失败保留断言、[按过滤器写样例](https://github.com/rtk-ai/rtk/blob/develop/src/filters/README.md)。
- [Context Mode](https://github.com/mksglu/context-mode)　原始输出留本地，按问题取回片段。先做字面量和邻行，使用频繁再测 FTS。参考设计时留意 [ELv2](https://github.com/mksglu/context-mode/blob/main/LICENSE)。
- [FastMCP Tool Search](https://github.com/PrefectHQ/fastmcp/blob/main/docs/v3/servers/transforms/tool-search.mdx)　高频工具固定可见，冷工具按名称、描述、参数检索，搜索结果遵守可见性。
- [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/)　通过少量接口查询操作并用程序聚合结果。
- [MCP Inspector](https://github.com/modelcontextprotocol/inspector/blob/main/docs/cli-smoke-testing.md)　以 CLI 做协议调试和工具清单检查。
- [Lossless Claw](https://github.com/Martian-Engineering/lossless-claw)　从摘要追到早期证据，按分支展开。
- [QMD](https://github.com/tobi/qmd)　目录上下文和纯关键词检索，可分开选择向量与重排。
- [MCPorter](https://github.com/openclaw/mcporter)　用 CLI 单独探测低频 MCP 服务、查看接口。

**提示词、技能与记忆**

- [AgentEvals](https://github.com/langchain-ai/agentevals)　扩展已有评测，独立只读查询允许换序。必须“读后写、写后验”的路径检查相对顺序。拒绝后换工具绕开的行为记为独立失败项；评测接受多条不同的正确工具轨迹。
- [Anthropic skill-creator](https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md)　借用有技能与无技能对照、触发边界和耗时统计。先测 diagnose、tdd-flow、ce-code-review、simplify、gui-regression 是否互相误触。
- [GEPA](https://github.com/gepa-ai/gepa)　有失败样例后，离线生成少量提示词候选，比较任务通过率和输入开销。优先尝试删一句、移到工具说明、移到技能。不开自动改线上提示词的循环。
- [Hermes Agent Curator](https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/curator.py)　借用可恢复归档、固定保护和预览。只给自动创建的技能生成整理建议，不自动改内置或用户手写技能。
- [LongMemEval](https://github.com/xiaowu0162/LongMemEval) 与 [V2](https://github.com/xiaowu0162/LongMemEval-V2)　Chat 测偏好更正、时间顺序、找不到证据时不乱答。Code 测旧验证命令失效、工作树切换、反复踩坑和项目经验迁移。
- [Superpowers](https://github.com/obra/superpowers)　只借用交付前核验证据的反例。仓库已有诊断、TDD、审查与简化技能，避免套入重复流程。

**按场景启用的外部能力**

- [Context7](https://github.com/upstash/context7)　先查本地类型声明和锁文件。仍有疑问时用 CLI 或远程 MCP 二选一。只提交公开库名、版本、最小问题，版本不符时返回官方文档复核。
- [Vercel Grep](https://vercel.com/blog/grep-a-million-github-repositories-via-mcp)　外部实现范例与本地绑定分开。只发送公开标识符，不向公网发送项目代码或日志。默认关闭。
- [Microsoft Learn MCP](https://learn.microsoft.com/en-us/training/support/mcp-get-started)　只给 Windows 专项提供，和通用网页检索二选一。可借用 [WinApp UI 技能](https://github.com/microsoft/winappCli/blob/main/plugins/winapp/skills/winapp-ui-automation/SKILL.md)的精确动作和结果回读。
- [GitHub CLI](https://cli.github.com/manual/gh_run_view) 与 [gh-fix-ci 旧示例](https://github.com/openai/skills/blob/main/skills/.curated/gh-fix-ci/SKILL.md)　现有 github 工具查 PR 状态，再按 job 取报告。旧 skills 仓库[已弃用](https://github.com/openai/skills)，只参考排查流程。
- [axe-core + Playwright](https://playwright.dev/docs/accessibility-testing)　测试阶段加载，返回新增问题与定位。自动扫描无法替代真实键盘与视觉验证。
- [Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer-intro) 与 [MemLab](https://facebook.github.io/memlab/docs/how-memlab-works/)　[app 测试](https://github.com/JiaHuiRed/RedSpace/blob/c6c3ce1b0143216f09a288726b652aaee9ea4b94/packages/app/playwright.config.ts)已有首次重试 trace。先用现有记录，怀疑堆泄漏才做进入前、进入后、退出后三份对照。Windows 进程内存继续走[已有采样](https://github.com/JiaHuiRed/RedSpace/blob/c6c3ce1b0143216f09a288726b652aaee9ea4b94/packages/app/e2e/memory-windows.mjs)。
- [Docling](https://github.com/docling-project/docling)　独立按需环境，返回页码与相关表格。常规文档继续用已有工具。
- [GdUnit4](https://github.com/godot-gdunit-labs/gdUnit4/blob/master/documentation/doc/_advanced_testing/cmd.md)　项目级技能识别已有测试入口。逻辑可无头验证，画面和帧率仍需真实渲染。通用安装包不带 Godot。

### 交付验证

- 在 packages/redspace 运行 `bun run typecheck`，按修改面选择 `bun test --timeout 30000 ./test/tool/rci.test.ts ./test/tool/rci-context.test.ts ./test/tool/rci-symbol.test.ts ./test/tool/rci-refs.test.ts ./test/tool/read.test.ts ./test/tool/shell-output.test.ts`。CI 取证用真实 XML、日志和小型反例交叉检查。
- 对模型可见改动核对描述、缓存首个变化位置、字节限制和超限路径。每项交付更新现行决策及 CHANGELOG。保留复现输入与逐项结果，原始工作日志和用户配置不入库。
