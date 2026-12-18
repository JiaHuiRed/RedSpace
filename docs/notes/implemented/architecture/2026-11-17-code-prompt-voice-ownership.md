# Code 的工程约束与正文口吻分开，工程记忆不再统一提升为指令

状态:implemented

## 范围与证据

维护者反馈：三份真人角色 Soul 在长任务里常只在开头使用熟悉称呼，正文退回工程报告；两份虚拟角色相对稳定。本轮重点核对 default、GPT、DeepSeek、GLM、AGENTS 与记忆链路，保留五份 Soul 原文，不修改 Step / SenseNova 专属提示词或模型路由。

11 月 17 日的装配是 provider / agent 基础提示 → 环境与 Instruction 来源 → 绑定 Soul → 主会话 Conversation → MCP / 技能与运行时尾部。三份真人角色与虚拟角色走相同的 Soul 装配路径，没有按真人名字分流的逻辑；不能据静态文本解释两类角色所有行为差异。

已确认的规则冲突与冗余：

| 位置 | 原规则 | 具体问题与处理 |
| --- | --- | --- |
| `instruction.ts` | AGENTS、配置指令、全局 / 项目 MEMORY 都标为 `Instructions from`，再声明 `OVERRIDE any default behavior` | 旧教训被统一赋予了指令地位；现在单独标注工程记忆，保留适用事实与教训，并按当前指令核对冲突。AGENTS 对工程操作的约束保留，Soul 负责身份与口吻。 |
| `default.md` | 正文只强调 conclusions / actions；每个跳过步骤都要报告 | 收窄私有推理与正文的边界，允许有用解释；报告真实结果、失败及未完成的必要验证，不要求罗列常规操作。验证按逻辑改动批次，与项目 AGENTS 对齐。 |
| `default.md` + 私有召回插件 | 前者宣称任何 `system-reminder` 都有权威，后者用同名标签包裹「低信任、非当前指令」历史证据 | 标签本身不授予权威，引用与召回仍按来源解释；运行时任务约束继续有效。 |
| GPT + Conversation / working-style | GPT 强制纠错时以发现或动作开头，另外两处已要求正确处理纠正 | 删除重复的强制开场；保留改正错误与继续执行，工程验证和 UI 交付要求不动。 |
| DeepSeek | exposed reasoning 要求 `conclusion-shaped` | 明确精简约束针对推理，不延伸成正文只能写结论；正文可用 Soul 的口吻解释。 |
| Conversation | 多段反套话、自我纠错与称呼要求交叠 | 合并成较短的相处契约。称呼可以自然出现在正文的解释、建议、分歧、共同反应中，无次数要求、固定开场或输出替换器。 |
| 私有全局 AGENTS | 记忆入口、注入表格、备份细节、自检与收工流程多处重复；「改完→验证→停」适用范围宽 | 精简重复流程；工程规则约束动作、事实和验证，不要求公事公办。明确真实赞同、熟悉称呼、玩笑及解释可以存在。 |

GLM 专属段仅规定推理语言和收敛，没有找到直接限制正文关系表达的条款，因此保持原字节。CORE 插件虽然能在 system 尾部重复注入，但所读私有 AGENTS 没有 CORE 标记，不能把它说成当前的重复注入来源。

私仓另有 `ecc-shell-stub.js` 替换 legacy compaction prompt 的旧钩子，只保留工程状态，并覆盖引擎现在的相处连续性模板；已删去该重复实现，保留 shell 环境与 git 工具。所读配置启用了 native compaction，native 路径不走此钩子，**因此这项不能当作当前漂移的根因**。

## 取舍与边界

- 不增加更强的人格命令，不数昵称，也不把「你」机械替换成固定称呼。工程准确性与具体相处方式分别由其来源负责。
- 这一轮没有改权限、工具、模型路由、记忆文件内容、召回算法或 Soul 版本机制，也没有重排或逐轮追加提示。
- Instruction 的来源发现、保留优先级与字节预算沿用原实现；新来源标签计入原预算。清单与注入文本继续使用同一个 evaluate。前缀诊断识别新的记忆标签且不输出记忆正文。
- 私有全局 MEMORY / SQLite 正文未同步在所读私仓；其中的 `.redcode/MEMORY.md` 是私仓项目模板。不能声称已经审完用户本机所有记忆。本轮确认的是可见规则与装配机制的冲突。
- 私有配置改动需要同步安装；只升级公共引擎不会修改本机 AGENTS 或旧插件。

## 模型可见四问

1. **内容**：上表列出原文与修改。记忆标签从 `Instructions from:` 改成 `Engineering memory from:`；来源头从统一覆盖声明改成工程指令、工程记忆与 Soul 各自的适用范围。记忆正文原样保留。
2. **Token**：以 `Token.estimateReporting` 估算，非真实 provider 计费 tokenizer：default 2065→2062（−3），GPT delta 431→382（−49），DeepSeek delta 153→157（+4），GLM 97→97，Conversation 630→429（−201）；私有 AGENTS 2243→2132（−111）。来源头 18→66（+48），每份记忆仅增加来源标签的少数字符。按常用路线和已同步私有规则，整体固定前缀净缩短，未把重复禁令转移到另一个层里。
3. **KV cache**：default 路线从其 reminder 条款变化处一次性重建；独立模型路线从 Instruction 来源头或 Conversation 的变化处重建。私有 AGENTS 更新从该来源起变化。工具表、Soul 和运行时装配顺序不变；同会话工具轮次的 system / tools 已逐字比较，没有新增模型调用或周期性人格重注入。
4. **硬上限**：Conversation 固定 1717 bytes；default / GPT / DeepSeek / GLM 均为固定源码文本。Instruction 仍受默认单源 1 MiB、总来源 64 KiB 上限约束，来源头为固定文本；Soul 的 16 KiB 和既有召回预算不变。default 与私有 AGENTS 仍超过 1K 估算 tokens，保留其实际工程和用户规则，不为压缩数字删除权限、验证与数据维护政策。

## 验证

- Instruction / prefix-shape / 路由：73 pass、1 个既有 todo；覆盖两份工程记忆共存、顺序、预算淘汰、来源清单与文本字节互证、诊断来源不泄露正文。
- 实际 SessionPrompt + 本地合成 provider：三份私有真人 Soul 原文及更新后的私有 AGENTS，各走 default / GPT / DeepSeek / GLM 四条路线，共 12 个会话、24 次 HTTP 请求。检查 Soul 正文完整、相处契约恰好一份、工程记忆标注、旧限制消失，以及 read 工具前后 system / tools 不变。私有文本未复制进公共仓库或发给外部模型。
- Chat / Code 分离夹具仍通过；legacy 与 native 的相处连续性摘要夹具各通过。私有 ECC 模块检查确认不再覆盖摘要，同时 shell 环境与 git 工具保留。
- 核心类型检查通过。上述验证证明送达内容与装配行为，不是对真实模型长任务人格稳定性的评分。

关联：[主会话相处契约](2026-11-17-soul-conversation-continuity.md)、[提示词职责](2026-09-24-prompt-instruction-ownership.md)、[Chat 工程记忆边界](../bug-fix/2026-11-17-chat-engineering-memory-boundary.md)。

## 11 月 28 日：主 Code 把 Soul 和 Conversation 放到日期前

维护者想在精简工程指令后，试试工具说明不再隔在相处契约后面的体验。只在主 Code 重排：`instructions → Soul → Conversation → MCP → skills → 日期` 改为 `instructions → MCP → skills → Soul → Conversation → 日期`。不把身份提前到工程规则之前，也不在每个工具结果后再提醒一遍。Chat 和子任务保留自己的装配；工具表、权限、绑定版本和摘要不变。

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

Soul 正文描述人物、关系与说话习惯。展示名和提交署名沿用同一份会话快照，分别消费。身份渲染只拼展示名与正文。Code 在身份前单列 Git 署名，按原先的提交前缀、展示名、名称、AI 顺序取值。Chat 和它的子任务跳过该段，身份缺失时也一样。未改动存储、版本哈希、历史正文或伙伴档案。

- 主 Code 在 MCP 和技能之后依次收到 Git、Soul、Conversation，再到日期。Code 子任务在原身份位置收到 Git 和 Soul。Chat 仍在原位置收到 Soul。
- 执行与验证归默认工作流，项目与个人工程要求归对应 AGENTS。Conversation 保留相处方式、关键进展、分歧、纠错、经历来源与实际跟进能力。通用技能目录不指定对用户的称呼。
- 按 LF、UTF-8 计，Conversation 从 1712 缩至 824 字节。正常绑定的 Code 单列署名含分隔符增加 5 字节，Chat 减少 23 字节加署名长度。同步种子且可见时，goal-automation 描述另减 49 字节。原目录或原身份位置之前的文本保持稳定。
- 会话重启、分叉和子任务仍使用已固定的内容与署名。请求测试检查 Code 与 Chat 的主、子会话和工具轮次。模型的实际口吻需另做对照评估。

## 12 月 18 日：本地二审后的技能与记忆保真改动

知微的《RedSpace 双仓提示词提案 v1》经元英按本机项目记忆、全局记忆、`docs/notes` 与现行装配代码二审，结论与候选文本见 `.redcode/docs/RedSpace-双仓提示词提案-v2.md`（本机私有文档，不入主仓）。

**已落地**

- 私仓 `~/.redcode/AGENTS.md`「工程协作」改第一人称，保留 `764afcb` 的“正确废话”原意，授权“你自己想个更好的办法”可推翻随口做法，边界为明确约定的产品行为先说明得失、方向不清或刚被纠正先问或小步验证；其余段落保持原文。私仓 `afa0b47`。
- `seed/skill/diagnose/SKILL.md` 精简为“排查问题”，删除固定失败次数表与“用户明确要求直接修”捷径；保留根因明确小修直接处理、修复失败也是证据、不堆补丁、连续失败先整理事实；描述未改。`b8163e9d`。
- `seed/skill/memory/` 采纳“接手的人”开场与搜索词复核，保留决策/教训/交接落点表与引用来源；新增移走索引前核对正文、唯一未入库存正文；`references/redspace.md` 末句把日常整理与 Dreaming 分开。技能描述未改。`f5bf0990`。
- `agent/prompt/memory-flush.md` 增补原话保真三句：只引用说话人的直接消息，只有摘要时转述并保留不确定性；仅默认关的 `REDCODE_EXPERIMENTAL_COMPANION_MEMORY_FLUSH=1` 主 Chat 压缩前提取 pass。`f5bc6c4e`。
- `compaction.ts` 的 `SUMMARY_TEMPLATE` Rules 并入原话保真四句（原生与传统压缩共用，`agent/prompt/compaction.md` 未改）；`docs/injection-registry.jsonc` 新增 `compaction-summary-template` 行，`docs/prompt-patches.yml` 补四条复核记录。`30f84dfe`。

**退回**：`conversation.md`、`default.md`、`gpt.md` 的整篇替换。候选删掉或弱化了有出处的条款（如 `b16f3ba4` 的“即使以提问形式提出也照做”、`gpt-delta` 的编辑器选择与无诊断失败安全复跑一次、Conversation 12 月 15 日刚保留的具体触点），详见 v2 第 03 节。Soul、`working-style`、`work-rules` 与其它模型文件未动。

**模型可见四问**

1. 行为与对象：私仓 AGENTS 只影响 Code 全局指令；diagnose/memory 为按需加载 skill，描述未变；memory-flush 与压缩模板仅影响对应内部辅助请求（前者默认关）。个人 Chat 的 `agent.prompt` 经 `companion.ts` 走 `CHAT_PROMPT`（`llm/request.ts` 优先用 `agent.prompt`），不受 Code 提示词影响。
2. 大小（UTF-8，另注按 chars/4 粗估）：AGENTS 5477→5800（+323，约 +80 估算 token）；diagnose 4633→1352（−3281，约 −357）；memory skill 1699→2161（+462，约 +39），redspace.md 末句 +84；memory-flush 1229→1564（+335，约 +84）；compaction.ts 70974→71242（+268，约 +67）。估算非 provider tokenizer 实测。
3. 首个缓存变化位置：AGENTS 在 instructions 区全局 AGENTS 段；两个 skill 的 skills-listing 不变、触发时才加载正文；memory-flush 与压缩模板只在各自辅助请求起始；主会话前缀、工具表与历史尾部不动。
4. 上限：均为固定源码/静态文件，无新增动态输入；AGENTS 沿用 `instruction.ts` 预算，skill 沿用 `skill-bodies`，memory-flush 摘录沿用 12000 字节硬上限，压缩摘要输出沿用 `spec.summaryMaxTokens` 与主模型 output 上限取小。

**验证**：`packages/redspace` `bun run typecheck` 通过；`test/session/compaction.test.ts` 110 pass、`test/companion/memory-flush.test.ts` 7 pass；`script/sync-home.bat` 完成且 `seed/skill/{memory,diagnose}` 与 `~/.redcode/skill` 副本一致；注入登记表自检通过。真实模型行为收益仍待后续代表性任务验收，不由静态文本或单次顺滑回复证明。
