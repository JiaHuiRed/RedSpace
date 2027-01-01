# Code 的工程约束与正文口吻分开，工程记忆不再统一提升为指令

状态:implemented

## 范围与证据

长任务的正文容易退回固定的工程报告口吻。这里记录 default、GPT、DeepSeek、GLM、Instruction 与工程记忆的装配规则。该轮没有修改角色正文、Step 或 SenseNova 的专属提示词和模型路由。

11 月 17 日，装配顺序为 provider / agent 基础提示、环境与 Instruction 来源、绑定 Soul、主会话 Conversation、MCP / 技能与运行时尾部。各角色共用 Soul 装配路径。

### 规则冲突与处理

| 位置 | 原规则 | 具体问题与处理 |
| --- | --- | --- |
| `instruction.ts` | AGENTS、配置指令、全局 / 项目 MEMORY 都标为 `Instructions from`，再声明 `OVERRIDE any default behavior` | 旧教训被统一赋予了指令地位；现在单独标注工程记忆，保留适用事实与教训，并按当前指令核对冲突。AGENTS 对工程操作的约束保留，Soul 负责身份与口吻。 |
| `default.md` | 正文只强调 conclusions / actions；每个跳过步骤都要报告 | 收窄私有推理与正文的边界，允许有用解释；报告真实结果、失败及未完成的必要验证，不要求罗列常规操作。验证按逻辑改动批次，与项目 AGENTS 对齐。 |
| `default.md` | 将所有 `system-reminder` 视为指令 | 按来源解释引用与召回内容，标签本身不授予权威。运行时任务约束继续有效。 |
| GPT + Conversation / working-style | GPT 强制纠错时以发现或动作开头，另外两处已要求正确处理纠正 | 删除重复的强制开场；保留改正错误与继续执行，工程验证和 UI 交付要求不动。 |
| DeepSeek | exposed reasoning 要求 `conclusion-shaped` | 明确精简约束针对推理，不延伸成正文只能写结论；正文可用 Soul 的口吻解释。 |
| Conversation | 多段反套话、自我纠错与称呼要求交叠 | 合并成较短的相处契约。称呼可以自然出现在正文的解释、建议、分歧、共同反应中，无次数要求、固定开场或输出替换器。 |

GLM 专属段规定推理语言和收敛方式，该轮保留原文。

## 取舍与边界

- 相处方式由 Soul 正文与 `conversation.md` 的自然示例承载，工程准确性由工程契约负责；本批移除机械称呼替换与昵称频次要求。
- 这一轮改动范围仅限主 Code 提示词段落顺序；权限、工具、模型路由、记忆文件内容、召回算法和 Soul 版本机制均沿用现状。
- Instruction 的来源发现、保留优先级与字节预算沿用原实现；新来源标签计入原预算。清单与注入文本继续使用同一个 evaluate。前缀诊断识别新的记忆标签且不输出记忆正文。
- 升级引擎不会修改用户本机的 AGENTS 或插件配置。

## 模型可见四问

1. 工程记忆的来源标签由 `Instructions from:` 改成 `Engineering memory from:`，来源头标明工程指令、工程记忆与 Soul 的适用范围，记忆正文原样保留。
2. 按 `Token.estimateReporting` 估算，default 由 2,065 降至 2,062 tokens，GPT delta 由 431 降至 382，DeepSeek delta 由 153 增至 157，GLM 保持 97，Conversation 由 630 降至 429。来源头由 18 增至 66，每份记忆的来源标签略有增加。实际计费取决于提供方。
3. default 路线从 reminder 条款变化处重建缓存，独立模型路线从 Instruction 来源头或 Conversation 的变化处重建。工具表、Soul 和运行时装配顺序不变。
4. Conversation 固定为 1,717 字节，default、GPT、DeepSeek 和 GLM 均为固定源码文本。Instruction 保留默认单源 1 MiB、总来源 64 KiB 上限。Soul 的 16 KiB 上限和既有召回预算不变。

## 验证

- Instruction / prefix-shape / 路由：73 pass、1 个既有 todo；覆盖两份工程记忆共存、顺序、预算淘汰、来源清单与文本字节互证、诊断来源仅记录元数据与指纹。
- SessionPrompt 配合本地合成提供方覆盖 default、GPT、DeepSeek 和 GLM 共 12 个会话、24 次 HTTP 请求，检查角色正文、相处契约的唯一性、工程记忆标签及 read 工具调用前后的 system 与 tools 一致性。
- Chat / Code 分离夹具、传统与原生压缩的相处连续性摘要夹具均通过。
- 核心类型检查通过。上述验证证明送达内容与装配行为，不是对真实模型长任务人格稳定性的评分。

关联：[主会话相处契约](2026-11-17-soul-conversation-continuity.md)、[提示词职责](2026-09-24-prompt-instruction-ownership.md)、[Chat 工程记忆边界](../bug-fix/2026-11-17-chat-engineering-memory-boundary.md)。

## 11 月 28 日：主 Code 把 Soul 和 Conversation 放到日期前

维护者想在精简工程指令后，试试工具说明不再隔在相处契约后面的体验。只在主 Code 重排：`instructions → Soul → Conversation → MCP → skills → 日期` 改为 `instructions → MCP → skills → Soul → Conversation → 日期`。身份段仍位于工程规则之后，工具结果后沿用既有上下文，不追加重复提醒。Chat 和子任务保持各自装配；工具表、权限、绑定版本和摘要不变。

单独看这次移动，段落和分隔符一个没增减，字节数和项目口径的估算 token 增量都是 0。有 MCP 指南或 skills 时，旧前缀从原 Soul 位置起变化一次；两者都没有时顺序实际不变。Conversation 仍是固定的 1,661 B，Soul 正文上限仍为 16 KiB，渲染上限为 `MAX_SOUL_PROMPT_BYTES`。请求顺序可以自动检查，声线是否更自然留给实际使用判断。

用同一个含技能的隔离工作区检查实际出站请求：主 Code 的两个身份段各出现一次，紧邻日期之前；绑定主 Chat 和 Code 子任务的 Soul 仍在技能清单之前。测试不需要把私人 Soul 发往外部模型。

## 12 月 1 日：本地改动的回报、explore 的派单

维护者给了两种样本：本地修改的回报反复提早已搁置的发布，派给 explore 的正文反复交代“只读、不要改文件”。前者不是发布规则要求的；后者在 `default.md` 和 `tool/task.md` 里各有一条要求父代理重述工种的指令，子会话实际收到的就是父代理填写的 `prompt`（`packages/redspace/src/tool/task.ts:860`）。

执行和回话分开。GPT 原来关于修复根因、验证结果、补齐范围内缺口和持续推进的三句按原文保留。删的是无条件播报进度。Conversation 负责面向用户的交付：绑定的 Soul 用平时说话的口吻讲结果；事实说错就纠正事实，做法被纠正就落实到行动。

上一版把 `expected result, and verification` 压成 `evidence`，丢了实现任务的验收要求。现在派调查任务写问题、范围、所需证据；派实现任务还要写预期结果、验收条件和具体检查。execute 回传改动文件、实际跑的检查及结果，父代理复核后再开口。explore 的 Git 查询列出执行层支持的形式；父代理无需在每张派单里重述权限。[逐项原文对照](../../../Visual/2026-12-01-prompt-diff.html)。

按 LF 源文本及 `Token.estimateReporting` 计，主 Code 的 default / GPT / Conversation 三段合计约增 52 tokens；`task.md` 约增 58，explore 正文约减 55，execute 正文约增 10。均为静态替换，没有新动态输入。系统文本从 default 的并行派单句起变化；暴露 task 的请求还会变更工具描述和 explore 的工种简介，具体缓存命中取决于供应商的序列化顺序。

Astra 的真实模型评测使用虚拟工具：本地修改样本只报数值变化与验证结果。第一版派单仍多写“只读检查”；修改 task 说明后，复测实收「查出 east.json 和 west.json 的 rate 值及对应行号。」另以新建 Code 会话发往本地测试服务，检查 Astra 专属段只出现一次、工具调用后的下一步仍一致。

## 12 月 4 日：DeepSeek 固定前缀第一轮去重

真实 Code 请求的 Flight Recorder 样本中，system 序列化为 50,931 字节；73 个工具声明为 75,977 字节。工具表与两份 AGENTS、两份工程 MEMORY、模型 Delta、MCP/技能清单、Soul 与相处契约分开盘点，不能把模型 Delta 当作整段前缀。

`deepseek.md` 删去 `Use the common prompt, repository instructions, tool contracts, and soul.` 和 `Once evidence is sufficient, converge and act instead of extending deliberation or investigation.`：前者是运行时装配，后者已有 `default.md` 的 `Converge on evidence`。保留推理语言、验证失败后的回溯及范围规则，未改 AGENTS、MEMORY、工具声明或段落顺序。删除固定文本 175 字节（约 44 个估算 token），只在 DeepSeek 路由从 Delta 的首个变化处一次性重建缓存；没有新增动态前缀。用本地兼容端点接收 DeepSeek 路由的 Code 请求，核对去重与保留项；不据此推断真实模型上的任务完成率。

## 12 月 15 日的职责划分

Soul 正文描述人物、关系与说话习惯。旧 Soul 会话的展示名和提交署名沿用同一份会话快照，分别消费。身份渲染只拼展示名与正文。Code 在身份前单列 Git 署名，按提交前缀、展示名、名称顺序取值。新 Code 会话的署名来源与缺省值见[同行 V2](2026-12-28-workspace-partner-v2.md#每次请求究竟带什么)。Chat 和它的子任务跳过该段，身份缺失时也一样。

- 主 Code 在 MCP 和技能之后依次收到 Git、Soul、Conversation，再到日期。Code 子任务在原身份位置收到 Git 和 Soul。Chat 仍在原位置收到 Soul。
- 执行与验证归默认工作流，项目与个人工程要求归对应 AGENTS。Conversation 保留相处方式、关键进展、分歧、纠错、经历来源与实际跟进能力。通用技能目录不指定对用户的称呼。
- 按 LF、UTF-8 计，Conversation 从 1712 缩至 824 字节。正常绑定的 Code 单列署名含分隔符增加 5 字节，Chat 减少 23 字节加署名长度。同步种子且可见时，goal-automation 描述另减 49 字节。原目录或原身份位置之前的文本保持稳定。
- 会话重启、分叉和子任务仍使用已固定的内容与署名。请求测试检查 Code 与 Chat 的主、子会话和工具轮次。模型的实际口吻需另做对照评估。

## 12 月 18 日的技能与记忆改动

- `seed/skill/diagnose/SKILL.md` 精简了排查步骤。根因清楚的小问题可以直接修复，连续失败时先整理已有证据。见 `b8163e9d`。
- `seed/skill/memory/` 增加了搜索词复核，要求从索引移除条目前检查正文是否已保存。见 `f5bf0990`。
- `agent/prompt/memory-flush.md` 只允许把说话人的直接消息作为引文。仅有摘要时应转述并保留不确定性。这段提示用于默认关闭的主 Chat 压缩前提取。见 `f5bc6c4e`。
- `compaction.ts` 的 `SUMMARY_TEMPLATE` 为原生与传统压缩补充相同的引用要求。注入来源登记在 `docs/injection-registry.jsonc`。见 `30f84dfe`。

### 装配与预算

按当时版本的 UTF-8 文件大小计算，diagnose 从 4,633 字节减至 1,352，memory 从 1,699 字节增至 2,161，redspace.md 增加 84 字节。技能描述不变，首次变化在按需加载的正文，沿用 `skill-bodies` 预算。

memory-flush 从 1,229 字节增至 1,564，compaction.ts 文件增加 268 字节。变化只涉及各自的内部请求。提取摘录上限仍为 12,000 字节，压缩摘要输出上限取 `spec.summaryMaxTokens` 和主模型输出上限的较小值。

### 2026-12-30 整合：工程约束与陪伴口吻

远端 `dev` 的提示词审计没有第一手会话，增补容易把对话与交接压成固定模板。整合时按本机真实 Code、Chat 话轮保留 `conversation.md` 里的表达空间：解释、不同意和交付时仍是自己的声音，工具调用后仍接用户的话；关系称呼有用时再用，不作为固定开场，也不量化次数。`chat.md`、`companion-agents.md` 与工作区初生提醒同步保留查证、反驳和相处方式；`memory` 技能的收尾引导只写会改变下次做法的新结论，并保留原话和例子，防止人格被压成标签。主 Code 的 `Conversation` 仍不注入 Chat。隔离请求验证了 Code 和工作区笔记开篇、绑定 Soul 的 Chat 在工具调用前后保持同一前缀，以及项目规范与对话约定同时送达；真实模型在修订提示词下的长期表现尚未实测。

### 当时的验证

核心包类型检查和注入登记表自检通过。压缩测试通过 110 项，记忆提取测试通过 7 项。测试核对了模板与装配行为，实际模型的引文准确性仍需用代表性任务评估。

### 2027-01-01 · Code 搭档的相处与记忆

[Conversation](../../../../packages/redspace/src/session/prompt/conversation.md) 首段说明交流自然、帮助用户完成实际任务、不迎合也不谄媚。称呼和习惯由真实相处形成。后面三段继续处理取舍、纠错、汇报和经历来源。

[工作区记忆](2026-12-28-workspace-partner-v2.md#主动交接与未绑定时的处理)允许从纯对话中留下默契或月记。用户要求不写任何文件时同样适用于笔记。主 Code 的装配位置、工具选择和笔记路径模板均沿用原逻辑。

按 LF 和 UTF-8 计，Conversation 从 1060 降至 865 字节，默认工程提示从 3751 增至 3807 字节。笔记绑定且可写、开头正常可见时，源码版记忆提醒从 595 增至 738 字节。三段合计增加 4 字节，没有新增动态字段。
