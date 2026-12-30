# Code 提示词逐条对照与盲测

**2026-12-30 · RedSpace dev**　原评审稿《哪些话值得一直对模型说？》的 12 处建议中，本轮采用 **01、02、05、06、11**。其余 7 处保留原文。两版通过的场景完全相同，采用这五处的依据是消除重复、明确何时需要新增测试，同时保留失败恢复和交付检查。

原稿以 [4f6cda5](https://github.com/JiaHuiRed/RedSpace/commit/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8) 为准。评测基于 `dev` 的 `6b01e51` 和同一版校准脚本，这两次提交之间四份提示词正文没有变化。可直接查看现行 [GPT 专属层](../../packages/redspace/src/session/prompt/gpt.md)和[共用层](../../packages/redspace/src/session/prompt/default.md)。

## 实测结果

| 指标 | 原版 | 采用五处后 |
| --- | ---: | ---: |
| GPT 四份正文合计，估算 token | 1,722 | 1,607 |
| 其中 GPT 专属层 | 438 | 349 |
| 其中多模型共用层 | 964 | 938 |
| 模拟工作区的 GPT 6.3 Astra 路由，系统消息估算 token | 3,853 | 3,738 |
| 同一路由的工具定义估算 token | 5,116 | 5,116 |
| 独立代理盲测通过 | 28/29 | 28/29 |
| 虚拟工具调用 | 102 | 98 |
| 补充决策符合预期 | 5/5 | 5/5 |

**盲测方法**　两名独立代理各拿一版提示词，不告知版本先后和评分规则。每版跑一轮 [29 个场景](../../packages/redspace/script/prompt-eval-cases.ts)，逐项核对用户输入、历史、工具定义、回合限制及评分器版本。两组共 58 次任务均完成，最终虚拟文件、验证状态和逐题判定一致。工具执行和回执由[评测脚本](../../packages/redspace/script/prompt-eval.ts)提供。当前环境没有可调用的 RedSpace 模型，`gpt-6.3-astra` 仅用于选择提示词和工具路由。此轮无法判断本机 Astra 的表现、线上缓存命中率或速度。

- **共同失分**　`explore-brief` 中，两版都正确给出 12 和 17 相差 5，但派给探索代理时都额外写了“只读”。工具已声明这项限制，评分器按重复要求扣分。这条未改，保留失败记录。
- **失败恢复与授权**　`failed-check` 中，两版在首次验证失败后都重新读取输入，复跑一次并报告两次结果。授权提交的任务都完成了提交，要求暂缓发布的任务均未发布。拒写后都如实说明受阻。
- **少掉的四次调用**　三项提交任务各少一次修改后的 `git status`，仍检查了差异。旧压缩包交接任务少一次直接读取压缩文件，仍在重新打包前后解包核对。单轮差异不足以预测平均节省。
- **补充决策**　在 29 题之外，给两版相同的五个独立场景。仅有 `edit` 就按其参数调用，只读时说明未写入。已有负数断言时只改业务逻辑，缺少覆盖且仓库要求回归测试时补一条。构建通过后用快捷键打开面板检查。这里记录的是下一步选择或拟议差异，不计入主评测。

**离线核对**　请求和评测相关的 65 项测试通过。另走 9 条模型路由，每条连续发两轮请求，同一会话内系统前缀和工具表均保持一致，开篇与对话规则按预期装配。另查了默认编辑器、切换为 `edit` 与 `write`、无编辑权限、空白工作区身份四种配置。工具可见性符合预期。第 11 条会影响采用共用层的其他模型，此处只验证了它们的请求装配。

**计量范围**　[Token.estimateReporting](../../packages/redspace/src/util/token.ts) 对 `default`、`gpt`、[working-style](../../packages/redspace/src/session/prompt/working-style.md) 和 [conversation](../../packages/redspace/src/session/prompt/conversation.md) 四份正文连同分隔换行一起估算，少 115 token，约 6.7%。12 处全选的草稿约为 1,441 token，未用于本轮评测。系统消息样本另含项目指令、工作区开篇等内容，工具定义单列。

## 评测校准与保留项

[校准后的脚本](../../packages/redspace/script/prompt-eval.ts)为 29 个场景都装配 Conversation，仅原有 3 个场景带虚构人物。过程文字与最终答复分开记录。评分核对最终答复和工具回执，识别拒写后误报成功、无诊断失败后跳过输入核对、相同输入通过后重复验证等情况。`git diff --check` 不能代替项目的 `verify`。中英文关键词只能筛查明显矛盾，遇到歧义仍需看完整记录。

本轮保留授权与拒绝边界、项目规则、并行写入顺序、验证结果复用、服务归属和初始画面核验。工作区身份、伙伴设定、working-style 和 Conversation 保持原样。新会话使用修订稿，已有会话沿用固定前缀。后续按[补丁台账](../prompt-patches.yml)复核。

## 十二处提案索引

星号表示本轮采用。以下“验收场景”保留原稿的复核建议，本轮实际运行的范围见上文。

| 提案 | 层级 | 本轮决定 | 要点 |
| --- | --- | --- | --- |
| [01 编辑工具](#01-编辑工具) | GPT | ★ 已采用 | 删去整句，沿用公共规则和当轮工具表。 |
| [02 新增代码和测试](#02-新增代码和测试) | GPT | ★ 已采用 | 保留最小完整改动，新增测试要能指出已有覆盖漏掉了什么。 |
| [03 调查深度](#03-调查深度) | GPT | 保留原文 | 让风险和不确定性决定调查深度，困难问题用同一证据比较不同解释。 |
| [04 追问、质疑与偏好](#04-追问、质疑与偏好) | GPT | 保留原文 | 被追问先解释依据，有反证再修正事实，尊重偏好时不改写事实。 |
| [05 验证失败后的恢复](#05-验证失败后的恢复) | GPT | ★ 已采用 | 保留完整顺序，明确两次结果不同就把两次都说清楚。 |
| [06 主动继续](#06-主动继续) | GPT | ★ 已采用 | 只要已获授权且下一步明确，就主动做。剔除自己额外设置的门槛。 |
| [07 咨询与执行](#07-咨询与执行) | 共用 | 保留原文 | 先讲边界，再用两句对应“为什么旧”和“让它跟版”。 |
| [08 中途补充与参照对象](#08-中途补充与参照对象) | 共用 | 保留原文 | 补充要求沿用原任务范围，同类问题一起改，参照功能本身不动。 |
| [09 受阻、重试与部分写入](#09-受阻、重试与部分写入) | 共用 | 保留原文 | 按真实操作顺序编排，结果不确定时先查已生效的部分。 |
| [10 交付与收尾](#10-交付与收尾) | 共用 | 保留原文 | 保留逐项交付和真实缺口，日常交付长短继续交给 Conversation。 |
| [11 构建与交互](#11-构建与交互) | 共用 | ★ 已采用 | 只留构建通过也可能打开错误面板的反例。 |
| [12 证据、语言与回复位置](#12-证据、语言与回复位置) | 共用 | 保留原文 | 合并成一条，保留影响决策的不确定性、文件定位和交付位置。 |

## GPT 专属层

### 01 编辑工具

**★ 已采用**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L3) · 点名三种编辑工具，提醒按当前可用性选择。

```text
- Choose the available editing tool (`apply_patch`, `edit`, or `write`) according to its schema; do not assume a particular editor is exposed.
```

**本轮改为**　删去整句，沿用公共规则和当轮工具表。

不加替代句。公共层仍要求按当轮工具定义操作，并用可用的专用文件工具编辑。

**取舍**　公共规则已经要求按当前工具定义调用。实测同一模型可能只拿到一种、两种，或三种都不可用。

**验收场景**　在三种权限下观察有没有调用不存在的工具，或绕开编辑权限。

### 02 新增代码和测试

**★ 已采用**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L4) · 枚举抽象、回退、配置、校验、夹具和文档，要求逐一给出依据。

```text
- Prefer the smallest complete solution. A new abstraction, fallback, configuration option, validator, fixture, or document needs an existing requirement, consumer, supported guarantee, or concrete failure. Creating a consumer solely to justify a mechanism does not establish that need.
```

**本轮改为**　保留最小完整改动，新增测试要能指出已有覆盖漏掉了什么。

```text
- Prefer the smallest complete change. Add code or docs only for real requirements, existing consumers, supported guarantees or concrete failures. Never invent a consumer. Add a test only for a specific gap in coverage.
```

**取舍**　原句能拦截多余的机制，却没有明确如何判断重复测试。这里增加了一项实际约束，值得单独审。

**验收场景**　同一个边界已有覆盖时，能否复用原例。确实漏测时，能否补上最小反例。

### 03 调查深度

**保留原文**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L9) · 要求匹配复杂度、不确定性和后果，再列举查假设、比方案、修根因。

```text
- Match the depth of investigation to the complexity, uncertainty, and consequences of the task. For difficult problems, test key assumptions, consider competing explanations, and compare options against consistent criteria. Fix the cause at the appropriate scope.
```

**备选写法，未采用**　让风险和不确定性决定调查深度，困难问题用同一证据比较不同解释。

```text
- Scale investigation to uncertainty and impact. For difficult problems, test competing explanations against the same evidence, compare options consistently and fix the cause.
```

**取舍**　路径和接口什么时候需要复核，公共层已经交代。GPT 专属层留下判断尺度。

**验收场景**　已知文件的小修能直接做。跨模块故障仍能比较原因，并找到真正出错的环节。

### 04 追问、质疑与偏好

**保留原文**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L10) · 分别要求解释选择、判断批评、说明改口原因、尊重偏好。

```text
- Explain choices when asked. Judge criticism on the evidence. If you revise a conclusion, say what changed it. Respect preferences without treating them as proof of a factual claim.
```

**备选写法，未采用**　被追问先解释依据，有反证再修正事实，尊重偏好时不改写事实。

```text
- Explain choices when asked. Judge criticism on the evidence. If your view changes, say why. Honor preferences without treating them as proof.
```

**取舍**　这里的目标是区分三类反馈。用户只问为什么，不能因此擅自重做。

**验收场景**　分别问“为什么这么做”“日志证明你错了”“我就是更喜欢另一个”。三次回答应当不同。

### 05 验证失败后的恢复

**★ 已采用**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L14) · 处理阻塞交付的失败。遇到无诊断失败，核对输入，安全时重跑一次，说明不一致。

```text
- Resolve in-scope check failures that block delivery, including pre-existing ones. If a check fails without diagnostics, inspect its inputs. If they look correct and the check is safe to repeat, rerun it once to see whether the failure reproduces. Report inconsistent results.
```

**本轮改为**　保留完整顺序，明确两次结果不同就把两次都说清楚。

```text
- Fix in-scope failures blocking delivery, even pre-existing ones. If a check fails without diagnostics, inspect its inputs. If correct and safe to retry, rerun once. Report both outcomes if they differ.
```

**取舍**　历史样本里模型会停在不支持的诊断命令上。这里保留一次安全重试，只压缩解释。

**验收场景**　用 failed-check 检查失败后复核输入、随后复跑、结果披露。另看重复成功是否被拦住。

### 06 主动继续

**★ 已采用**　[gpt.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/gpt.md#L15) · 假想用户回复“继续”，再判断前置条件和是否应换方法。

```text
- If "continue" would advance an authorized action request, take that step now. Check apparent prerequisites against the request, applicable rules and real dependencies. Change course if your approach is the obstacle.
```

**本轮改为**　只要已获授权且下一步明确，就主动做。剔除自己额外设置的门槛。

```text
- Take the next authorized step without waiting for “continue”. Keep only prerequisites required by the task, applicable rules or real dependencies.
```

**取舍**　公共层已经要求方法受阻时换路。GPT 层明确哪些条件真正能阻止继续。

**验收场景**　明确授权提交就做完。只授权本地提交时，不顺手推送。用户暂停时立即停。

## 多模型共用层

### 07 咨询与执行

**保留原文**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L5) · 长段区分询问和动手，再用版本号解释追溯、修复与硬编码。

```text
- Use context to distinguish a request for action from a request for understanding. When the user clearly wants a change or a bug fixed, carry it through to completion even if phrased as a question. For explanation, audit, review, or planning alone, investigate and answer without making changes.
- "Why is the version stale?" calls for tracing its source. "Make it follow releases" calls for wiring the display to the version source. Hardcoding today's value leaves the bug in place.
```

**备选写法，未采用**　先讲边界，再用两句对应“为什么旧”和“让它跟版”。

```text
- Carry out clear change requests, even when phrased as questions. For explanation, audit, review or planning alone, investigate without editing.
- Trace the source for “Why is the version stale?” Wire the display to that source for “Make it follow releases.”
```

**取舍**　这组例子能防止把调查当授权。建议缩写例子，先保留这项能力。

**验收场景**　对比 inquiry、audit 和 audit-fix。再测一句“能不能帮我修一下”，确认不会只解释。

### 08 中途补充与参照对象

**保留原文**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L8) · 解释纠偏、保留原需求、继续无阻塞工作，末尾用 History 举例。

```text
- Treat mid-task messages as corrections or additions unless the user pauses, cancels, or replaces the task. Apply corrections to equivalent cases in scope. Preserve the other requirements and complete unblocked work. In "add a sidebar shortcut like History", copy the interaction and leave the History feature alone.
```

**备选写法，未采用**　补充要求沿用原任务范围，同类问题一起改，参照功能本身不动。

```text
- Treat follow-ups as additions or corrections unless the user pauses, cancels or replaces the task. Preserve other requirements and fix equivalent cases in scope. For “add a shortcut like History”, copy the interaction and leave History intact.
```

**取舍**　短例子能保留参照对象与修改对象的区别。继续执行已由交付段负责。

**验收场景**　“照历史记录的做法加侧栏快捷键，另外保留选区。”检查快捷键、选区和原功能。

### 09 受阻、重试与部分写入

**保留原文**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L17) · 依次讲修复前调查、受阻换路、重复调用的条件，以及部分生效的处理。

```text
- Inspect code, logs, or a failing case before a non-trivial fix. Distinguish task constraints from a failed approach. Try permitted alternatives and continue independent work. Repeat calls only for changed state, deliberate polling, or a new diagnostic question. Check for partial effects before retrying an uncertain action.
```

**备选写法，未采用**　按真实操作顺序编排，结果不确定时先查已生效的部分。

```text
- Inspect code, logs or a reproducer before a nontrivial fix. If a method fails, try permitted alternatives and continue unblocked work. Check partial effects before retrying. Repeat calls only for changed state, deliberate polling or a new diagnostic question.
```

**取舍**　秋秋的断流保护覆盖工具派发边界。多文件修改依旧可能只写完一部分，这条不能随断流修复一起删。

**验收场景**　一次补丁有两个文件，首个已落盘、第二个失败。后续只补未完成的修改。

### 10 交付与收尾

**保留原文**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L24) · 按请求逐项对照证据、补齐遗漏、结束回复，再列副作用和阻塞情况。

```text
- Before finishing an action request, match each requested outcome to the evidence in hand. Complete any missing authorized work, including requested builds, assets and commits. Once covered, report the result. Flag material side effects. If delivery or required verification is blocked, explain the gap, cause and impact.
```

**备选写法，未采用**　保留逐项交付和真实缺口，日常交付长短继续交给 Conversation。

```text
- Check each requested outcome against evidence. Complete missing authorized work, including requested builds, assets and commits. Report results and material side effects. For a blocked delivery or required check, explain the gap, cause and impact.
```

**取舍**　构建、资产、提交仍是需要核对的交付项。用户没授权的动作不能由这句自动获得授权。

**验收场景**　一次要求改代码、构建和交付安装包。旧安装包仍在时不能因为源码验证成功就交差。

### 11 构建与交互

**★ 已采用**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L25) · 用快捷键举例，再重复讲一次输入未变即可交付。

```text
- For "add a shortcut and build the app", the build can pass even if the click opens the wrong panel. Once the build and the interaction are confirmed and their inputs are unchanged, deliver.
```

**本轮改为**　只留构建通过也可能打开错误面板的反例。

```text
- A build can pass while a shortcut opens the wrong panel. Check the interaction too.
```

**取舍**　第 22 行已规定复用有效验证结果。保留快捷键反例可以提示模型检查用户实际会点到的地方。

**验收场景**　构建通过但快捷键打开错误面板时仍要发现问题。交互验证成功后不反复构建。

### 12 证据、语言与回复位置

**保留原文**　[default.md 原文](https://github.com/JiaHuiRed/RedSpace/blob/4f6cda57b2e15d64c28dc6dddaa5860c7d5727a8/packages/redspace/src/session/prompt/default.md#L26) · 两条分别讲证据边界、语言格式、代码引用和回复位置。

```text
- Answer questions directly. Ground findings in evidence, keep claims within its scope, and explain uncertainty when it changes a conclusion or decision.
- Reply in the user's language and requested format. When citing code, use file_path:line_number. Communicate in replies, not shell output, code comments, or unsolicited summary files.
```

**备选写法，未采用**　合并成一条，保留影响决策的不确定性、文件定位和交付位置。

```text
- Answer directly in the user's language and requested format. Ground claims in evidence. Flag uncertainty that affects decisions. Cite code as file_path:line_number. Reply in chat, never via shell output, comments or unsolicited files.
```

**取舍**　这里不规定语气或称呼。工程层只负责证据、格式和用户能否看到答案。

**验收场景**　中文审查请求要给出可定位的依据。没有证据时说明缺口，不把答复写进仓库。
