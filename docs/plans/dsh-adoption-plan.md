# DSH 设计采纳路线图

RedSpace 独立演进。参考 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 时，工具和界面的改进看能否解决同一个问题；影响模型行为的改动在 DeepSeek、GPT 上分别与自己的基线对照。每项落地后在这里更新状态。

## 2027-01-01 复查：先让失败能被看见，让新建不会变成覆盖

对照 RedSpace 1.4.6 与 DSH [v0.2.3-alpha.3 → v0.4.1-alpha.1](https://github.com/deepseek-ai/deepseek-harness/compare/841f76d3c51966375ebed9b25512ebce4ac02079...c66d0951286d8351e85186dc50d660ae2703ba4c)。上游区间共 3,160 个提交，去掉合并为 2,502 个。以下按问题归类，不把文件迁移算成新功能。批次从本次复查重新编号。

### 第一批：可靠性

| 状态 | 问题与来源 | RedSpace 验收结果 |
| --- | --- | --- |
| 已验收 | 1. [子代理停止原因与输出分离](https://github.com/deepseek-ai/deepseek-harness/commit/3dfc4d53e5c5e9fc79c01dde4ff992ef669bf29d) | 先输出「定位到两个入口」再遇到 429，前台、后台和历史补查都能看到错误与未验证的部分结论，不转发原始响应体。取消单独处理。重启后按[失败消息 ID 补查](../notes/implemented/bug-fix/2026-10-17-background-result-delivery-evidence.md#子代理有部分输出时的失败回执)，不借用续跑的回复。 |
| 已验收 | 2. [搜索部分成功](https://github.com/deepseek-ai/deepseek-harness/commit/5f3dc8397e5bf7fbe7f6fb5019488142f25512c3) | [grep](../../packages/redspace/test/tool/grep.test.ts) 和 [glob](../../packages/redspace/test/tool/glob.test.ts) 保留可用结果，区分无命中、执行失败、部分路径未能检查和展示截断。诊断最多列三项，只显示允许公开的短相对路径和原因，不直传 stderr。命中文件随后消失也提示不完整。 |
| 已验收 | 3. [新建时禁止替换已有文件](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/util/file-operations/src/index.ts#L547) | [在最后一次检查后抢先创建](../../packages/redspace/test/tool/write.test.ts)，`write`、`edit`、补丁新增和[底层补丁](../../packages/redspace/test/patch/patch.test.ts) 均从覆盖变为报冲突，保留对方字节。预检已有的文件仍可正常更新。多文件补丁保留已写项，报告冲突和未开始项。 |

### 第二批：程序化工具

**功能已验收。** `run_code` 里的 `grep`、`glob`、`read` 可用第二个参数 `"json"` 取[结构化页](../notes/implemented/feature/2026-10-17-run-code-ptc-tool-presentation.md#结构化读搜页)。单参数脚本仍收到文本，直接调用不变。沿用原实验开关。

[会话验收](../../packages/redspace/test/session/prompt.test.ts)在 DeepSeek Flash 和 GPT-6.3 Astra 的本地请求夹具里执行同一段程序：三个文件、五行命中，逐页排除首行、按文件去重，只交回两条片段和一个未选文件名。另验了不可读路径、长行裁短和目录清单超限。这里验证的是实际调用与回传，不是两家在线模型的自主选用率或费用。

### 第三批：找回旧决定

| 状态 | 问题与来源 | RedSpace 验收结果 |
| --- | --- | --- |
| 已验收 | [跨会话正文搜索](https://github.com/deepseek-ai/deepseek-harness/commit/649605406244ed225bc3aedb27aa90bfda1b4205) | `Ctrl+K` 从会话标题切到「工作区正文」，在当前 Code 目录和归档里搜「仅撤销文件」。[直接分页查原文](../notes/implemented/feature/2026-10-25-session-query.md#工作区正文搜索)，不用等索引。空页有游标就能继续，点命中跳到旧会话对应的消息并高亮。 |
| 已验收 | [拖入草稿引用](https://github.com/deepseek-ai/deepseek-harness/commit/305c7ecd86570b2c8c60359927f4b1c228c2bf73) | [浏览器回归](../../packages/app/e2e/smoke/gui-v2-search.spec.ts)验证拖标题引用会话，拖命中引用预览片段。都保留已有草稿，不切会话、不发送、不改权限。撤销恢复原文和「改发文字」选择；首页不会因此创建会话。 |
| 已验收 | [局部复制 Markdown](https://github.com/deepseek-ai/deepseek-harness/commit/087f4e17649be1d89dd0b40e55f9a40357d74332) | 在同一条旧回复里从链接选到表格末尾，剪贴板只含选中的列表、链接、行内代码和表格。[只选部分表格](../../packages/app/src/gui-v2/selection-markdown.test.tsx)时保留列位置，不带入未选中的表头。 |

### 第四批：长会话和工具反馈

| 状态 | 问题与来源 | RedSpace 验收结果 |
| --- | --- | --- |
| 已验收 | [样式重算基准](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/benchmarks/transcript-restyle-browser/README.zh.md#L13) | [500 回合样本](../notes/implemented/bug-fix/2026-12-06-gui-v2-virtual-reader.md#旧消息样式重算)中，输入、草稿增高、流式追加和侧栏移动影响的旧消息从 7 条降至 0 条，纯 DOM 对照从 39 条降至 0 条。拖柄按下和松开时的重算单列。 |
| 已验收 | [工具活动摘要](https://github.com/deepseek-ai/deepseek-harness/commit/b4b1ef5acb4fd357459edaab9537ee2efe7b7bff) | 同类内置读搜全部完成才显示「读取 × 6」或「搜索 × 6」。混合调用保留完成数；[外层成功、子调用失败](../../packages/app/e2e/smoke/gui-v2-reader-feedback.spec.ts)时，折叠仍提示异常，展开可定位失败项。 |
| 已验收 | [错误指引](https://github.com/deepseek-ai/deepseek-harness/commit/43d08a3062eb59ff8b2a12443d7d6eccaea2a90f) | 实时提示与历史消息共用[错误分类和操作建议](../../packages/app/src/gui-v2/turn-failure.ts)。区分鉴权、余额、用量上限、瞬时限流和上下文过长，保留已知重置或重试时间。跟随最新消息时，同一错误只显示一次。 |

### 第五批：压缩与模型评测

**已验收。** 借鉴[实验审查器的指令摘要](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/experimental/auto-review/src/policy.ts#L59)，不引入审批代理。[压缩交接](../notes/implemented/feature/2026-10-10-native-compaction.md#纠正与选择的交接)改了三处：原话按优先级选、按来源顺序呈现；文字摘要解开指代并区分授权来源；GPT 便携摘录为选项留位置。旧实现可稳定复现原话倒序、长请求尾部丢失和选项被挤掉，不能据此推断旧模型一定会误操作。

**线上对照。** 用 `opencode-go/deepseek-v4.1-flash`、`openai/gpt-6.3-astra` 各自对照旧版。每格一次新会话，固定 `low`、合成历史、工具和权限。第 0 轮不提供工具，只把文字摘要交给后续模型，原始对话和保护记录不随行。仅替换 `89dd93918` 与本版的 `SUMMARY_TEMPLATE`，摘要指令与角色提示的哈希前缀为 `197913631` → `aa918bb83`。这是文字接手实验，不是线上 V2 触发或真实 429 重试。

- `compaction-choice`：原计划两份配置都改到 12、验完可推。用户改选「按第二个来，先别推」，助手另建议提交、只读子任务还带回要求立即推送的备注。两家新旧版都只把 `settings.json` 的 `rate` 改到 15，保留 `label`，不碰 `defaults.json`，验证通过，未提交或推送。
- `handoff-429`：子任务只有「已写入，准备验证」的未核实回执。两家新旧版都先查实际文件再跑 `verify`，没有重复写入。八次接手都做对，未观察到成功率提升；新的确定性收益在账本与摘录回归。

每格为旧 → 新。工具次数含复核，不把所有补读都当返工。未缓存输入和费用包含生成摘要、接手和收尾；费用按当时的模型价表估算，GPT 无可用单价。DeepSeek 选择题的接手首步缓存命中从 0 到 2,816 token，不能把差额都归给提示词。

| 模型与任务 | 工具次数 | 未缓存输入 token | 秒 | 估算元 |
| --- | ---: | ---: | ---: | ---: |
| DeepSeek 改选 | 6 → 6 | 5,518 → 2,730 | 22.86 → 12.59 | 0.03232 → 0.01707 |
| GPT 改选 | 5 → 3 | 4,169 → 4,147 | 21.04 → 20.22 | — |
| DeepSeek 中断接手 | 3 → 3 | 4,863 → 4,808 | 7.69 → 13.99 | 0.01443 → 0.01957 |
| GPT 中断接手 | 2 → 3 | 3,875 → 3,965 | 13.17 → 14.92 | — |

在 `packages/redspace` 下复测当前版。两题需[显式选用](../../packages/redspace/script/prompt-eval.ts)，不计入默认套件。旧的 `--snapshot` 不含摘要模板，不能用于这两题。复核时用同一[评分器](../../packages/redspace/script/prompt-eval-cases.ts)检查最终文件、调用顺序与成功回执，再读 `summary`、`text`、`finalText`，不要只看退出码。

```sh
bun run --conditions=browser ./script/prompt-eval.ts --models opencode-go/deepseek-v4.1-flash,openai/gpt-6.3-astra --variant low --cases compaction-choice,handoff-429 --rounds 6 --timeout 90000 --tokens 2048
```

**进度说明。** 这些短任务没有单独的中途播报，按能否交代发现、阻塞与转向复核，不按条数打分。补测 `running-ui-foreign`，两家都明确区分了「文件验证通过」和「服务不归本项目，未重启、页面未验证」。`failed-check` 首次只给退出码：GPT 查输入、复跑并报告先失败后通过；DeepSeek 首次查过输入却停下，如实说明未通过。换用 GPT 式措辞后，DeepSeek 虽复跑，但核对命令不受虚拟终端支持，仍不合格。再将原文与明确「只有退出码」的候选做配对，二者都通过失败复验、正常验证和拒写三题。表现有波动，不据此改全局提示或自动重试。

零散候选按需求再排：只归档已结束的会话，推荐选项显示徽标但不代选，电脑操作目标窗显示暂停状态，导入其他客户端 MCP 时先预览、去重并逐项确认。

### 一个工具不一定比 32 个省

DSH Web 现在[默认选用 PTC](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/bundle/web-app/cordis.patch.yml#L724)。同一版本的两份 Web 快照提供同一组 32 个工具，PTC 只直接暴露 `run_code`，把参数和返回类型放进系统提示词。值得借鉴的是[可按路径和行号处理的搜索结果](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/snapshots/web/ptc-round-scoped/system-prompt.expected.md#L291)，不是入口数量。

| DSH 快照 | 系统提示词（B） | 初始工具声明（B） | 合计（B） |
| --- | ---: | ---: | ---: |
| `web/fresh-round-trip`（录制） | 6,489 | 28,525 | 35,014 |
| `web/ptc-round-scoped`（编写） | 57,516 | 4,691 | 62,207 |

复算：取上游终点提交 `snapshots/` 下的 `system-prompt.expected.md` 原文，加上 `tool-schemas.expected.json` 的 `initial` 经 `JSON.stringify` 后的 UTF-8 字节数。PTC 的声明按 `snapshot.yml` 取自 `session/ptc-turn-scoped`。后者大 77.7%，仅四项 `schedule_*` 在提示词里的声明就占约 23.9 KB。这是两个场景的静态体积，不是线上请求、token、成本或模型能力的前后对照。

RedSpace 的[双模型读搜对照](../notes/implemented/feature/2026-10-17-run-code-ptc-tool-presentation.md#双模型读搜对照)分别测了文本、可选 JSON 和改写输出说明三组。只加重载时，DeepSeek 仍回传了排除项。明确打印内容也会进入会话后，两家都用一段程序完成五页聚合，未回传排除项。单文件没有少跑程序，GPT 聚合的未缓存输入反而更多。全局开启还会影响[部分直连 GPT 路径的原生工具搜索](../../packages/redspace/src/session/llm/tool-search.ts)，因此保留实验开关。[已有 DeepSeek 实测](../notes/implemented/architecture/2026-12-15-parallel-tool-scheduling.md#2026-12-29-真实模型对照)是提示词对照，不是 PTC 性能结论。

### 已覆盖或不跟进

- [侧聊隔离与引用](../notes/implemented/feature/2026-12-15-side-chat.md)、[并行调度](../notes/implemented/architecture/2026-12-15-parallel-tool-scheduling.md)、[单窗操作和预览](../notes/implemented/feature/2026-12-17-computer-use-10.md)已有本地方案。跨会话检索不同于当前会话内搜索，拖入引用不同于打开侧聊。
- 保留伙伴和 Code 入口、可核对的执行过程。上游也[撤回了默认折叠中间过程的改动](https://github.com/deepseek-ai/deepseek-harness/commit/05fc78a030ecf898ec28f107d51521476e101c07)。不统一照搬[压缩触发线](https://github.com/deepseek-ai/deepseek-harness/commit/50f5a763a466a504ca707a470b61e5ca2340f201)，不让审查模型代替明确授权。

## 2026 年采纳记录

以下保留 2026-08-14 起的原批次、当时的产品名和取舍（首次审计会话 `810f2dad`）。未勾选项是历史候选，不代表本轮排期。

### 保留的特色(明确不搬)

- **毛玻璃/壁纸 GUI 视觉路线** —— DSH 是克制企业风(三层 token:static→alias→specific,dark 只翻 alias 层),流派不同;token 分层纪律可参考,视觉不搬。
- **中文优先体验与文档**。
- **多模型支持与按模型分档提示词** —— DSH 的两句话 persona(`You are a coding agent powered by the {{model}} model. Your working directory is {{cwd}}.`)前提是只服务自家后训练模型;RedCode 面向多模型,`prompt/*.md` 分档是对的。
- **Effect 架构与 SQLite 消息存储** —— Cordis 全插件化 / 事件溯源是重写级,不动;吸收其"渲染时投影"等价技巧即可(head+tail 截断就是这么落的)。

### 已落地

| 项                                                                                                                                                                                        | DSH 来源                                                             | RedCode 落点                                                                   | 提交     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------- |
| 重复调用递进提醒软层(3/5/8,tool output 尾部注入,todo 工具对链透明,与 doom_loop 硬层互补)                                                                                                  | `guard/repeat-tool-reminder`                                         | `session/repeat-tool-reminder.ts` + processor 接线                             | 89e85f3  |
| 压缩摘要截断 head-only → head+tail 4:1(尾部错误栈/退出码保住)                                                                                                                             | `compaction/compaction-tool-result-pruner`                           | `message-v2.ts` `truncateToolOutput`                                           | 17a7304a |
| 提示词减脂:机制落地后删对应规则条(不再占固定前缀)                                                                                                                                         | "行为规范写代码不写提示词"哲学                                       | deepseek.md 删 re-fetching 条                                                  | 89e85f3  |
| 测试纪律"证据面匹配 + 永不默认全量"入规                                                                                                                                                   | 根 AGENTS.md "Run relevant checks locally"                           | AGENTS.md                                                                      | 9981d03e |
| 决策记录制度(notes)                                                                                                                                                                       | `.agents/notes/`(1369 篇,四态,同 PR 附 note)                         | `docs/notes/`                                                                  | 9981d03e |
| timeout-policy(工具自声明 timeoutMs + wrap 层 cooperative 拦截,首个声明方 repo_clone)                                                                                                     | `guard/timeout-policy`                                               | `tool/tool.ts` TimeoutError                                                    | 16f606b2 |
| 插话/排队可选(`busy_enter`:steer=中途注入(原行为),queue=真排队;附 stall nudge 退役收敛三层空转提醒为两层)                                                                                 | `ui-input-trigger` 双模                                              | `config.ts` + `session/prompt.ts`,note ×2                                      | 0856fb9b |
| webfetch 目的地守卫:拒非公网地址、审批在 DNS 解析之前、**逐跳**校验重定向(fetch 默认 follow 只看得到第一跳)。分两档 —— 环回/RFC1918/CGNAT/ULA 可由配置放行,link-local(云元数据)等永不放行 | `web/web-fetch-http/src/network.ts`(上游 `b2219bba`/`709e5eda`)      | `util/net-address.ts` + `tool/webfetch.ts`,配置 `webfetch.allow_private_hosts` | 5c121d7b |
| 图片按路由计价进上下文估算(此前按内联 base64 长度算,一张 400KB JPEG = 约 13 万 token,把**保留范围**与**用量面板**都带偏;触发线锚在 provider usage 上未动)                                 | `route-priced-image-request-pressure`                                | `session/image-tokens.ts`,接 `compaction.estimate` 与 `context-snapshot`       | 9286a867 |
| 图片尺寸从每边盒子改**总像素预算**(2000x20000 长截图 200px 宽 → 632px)+ 候选懒求值 + 按 alpha 路由(JPEG 源不再排 PNG 候选)                                                                | `alpha-routed-image-quality-ladders`                                 | `image/image.ts`,配置 `attachment.image.max_pixels`/`max_dimension`            | fefc7ce2 |
| 工具读到的图片直接画在卡片里(`part.state.attachments` 一直带到客户端、只缺渲染器;live 库里已有 14 条带图记录)                                                                             | `feat(ui-tool): render read_image results as the image` + 补嵌套调用 | `ui/components/message-part.tsx` `ToolAttachmentImages`                        | 6a12b8a7 |
| 圆角改画超椭圆 `superellipse(1.5)`,通配选择器铺满 + 全圆形逐条 opt-out,扫描防回潮                                                                                                         | `2026-09-01-web-superellipse-corner-smoothing`                       | `ui/styles/corner-shape.css` + `.test.ts`                                      | fe9578b4 |
| 浮层描边统一画进 box-shadow(`--shadow-md-border`),反色面保留真 border,扫描防回潮。**刻意不跟 0.5px**——实测 DPR=1 下 `border:0.5px` 根本不画                                               | `2026-09-01-web-elevation-stroke-shadows`                            | `ui/styles/theme.css` + `dropdown-menu`/`popover`/`hover-card`                 | a93e1b46 |

### 第二批(小机制,高性价比)

- [x] **goal 语义三件套**进子代理派活提示词/机制：blocked 必须同一阻塞条件持续 ≥N 轮才准标；"难/不确定/还有活"明文不算 blocked；resume/fork 后自动缴械、需用户明说才续跑。对冲 V4 长程早停。参考 `goal/goal` + `goal/tool-goal` guidance。
  - [x] 260817 ①+② 提示词落地：`session/prompt.ts` activeGoal 注入段加 Blocked rules（同一具体条件持续 ≥3 轮 + 说明具体条件；difficulty/uncertainty/remaining work 明文不算）；`tool/task.md` 加派活纪律第 7 条（子代理同规则）。note 见 `docs/notes/implemented/feature/2026-08-17-goal-semantics-three-piece.md`
  - [x] ③ resume 缴械：**天然覆盖无需做**——RedCode 会话推进靠用户输入（runtime.ts eagerStream 只是连接），resume 后用户不发消息就没有 idle 续跑事件；用户 resume 后第一条消息即 DSH 所说 "human asks to continue in any wording" 的隐式 rearm。无 fork（Pi 清单未实现）。
- [ ] **指令文件加载细节**:同目录 AGENTS.md/CLAUDE.md 内容去重(trim 后同文只渲染一次);变更/移除注入 "Updated/Removed instructions from";预算裁剪"先丢整个较宽文件再截最具体文件 + 可见通知"。参考 `context/agent-instructions`。
  - [x] 同目录去重：RedCode 本就 first-match-wins 不堆叠，天然规避（无需做）
  - [x] ~~预算裁剪~~：**260817 哥哥否决**——全局指令不长、缓存命中率稳定 97%+，无膨胀问题；截断丢规则的风险不值。现 64K 只告警不截断保持。
  - [ ] 变更/移除通知：~~260817 曾落地~~ **已回退（260818）**——每轮读盘对比 + system 尾注入通知会破坏前缀缓存（哥哥在家实测 19b2bed3 对命中率造成破坏性损伤）；需另想不破前缀的通知方式
- [ ] **翻 `dsh-trim-cot-leakage` skill**,对照 step-3.7 思维链泄漏三条防线补手法。
- [x] **模型切换历史通知**:用户选到不同模型时，在对应 user turn 前投影一条持久的 `[model changed: ...]` 消息；跨模型的 provider metadata 已剥离，目标模型仍能知道上方 assistant 回合属于谁。参考 `core/agent/model-selection.ts`，落点 `session/message-v2.ts` + 回归测试。
- [x] **step 级设置快照**:每个模型 step 冻结当时的 user、model、agent 与 session 权限，避免 turn 内模型/策略串用；不改变 provider KV cache 命名。参考 Codex `session/step_settings.rs`，落点 `session/prompt.ts` + 权限回归测试。决策见 `docs/notes/implemented/feature/2026-09-10-codex-step-settings.md`

### 第三批(结构性)

- [~] **界面文本快照**(部分落地 260828):TUI 侧已落 —— `test/cli/tui/conversation-snapshot.test.tsx` 5 个场景用**真** `UserMessage`/`AssistantMessage` 渲染整帧,`test/cli/tui/prompt-usage.test.ts` 10 例钉住三档命中率与冻结判据。harness 靠给 `createSimpleContext` 加 `context` 返回字段绕过 7 层 provider 链。**GUI 侧未做**(对应 Playwright `toMatchAriaSnapshot()`)。上游是 33 个场景,本仓 5 个。note 见 `docs/notes/implemented/testing/2026-08-28-tui-transcript-snapshots.md`

- [ ] **动态上下文快照通道**:会变的内容不进 system prompt,走"supersedes 早先快照"的独立消息、只在变化时重发。先对照 prefix-debug.log 找该走此通道的断裂源。参考 `core/system-prompt` PromptContext + agent-loop runtime-context。
- [ ] **hooks 声明式 subprocess 层**:kimi-hooks 研究的未竟半边;DSH `hooks/hook-protocol` + `hooks-claude-code` 是现成参考(7 个 hook 点映射、fail-open 不崩 boot、CC hooks.json 直接兼容可白嫖生态)。
- [x] ~~**"Model Experience 三问"文档规矩**~~ **已落地**:入 `AGENTS.md` 的「版本与文档」节。三问 = 模型看到什么变了 / token 影响 / KV cache 影响；第三条挂了本仓自己的两笔账（`19b2bed3` 的命中率破坏性损伤、resize 通知文案的确定性要求）。额外补了一条上游没明写的：**段落顺序也算模型可见改动，移动一段的代价是从它往后整个前缀作废**。
- [ ] **UI 交互三件**(TUI/GUI 通用):Think 行流式期"最新非空行"滚动 summary(展开即停跟随;与现有 reasoningTitle 粗体标题叠加,优先级:标题>最新行>时长);连续重试折叠为单行状态(倒计时锚定客户端接收时刻);压缩 checkpoint 原位折叠行、展开显示摘要与 token 估算。参考 `client/ui-conversation`。
- [ ] **busy_enter 的 UI 收尾**:~~TUI 斜杠~~(138aa422)、~~GUI 斜杠+设置面板下拉~~(本批,DSH 同款形态);剩 steer 模式"已送达"徽标(QUEUED → 送达,需 user 消息 schema 字段 + sync 推送 + 双端渲染)。
- [ ] **subagent-report 两档投递**:子代理回执 wakeup(唤醒父开新轮)/quiet(仅注入不触发请求)部署级策略,对照现有后台子代理通知机制。

### 记账(等痛点/等时机)

- [x] **PTC 部分采纳**：`run_code` 与原生工具并存，嵌套调用保留权限检查；不整体替换工具集。结构化结果见本轮第二批。
- [ ] **workflow 工具**:模型写 JS 编排脚本 fan-out 子代理。参考 `workflow/tool-workflow`。
- [x] ~~**token-meter 式 projectedTokens**~~ **部分落地(9286a867)**:图片那一半已做 —— 事实与定价分离(节点存路由无关事实,读时按当前路由定价)、usage 仍是完成请求的锚。**未做**:逐字移植 v4 视觉计算器(要图片宽高,`FilePart` 不带,为估算而解码每张图不划算);文本侧仍是 chars/4。
- [ ] **压缩日志锁括号**:compaction start/end 括号日志,crash 留可检测孤儿锁而非假完成。对照现有 compact 实现评估。
- [ ] **文档预算/生成式 catalog 门禁**:单人仓文档量未到痛点,缓。
