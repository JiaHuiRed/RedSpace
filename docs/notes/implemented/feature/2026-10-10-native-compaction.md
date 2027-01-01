# 原生压缩（native compaction）：DCP 选段、legacy 摘要与 Codex 检查点的整合

状态:implemented

## 问题

会话上下文压缩此前有三套并存机制，各自为政：

- **DCP 插件 compress**（主力）：模型自己选段写摘要，受保护原文机械拼回；但它是插件，独立仓库独立构建独立维护，状态在插件侧 JSON，模型不调就压不动。
- **legacy compaction**（兜底）：引擎确定性摘要，但摘要把媒体剥掉、工具输出截到 2000 字符，整段历史一刀切，细粒度证据全靠摘要模型转述。
- **Codex 的机制**（调研结论）：opaque 服务端压缩项不可审计不可移植，但其检查点持久化、待处理输入安全、模型窗口预算检查、"继承的上下文 ≠ 授权"值得吸收。

用户决策：把三者好的部分整合进原生 compaction，消掉插件这份维护。初版压缩钉在约 250k（用户确认：当时长任务缓存命中率仍能回到 98%+；超 300k 有注意力稀释的顾虑）。2026-10-12 根据 1M 窗口模型的实际使用，将兜底线调整为 400k、压后目标统一为 120k；当前值见文末更新。

## 决策

**一个账本/投影/提交/预算边界，两个摘要生产者。**

- **持久化账本** `session/context-compaction.sql.ts`（表 `context_compaction_block`，data JSON 存 Block）+ `session/context-compaction.ts`（同步内核：`commit`/`list`/`project`/`render`/`deactivate`/`invalidate`/`clone`/`read`/`search`）。原始 message/part 记录零改动——投影是查询期视图，摘要永远"历史交接、非新授权"，`deactivate`/`context_restore` 可完整回退。
- **模型生产者**：内建工具 `compress`/`context_read`/`context_search`/`context_restore`（`tool/context.ts`），沿用 DCP 的选段+保护语义（用户原文、受保护工具输出机械保留，`{{block:<id>}}` 嵌套拼接或 `condensedSummaries` 显式收束），回执走 `metadata.nativeCompression`，与既有 `request-evidence.ts` 的 DCP 回执同管道记账。
- **引擎生产者**：`compaction.ts` 的 `processNative`——预采样选段（保护最新真实用户请求），按压缩父消息中的模型与 variant 生成摘要，走同一个 `commit`；失败/取消不落投影。自动触发的重试豁免防循环（见后果）。
- **预算**：`config/native-compaction.ts`，`compaction.native.enabled` 默认 false——不打开时 legacy 路径逐字节不变。当前 `trigger 400k / target 120k / reminder 220k`，小窗口按配置比例夹取；`overflow.ts` 的 `ceiling`/`isOverflow` native 打开时改看 trigger，legacy threshold 退位不叠加。预警比例为 0.8/0.9，TUI/GUI 档位统一为 320k 黄、360k 橙、400k 红。
- **缓存结算**：账本修订版（活跃块 ID 的 sha256）挂在 `msgPin.nativeRevision`，修订变化时结算一次 msgPin/modelMsgs——不是每轮重置。压缩后第一次请求缓存命中率下降是正常成本（用户确认），长任务趋势收益为正。
- **互斥**：native 与 DCP 不能同管一个会话（`assertExclusive` 检查插件工具名冲突）；旧 DCP 状态用 `session/context-import.ts` 显式导入（严格校验当前持久化格式、活跃块、端点可证实，歧义/缺源/超预算全拒绝，幂等按内容指纹）。
- **生命周期**：fork 只整块克隆（源全被映射才拷），revert 删除消息前 `invalidate` 失效引用块。
- **原文修订**　借鉴 [StellarRealm 的检查点失效处理](https://github.com/ministar1/StellarRealm/commit/19b7820462a15ef1870ffc729fb46220ada612dc)。直接修改或删除历史分片、删除消息时，在同一事务内停用引用该原文的活跃摘要。保留在开头的原文也是摘要的依据。按块 ID 复用最近一组来源 ID，避免每次写入都解析摘要。普通续写不改变压缩版本，后续请求仍使用已有的版本检查和原文读取路径。
- **后台命令退出**　已完成的 `bash` 启动回执带 `backgroundJob`，其正文只说明进程已启动。稍后补写的 `exit`、`backgroundExit` 和 `backgroundStopped` 属于[进程状态](../bug-fix/2026-11-26-windows-background-console.md)，照常落库、刷新界面。提交前的来源指纹与提交后的原文比对都按启动时的状态比较；命令、输出、附件或其他字段有变仍按原文修订处理。前台命令的退出码仍是证据。

**安全边界**（对照 Codex 教训）：排队/steer 输入不是压缩边界也不进选段；未完成工具拒压；继承的摘要不授予新授权（模板+渲染头双重声明）；latest user 保护包含纯图片消息。

## 备选与否决理由

- **继续维护 DCP 插件**：否决——独立仓库、独立构建、状态旁路引擎，模型可见性与引擎演进脱节；维护成本用户明确想消。
- **仅依赖服务端密文的压缩**　v1 因无法审计和跨模型复用而否决。2026-12-28 起采用[本地账本加可选检查点](#codex-v2)，保留可读历史和原文。
- **替换 legacy compaction**：否决——native 默认关闭，legacy 继续作为未开启用户与回退路径；`processNative` 失败时任务标记错误并停止，legacy 硬压仅在用户显式切换模式后执行。

## 后果

- **同一次运行按账本版本限制自动尝试**：预检和实报共用 `nativeAttemptRevision`，成功提交改变版本后可再次触发。最后一条 summary assistant 带 error 时禁用自动触发，交还用户；重试结构性失败（预算配错、窗口太小）只会反复堆失败任务。纯续跑先拿新窗口实报，不在没有新输入时按冷估连续触发预检。
- **sourceHashes 记录但活跃块嵌套时不回验**：已知限制。普通提交靠实时指纹比对防陈旧，嵌套消费沿用父块快照；raw 在块生效后被第三方改动（绕过 revert）不会被发现。识别签名：嵌套摘要与实际原文脱节但 commit 不报错。
- **registry 在实例构建时读一次 native 开关**：会话中途改配置不会刷新工具表（工具 execute 仍按次校验），行为一致但表滞后。
- **导入器不迁移 DCP 的 nudge/economics/工具缓存**：只导压缩块本身；导入后统计口径从原生回执重新累计。
- **牵连**：`CompactionPart` 加 `native` 可选字段（旧数据兼容）；`filterCompactedOrdered` 对 native 标记不裁原文（账本拥有裁剪权）；SDK/OpenAPI 未重新生成（`native` 字段与 config schema 有公共面，发版前需跑两条生成命令）。

回链：`context-compaction.ts` 头注、`native-context.ts`、`context-import.ts`、`tool/context.ts`。

## 现场失败修复

- 旧会话三次摘要生成均成功，但提交被遗留 `running` 工具拒绝，错误为 `Cannot compress queued input or pending tools`。失败守卫原先放在 `NativeRuntime.project()` 之后，而投影恰好隐藏 native 摘要，导致守卫永远读不到错误。现提前到原始可见历史取证，回归覆盖连续两条新用户消息正常回复、摘要数量不增加。
- 当前诊断会话的 625 token 是摘要生成请求的输入，不是压缩后的完整上下文。固定前缀与工具定义触发预算时，历史本身低于 target，负的回收需求使选择器只取最初用户提问；摘要自然看不到后续进度，最终被 `Compression has no positive savings after protection` 拒收。随后正常请求实报 74052 token，原始历史未被替换。
- 自动选择器按连续可提交段搜索，queued/未完工具作为断点；先扣除 `protect()` 或已活跃块的机械保留正文，回收需求至少包含摘要预算，避免只抽受保护用户文字。纯图片的最新请求与 commit 使用同一保护口径。无法找到可回收段时，先写入带终态的错误摘要记录并结束本轮（跳过模型调用）；选择或提交失败均广播 `session.error`。保留「失败显式报错、由用户决定后续操作」的既有边界。
- TUI 上下文、模型与速率从非摘要主请求取数，仅由非摘要主请求更新它；会话累计用量统计全部 assistant（含摘要请求的成本）。625 显示不是丢失整段历史的证据。
- 现场只读回放：旧会话 586 条原始消息、274 条可见消息，新选择器选 144 条、估算可回收 150689 token；未选择 pending/running 工具或最新真实用户请求。当前诊断会话同样验证失败记录仍能被守卫读取。回放全程使用只读 SQLite 连接，与引擎写入路径和投影状态完全隔离。
- 验证覆盖 `native-context.test.ts`、`context-compaction.test.ts`、`native-compaction-budget.test.ts`、`compaction.test.ts`、`prompt.test.ts`、`sidebar-context.test.ts`、`transcript.test.ts`；按完整文件路径和 `--timeout 30000` 运行，类型检查走包脚本。并行初跑时既有 250ms 取消计时断言实测 278ms，串行重跑通过，未修改计时阈值。tsgo 崩溃时由既有脚本回退 TypeScript 5.9.3。
- 部署边界（初始配置）：本机 `redcode.local.jsonc` 当时使用 250000/160000/220000，DCP 继续停用；后续配置更新见文末 2026-10-12 记录。`bun run dev` 不带 watch，编辑不会热替换已加载模块；需重启 dev 才能应用源码与配置修改。真实 provider 上的压缩后续跑仍需新进程验收，不以只读回放替代。
- 后续截图里的提醒来自引擎保存的 `synthetic: true` 文本 part（metadata 为 `native_context_nudge.revision`），不是模型复述。用户消息和导出已经过滤 synthetic，助手 `TextPart` 渲染及复制路径却没有过滤。现共用 `isVisibleTextPart`，隐藏模型内部提醒并保留未标记 synthetic 的真实引用文字；不删除数据库 part、不改变模型输入或持久化日志。

模型可见四问：
1. 提示词、工具 schema/description 和保护记录的渲染文字不变；只纠正被选择的历史段和失败后的发送路径，原先仅最初提问的摘要输入现在包含可压缩进度。
2. 固定前缀增量为 0；变量历史用量随正确选段变化，没有新增固定注入。
3. 未成功提交时不改变投影和修订版；成功提交后仍由原有 revision 结算，从首个改变的历史位置起失效一次，不每轮重置缓存。
4. 无新增注入项；沿用 `max_messages`、`summary_max_tokens`、`summary_max_bytes`、`active_max_tokens`、`active_max_bytes` 等原有硬预算。默认单份摘要上限 16000 token（超过 10K）：保留长任务的路径、证据和未完成工作，仍按配置封顶，不新增无界内容。

- 提醒过滤之后又发现选段深度不足（现场复核）：IndexGraph 旧会话手动压缩显示 171k→150k（27.0s），但横条是历史粗估、完整请求实报 250,218→222,126 只降 11%。根因是两本账：触发按完整请求（usage ≥ trigger 250k），`selectAutomatic` 的回收需求却按历史粗估对照 target——`required = max(16k, 171k−160k+16k) = 27k`，7 条消息就满足提前收工；粗估 chars/4 低估 CJK（171k 估算 vs ~222k 实际历史），固定前缀（system+tools ≈ 28k）又不在账上。修法：`selectAutomatic` 增加可选 `currentTokens` 锚点（provider 实报 usage，取投影内最后一条非摘要 assistant 的 `tokens.context`，缺失退回粗估同旧），粗估与实报的偏差按统一比例 `total/measured` 归一，released 与 required 保持同单位。保护边界不动：latest user 仍不可压、queued/未完工具仍切断、commit 的 positive-savings 校验原样。本机覆盖层 target 同步压到 100k（用户确认）：250k 触发一次应换回约 150k 余量，仓库默认 160k 不变。测试：`native-context.test.ts` 新增锚点缩放直测（无锚 16 条 / 锚 100k 23 条），`compaction.test.ts` 新增完整请求口径用例（实报 60k 强制覆盖到第二条 completed，旧口径只会压第一条）；两文件 82 pass / 0 fail，typecheck EXIT=0（tsgo 崩溃按脚本回退 TS 5.9.3 复跑通过）。
- 模型可见四问：① 提示词/工具 schema/保护渲染文字零变化，变的只是被选中压缩的历史段深度；② 固定前缀增量为 0，变量历史随选段加深而减少；③ 未成功提交不动投影；成功提交仍由 revision 结算一次失效，不改变每轮重置行为；④ 无新增注入项，沿用既有硬预算。

### 大型编辑结果的提交校验

1.3.8 的历史读取为降低常规请求开销，对超过 8 KiB 的已完成 `edit`、`write`、`apply_patch` 结果省略 `diff`、`filediff`、`diagnostics`。如果压缩提交只拿这个视图与完整原文比对，文件没有再动也会误报 `Compression source content is stale`。

提交先按原有规则比较原文。只有指纹不一致时，才在同一写事务里用同一会话、同一条消息重走 `message-v2.ts` 的 prompt SQL 投影，再精确比较。两个视图都不符就拒绝，不能拿提交时的消息替换摘要输入。保护记录和 `sourceHashes` 始终来自完整原文。这里不改变历史瘦身、自动重试策略和原有读取权限。

12 月 28 日现场隔离回放：104 条可见历史，按 400k/110k 预算选中 78 条，其中 14 条省略编辑预览。修复前能复现误报，修复后同一份已生成摘要在保留和不保留开场两种预算下都能提交；78 条源指纹保留，可见历史为 27 条。回归见 `packages/redspace/test/session/context-compaction.test.ts`，覆盖真实输出、保留字段变化及原始指纹一致性。

## compress 退役（同日第二批）

- 模型侧 compress 工具整体移除：压缩生产者只剩引擎 `processNative` 与 `/compact` 手动入口，`context_read`/`context_search`/`context_restore` 三工具保留。`assertExclusive` 冲突名单不变——DCP 或用户插件再注册叫 `compress` 的工具仍拒绝共存。实测退役前工具定义（id+description+JSON Schema）序列化 1101 字节 ≈ 275 token，即 native 开启时的固定前缀净减量。
- 「逼近提醒」（`[Context notice, not a user request] … Use compress…`）随工具退役停止生成：它是给模型的手动压缩指引，没有对象就只剩干扰；`message-v2` 对旧会话遗留的提醒 part 在出站副本剥离（判据 `synthetic && metadata.native_context_nudge`），原文、账本指纹、TUI 过滤与导出行为不变。
- 模型可见四问：① 工具表少 compress、旧提醒不再入模，context_* 三工具 schema 不变；② native 开启固定前缀 −275 token、关闭 0；③ 均在新进程生效，工具区前缀失效一次属预期，账本 revision 不因此变化；④ 无新增注入项，净删除。
- 顺带修正 `test/session/message-v2.test.ts` 存量断言：RejectedError 文案改为 "The question was dismissed" 时测试未跟更（git show HEAD 证实红灯先于本批存在），按现文案对齐。

## 2026-10-12 更新：压缩继承主模型与预算线调整

### 问题

固定 Step 5 摘要模型会把一次压缩切到另一供应商/额度通道，增加等待与额度不足的风险；而用户希望当前上下文由当前主力模型直接处理。

### 决策

legacy 与 native 压缩都从触发压缩的父 user 消息读取 provider/model。`SessionCompaction.create` 保留 user model variant，native 与 legacy 摘要记录同一 variant。`agent.compaction.model/variant` 不再参与模型选择，live 与 seed 配置移除固定 Step 5 覆盖。当前预算为 trigger 400000、target 120000、reminder 220000；TUI/GUI 预警线为 320k/360k/400k，native 比例 0.8/0.9。

自动压缩沿用触发轮的选择。手动压缩在确认时取输入框选中的提供商、模型和思考档位，随 `session.summarize` 一起提交；后台排队不再重选。用量环仍报告上一步实测，只有选择框没有指定模型时才沿用那一步的模型。这样慢请求被停止后可以直接换模型压缩，不用先发一条消息刷新读数。

### 备选与否决理由

- **继续使用独立 Step 摘要模型**：否决——用户明确希望避免等待与额度分流，并由处理当前上下文的主力模型完成摘要。

### 后果

压缩成本与耗时由当前主力模型承担；同一会话的模型与 variant 保持一致。压缩配置和代码修改都需重启引擎生效。`test/session/compaction.test.ts` 71 pass，opencode typecheck 通过。

## 保护预算收敛与超限降级

### 问题

`carryProtected()` 原先只计算记录正文，不计算来源标签与分隔符；遇到一条装不下的记录就结束遍历，后面能装下的小证据也被丢弃。同一次提交消费多个旧块时，每块各拿一笔 `retained_max_tokens`，总携带量能超过该值。选段侧 `retainedTokens()` 又按旧块的全部保护记录估算，与提交时的预算携带不一致。

新选段提取的保护记录不受继承预算约束，仍可能让 `checkActive()` 拒绝整个提交；摘要请求已经付费，但投影完全不缩。此前“携带 ≤20k，因此整个压后 floor 有常数上界”的判断不完整：20k 只约束继承记录，新保护记录与未消费的活跃块必须另按全局 active 预算核算。

### 决策

1. **完整渲染口径的共享携带预算**：同一个新块消费的所有旧记录共享 `retained_max_tokens`，来源标签与分隔符计入预算。用户原文优先，同类按原始来源顺序取最近记录，不按 messageID 字典序猜时间。装不下一条时跳过它，继续尝试后面的整条记录；不截半条。选段侧对旧锚点调用相同的携带策略，普通新消息仍按其完整保护记录估算。
2. **active 超限时可控降级**：仅引擎 `mode: "auto"` 在完整投影超过 `active_max_tokens` 或 `active_max_bytes` 时，预算携带本次新块的保护记录。先为未消费的旧块及新摘要预留空间，再以用户原文优先、同类最新优先的顺序装入整条记录；过大项跳过。未消费的旧块不改，摘要不截断，最新真实用户请求、排队输入与未完成工具的保护边界不变。摘要加未消费旧块本身装不下时仍显式失败；导入模式保持严格拒绝。

净收益校验在完成预算收束之后进行，所有校验通过才写入块与消费关系。减少保护投影时写 `native compaction protection reduced to active budget` WARN，只有会话 ID、记录数量与 active token/byte 数，不记录正文或认证信息。原始 message/part 不改，已消费块仍存档；退投影的旧记录可从旧块或源消息读回，新记录从源消息读回。恢复父块后旧块重新激活，最后可恢复完整原始历史。

### 备选与否决理由

- **加窗口计数器当作收敛修复**：暂缓；计数本身不会缩短 `sourceMessageIDs` 或保护正文。
- **给 shortfall 判定放宽 95%**：暂缓；当前原生路径无论 shortfall 与否都提交 best-effort，放宽只会减少日志，不会增加回收量。DCP 的覆盖率规则针对其物理封顶后的可压账本覆盖，不等于原生 `released / required`。
- **删除原始历史、截断摘要、修改未消费的旧块**：否决；破坏回读或回滚，以及既有缓存 revision 边界。
- **把所有新保护记录都压进 20k 继承预算**：否决；新证据在 active 预算允许时继续逐字保留，只有实际超限才退投影。

### 后果与验证

两个新失败用例先在旧实现上复现：过大继承项阻断小证据；新保护输出超限导致提交失败。覆盖完整渲染预算、多旧块共享预算、token/UTF-8 byte 独立超限、未消费块不改、导入严格拒绝、摘要自身超限仍失败、原文回读与恢复。

最终五套件（context-compaction、context-import、native-context、native-compaction-budget、compaction）121 pass / 0 fail，449 expect；opencode typecheck、版本一致性及 `git diff --check` 通过。

收尾补充两个边界回归：故意反置 messageID 字典序，确认携带的是实际较新的用户来源；同次提交两段新历史，确认 active token/UTF-8 byte 预算按两块总和计算、优先保用户及较新工具证据、被退投影的原文可读回。补测后 context-compaction 单文件 14 pass / 0 fail、128 expect，typecheck 通过；本批只补测试，不改变已重编的运行时代码。

连续八个工具任务窗口走真实 `Session` / `ContextCompaction` 账本路径，检查每轮 active 投影不超过 512 token / 1600 byte，当前请求保留、原始消息逐项不变、读回成功、重复提交幂等，最后逐层恢复原始历史；三次重复共 24 轮通过。此处结果来自隔离测试数据库与固定摘要，用于验证账本与投影正确性；缓存命中率与额度收益需以真实供应商任务实测为准。源码需重编重启后，真实任务再观察降级 WARN、压后实报用量和恢复轮命中率。

模型可见四问：
1. 提示词、工具 schema、摘要头、保护记录标签原文都不变；变化是过大历史的保留集合及摘要输入选段估值。
2. 固定前缀增加 0 token；变量历史在预算收束时减少，没有新增注入文本。
3. 成功提交仍通过新块 ID 更新 revision，从首个变化的历史位置起结算一次缓存；失败不改投影，不触碰未消费旧块或每轮固定前缀。
4. 无新增预算字段或无界注入；沿用 `retained_max_tokens`、`active_max_tokens`、`active_max_bytes` 和原有摘要、消息、块数上限。默认 active 上限 80k token 仍是长任务证据的既有配置预算，不是本次新增的固定前缀。

## 阶段耗时取证

用户观察原生压缩比 DCP 等待更久。现场日志的一次 GLM 摘要从 11:51:02 的模型流到 11:53:14 的缓存结算约 132 秒；已有 `llm.ttft=6415ms` 是首个协议事件，不是首次非空内容。总耗时不能直接归因于模型或本地处理，因此先补观测，不换模型、不缩摘要预算、不改选段或工具输出裁剪。

`processNative` 每次终态写一条 `native compaction stages` WARN，GUI 的 WARN 门槛也能落盘；只写固定数量的 ID、状态、毫秒与计数，不写提示词、摘要或认证内容。用单调时钟量阶段，异常或取消由 `Effect.onExit` 保留已观测记录，不新增持久化 schema 或 SDK 字段。

| 字段 | 口径 |
| --- | --- |
| `queue_ms` | compaction user 标记创建到 processNative 进入；含调度及上游准备，不声称是精准的触发检测时间 |
| `stages_ms.setup` / `projection` | 解析配置、agent/model；原生历史投影 |
| `selection` | 摘要消息建档、账本读取与选段 |
| `processor_setup` / `conversion` | processor 创建（含初始快照）；消息转模型输入 |
| `request` | 整次 processor.process，含流事件处理、用量归档、重试等待与 cleanup |
| `commit` | 摘要读取、校验与账本提交 |
| `metrics` / `finalize` | 压前/压后估算及标记落盘；继续通知、事件与 compact.post |
| `total_ms` | 原生处理入口到终态，包括旧 UI duration_ms 未覆盖的后续收尾；不改旧字段语义 |

`model_ms` 是 request 阶段内的观测，**不能和主阶段重复相加**：

- `first_event`：首个流事件；`first_content`：首次非空 text-delta 或 reasoning-delta，空 delta 和 start 事件不算；未观测到为 null。
- `stream_complete`：finish 事件到达；包含逐事件本地处理，不当作纯供应商计算时长。
- `event_handling`：成功完成的流事件处理累计时间；含增量落盘、插件、快照与用量归档。抛错事件的部分处理不计入此子项，但仍包含在 request / total。
- `usage`：step-finish 处理（含快照、计费与持久化）；`cleanup`：processor 收尾。两者与 event_handling / request 有包含关系。

另记请求尝试次数、选段消息数、实际摘要 UTF-8 字节、账本 output/reasoning token 数。失败前没发生的阶段不补造数值；没有模型请求时模型时间为 null，attempts 为 0。失败终态另记有限错误 tag（typed error 的 `_tag`/`Error.name`，或 `Interrupted`/`Defect`/`UnknownFailure`），不写错误正文或堆栈。原始消息、压缩投影、预算及模型输入保持原行为。

定向回归使用真实 SessionCompaction 和 SessionProcessor，只脚本化 LLM 事件流：覆盖成功阶段、保护历史拒绝且不发请求、空 delta 不被当成内容；compaction 与提示词路由三文件 87 pass / 0 fail，opencode typecheck 通过。计时 matcher 对深拷贝做匹配，避开本机 Bun 1.3.14 `toMatchObject` 用 asymmetric matcher 改写原记录的行为；临时打印已删除。

模型可见四问：① 提示词、工具 schema 和输出协议不变；② 固定前缀增量 0；③ 不改变 KV 前缀或 revision 结算；④ 没有新增模型注入项，既有摘要、保护与 active 预算不变。日志字段数固定，无正文载荷。

部署边界：源码需要重编重启。此次改动仅建立计时反馈指标，压缩提速效果与端到端收益留待新进程的真实任务验证。

## 中断恢复与状态可见性

### 现场证据

会话 `ses_ffe5ecd1d1526ffeW9F9LdqzuXCGiw` 的 13:33 摘要在 13:39 因流静默 120 秒停止；随后 13:39 的 GPT 请求及 13:41、13:43 的 GLM 请求都仍是 compaction，而非正常助手回复。数据库保存了后三条用户消息、四条未提交的摘要终态；第一条为 `UnknownError`，后三条为 `MessageAbortedError`，均有 `time.completed`、无 `finish`。取消只说明终止结果，用户因看不到进展而主动取消，不能将其归为模型故障。

这四次没有新块落入 `context_compaction_block`；此前 12:54 的块仍活跃，原始历史没有被删除。只读回放真实 `MessageV2.latest()`，修前仍返回旧 compaction task，修后为空；不是数据库死锁，也不是用户消息没保存。

`latest()` 原先只用 provider `finish` 判断任务是否越过执行边界；中断摘要没有该字段，旧标记永远 pending。`nativeFailed` 仅挡新自动触发，挡不住旧任务调度。调度又用最新用户作为摘要 parent，导致新消息被用于重跑。TUI 隐藏 compaction assistant，分割线只用 session 级 `time.compacting` 和成功 token 数：失败后没有持久终态，重跑无独立可见反馈，旧成功横条也会被 session 标志覆盖。

### 决策

- 已落 `error` 且 `time.completed` 的 summary，只结束其 parent 对应的 compaction task；完成事件由真实执行路径产生，其余 subtask、后续手动 compaction 与未完结的可恢复任务均保留原状态继续管理。会话修复通过正式恢复入口完成。
- TUI 直接读取现有摘要的 error/time 和成功 token 记录，显示进行中、成功、失败、已取消或未完成。错误原因持久可见，展开显示详情；折叠预览按 Unicode code point 截断，避免切开代理对。marker 已创建但压缩 process 尚未开始时用中性 `Compaction`，不提前报「未完成」。部分摘要标记为未提交草稿。只给当前 checkpoint 标进行中；输入区常驻显示压缩阶段、真实摘要模型与计时，结束后消失。无需新增公共字段、数据库迁移或 SDK 生成物。
- 缓存核验发现 `prompt.ts` 在查询锚点前已保存本轮空 assistant，旧谓词每次先命中零用量占位，实报优化实际退回粗估。现改为按提交时间逆序查找实报，并同时满足 provider/model 与最新活跃块一致、提交时间晚于该活跃块的条件；找不到符合条件的实报时回退粗估，触发线判断只使用该有效实报。触发线、目标、摘要与保护预算不改。

### 验证口径

失败用例先复现：两种无 finish 终态仍出现在 tasks；两条新用户消息返回 summary 而不是正常回复。修后覆盖终态错误与取消、新标记及其他 subtask 保留、未完成摘要可恢复；真实 SessionCompaction/SessionProcessor 与脚本化 HTTP LLM 走 provider error 和主动取消，确认终态落库、compacting 清除、下一条请求正常回复。额外覆盖零用量占位、切换模型又切回、真实账本提交后的用量代边界。

OpenTUI 真组件渲染与鼠标点击覆盖失败/取消无 finish、原因持久显示及展开、草稿标签、未完成不误报运行中、新压缩不覆盖旧成功或未完成线，以及常驻指示随启动/结束变化。没有调用真实供应商、没有修改现场数据库；源码重编重启后的旧会话续跑仍是部署验收边界。

### 上个会话缓存核验

按数据库逐 assistant 消息统计非摘要主请求，缺用量不当零命中；分母为 `tokens.context`，不是仅未缓存的 `tokens.input`：

| 主模型 | 有 context 的请求 | 累计 context | cache.read | 加权命中率 |
| --- | ---: | ---: | ---: | ---: |
| GLM-5.3-Flash | 195 | 31,509,913 | 31,234,880 | 99.127% |
| GPT-6.1 Sol | 65 | 16,339,140 | 15,181,568 | 92.915% |

摘要另计：GLM 成功摘要 101,773 输入、0 读取；GPT 成功摘要 111,234 输入、111,104 读取。未完整回执的失败/取消请求不能并入命中率。

GPT 四个零命中主请求中，11:55 首次换模型、12:54 压缩后的首次主请求是预期冷启动；另有 11:56 与 12:55 的完整原始 usage 显式 `cached_tokens: 0`。12:55 这次日志证明 system/tools/parameters 不变、history append，不能归为 SDK 缺字段假零，也不能据此确定具体哪层服务端路由失效。

`7ff5acb6` 的三态和 transport 取证在实跑日志中可见；`4d1234c1` 的触发锚点代码已装，但存在本次复现的占位遮蔽，不能用高合计命中率宣称该路径有效；`4b8560ad` 的保护携带代码在位，本会话没有 active-budget 降级 WARN，两次成功压缩本身不证明降级分支实跑过。压缩前后 343,299 → 222,380 的完整主请求输入说明历史确实减少，不等于任一单独优化的因果证明。

模型可见四问：
1. 提示词、工具描述/schema、摘要模板、正常请求输出协议不变；变量请求路由从旧摘要重跑恢复为用户正常轮，自动压缩的触发判断使用正确实报。TUI 文案只到客户端，不进入模型。
2. 固定前缀增量为 0，模型注入项与上下文内容保持原样。
3. 缓存布局与 revision 结算规则保持不变：成功压缩按原 revision 结算，失败/取消仅回滚事务。服务端缓存命中率以实测 usage 观察为准。
4. 无新无界输入；沿用 summary/messages/active/retained 原有硬预算。错误原因的展开属于客户端显示，不注入模型；无需公共 schema 或 SDK 变更。

最终串行验证：message-v2/prompt 两文件 133 pass / 13 skip / 0 fail、404 expect；TUI compaction-fold 10 pass / 0 fail、30 expect；opencode typecheck 在 tsgo 崩溃后回退 TS 5.9.3，通过。两文件首轮 PTY 执行曾在已有 `reserved queued messages stay editable only after release` 测试触发 Windows `taskkill` 启动 `uv_spawn EUNKNOWN`，单跑和最终串行整文件复核均通过，未改该测试或进程实现。上个会话遗留的 budget/compaction/system 路由四文件 94 pass、core 锁两文件 27 pass，core 与 scripts 类型检查通过；预算 CLI 从 repo/package 两个 cwd 得到相同 25,841/32,768 字节，pre-push Git Bash 语法与版本一致性检查通过。未执行整套 pre-push、真实 provider 续跑、重编、提交或推送。

## GUI 四态状态补充

GUI 时间线复用相同的 compaction marker、summary `mode`/`parentID`、error 与 `tokens_after` 判据；成功显示 tokens，失败/取消显示原因和未提交标记，未完成与进行中区分。composer dock 复用 `session.time.compacting`，显示 spinner 与经过时间。与 TUI 一样，marker 先创建而 process 尚未启动时使用中性标签；`TurnDivider` 缓存 key 同时包含 `state` 与 `attemptStarted`，避免状态仍为 incomplete 时沿用旧行。

验证：GUI 状态 helper 14 pass / 0 fail，timeline 数据 40 pass / 0 fail，session context metrics 29 pass / 0 fail；packages/app、packages/ui typecheck 通过。OpenTUI compaction-fold 12 pass / 0 fail；原生压缩 72 pass / 0 fail；packages/opencode typecheck 通过。未重启 app/server，未做真实浏览器视觉冒烟；新 UI 实际显示仍需宿主侧运行确认。

## 忙时手动压缩后的续跑

现场在主请求的工具检查尚未返回时创建 `auto: false` 标记。工具完成后摘要成功提交，日志返回 `status=continue`，下一次 loop 却把摘要的 `finish=stop` 当成原任务完成，立即退出。数据库中原主请求仍为 `tool-calls`，压缩没有失败，检查进程也没有被压缩终止。

native 与 legacy 共用 `hasUnfinishedTurn()`：排除当前标记、旧压缩产物及未领取队列，按真实用户与普通 assistant 的时间、finish/error 和本地工具记录判断是否还有工作。成功压缩且原轮未完成时，复用现有有界 `compaction_continue` 通知；已完成或报错的原轮不凭空开工。失败、取消和未提交摘要仍不续跑，不改变取消、重试、选段及预算策略。

261014 Red 收紧 `stop` 分支：只认**待回传**的本地工具（`pending`/`running`）。原判据只查「有没有未标记 `providerExecuted` 的本地工具记录」，`completed`/`error`（工具结果已回传、模型主动收尾）也会被判成未完成，从而在手动压缩后凭空续跑一轮。该组合在正常数据流不可达（含 tool part 的 assistant 其 `finish` 必为 `tool-calls`），属防御分支，但判据与「待回传」措辞不符。现按 `state.status` 区分，并补 `finish=stop` × `completed`/`running` 四态用例（completed 不续跑、running 续跑）。出处：[seven-commit-review](../../archived/bug-fix/2026-10-14-seven-commit-review.md)。

回归先复现两个未完成轮次缺少通知；修后四个 native/legacy × 忙/闲用例通过。真实 HTTP fixture 另覆盖工具调用进行中排入手动压缩，确认两条路径均发出摘要后正常任务请求、返回普通助手答复，而非返回摘要作为最终答复。仅使用隔离数据库与本地服务。

后台受理只登记会话任务并显示进度，压缩标记由领取任务的 runner 写入。当前轮在下一步领取；若提前结束，后继 runner 接手尚未领取的任务。领取前取消不写标记；已领取的压缩不自动重试，去重在摘要结束时释放，不等续跑结束。SDK 默认同步路径不变。

模型可见四问：① 通知原文和摘要模板不改，只把既有续跑通知用于忙时手动压缩；② 固定前缀增量 0，变量历史增加一条既有固定短通知；③ 成功提交仍按原 revision 从改写历史处结算，不新增逐轮重置；④ 通知长度固定，摘要、消息、active/retained 硬预算沿用既有配置。

## 2026-10-26：提交并发与失败指标

### 现场与复现

同一会话 09:15、09:19 两次摘要都正常完成，但 `context_compaction_block` 的 INSERT 抛 `DrizzleQueryError`，未提交；09:21 第三次成功，主请求实报 393653→128139。第一次失败后继续发送旧历史，TUI 却仍展示 381059→382065、“净增加 0%”。旧代码 `String(error)` 丢失嵌套 SQLite cause，不能据现存记录断言历史两次一定是锁竞争。

隔离测试将真实 Session 历史复制到临时文件数据库，调用真实 `ContextCompaction.commit`，在事务先读之后由独立 SQLite 连接提交另一笔写入。旧实现稳定复现 `DrizzleQueryError → SQLITE_BUSY_SNAPSHOT / errno 517 / database is locked`。已有 `busy_timeout=5000` 不能等待一个已失效的读快照变新，盲目延长等待或重跑模型都不是修法。

### 决策与边界

- 数过同形写路径：`commit`、`deactivate`、`invalidate`、`clone` 共四条独立账本写事务统一显式采用 `behavior: "immediate"`，读取前取得写锁，沿用现有 busy timeout；嵌入既有父事务时仍遵循原父事务语义。事务行为仅在这四个写路径显式指定，全局数据库默认值与既有重试、超时参数保持不变。
- 提交失败归为现有 `UnknownError` 并保留原始 cause，与上下文超限错误明确区分。持久消息和单条 `native compaction commit failed` 日志最多记录四层错误名、code、errno、首行原因（每层 name/code 各限 64 字符、原因限 256 字符，循环 cause 终止遍历）；错误详情仅包含这些安全元数据，SQL query、params、摘要和原始正文统一省略。
- 失败时完整回滚事务并保留未提交摘要供查看，重跑或切换 legacy 由用户显式发起；选段、净收益、保护记录与 active 预算阈值保持严格执行。
- TUI 先判断错误：失败/取消统一展示“未提交”，压后值、净增减与“被取代”状态仅在压缩成功落账后渲染。成功请求的实报统计保持原逻辑。
- 同文件的多段幂等回归暴露既有换位：首次按 ranges 顺序返回，重放却按随机 UUID 排序，约半数会换位。幂等查询改用同批插入顺序（SQLite rowid），不新增字段、不改原始历史。

### 验证

- 并发用例修前读到确切 517；修后账本成功提交、另一连接在写锁期间得到 `SQLITE_BUSY`，事务结束后其写入正常完成，原始消息不变。
- 真实临时 trigger 强制 INSERT 失败，验证 SQLite 原因与错误码同时进入持久消息和日志、SQL/摘要不泄漏、无半截 block、只请求一次模型。
- 账本测试 16 pass、压缩流程 81 pass；TUI 真实 UserMessage 展开渲染 17 pass。失败帧为“Compaction 失败 / 未提交的摘要草稿 / 压前最近主请求实报 381,059 tokens · 未提交”，无净增减或压后首个请求数字。opencode typecheck 在 tsgo 崩溃后自动回退 TypeScript 5.9.3，通过、退出码 0。

模型可见四问：① 运行时代码不改 system、工具 schema、摘要模板、投影渲染和正常请求原文，仅修正提交事务和客户端错误；项目 MEMORY 另删除已解决的 flaky 状态、改正文来源说明（见 Memory V4 note）；② 运行时不新增固定前缀，MEMORY 文案变化的精确 token 差未测；③ 成功仍由既有 revision 结算，失败不提交投影、不重置前缀，MEMORY 字节变化只影响新会话该段及之后的前缀；④ 无新增自动注入项，错误诊断有上述四层/逐字段硬限，不记录 SQL 参数或无界堆栈。源码需重新加载才能应用；隔离复现不能追认旧日志中已经丢失的底层错误码。

## 2026-11-04：前缀复用不能越过执行与选段边界

### 复现

当天新增的前缀复用存在三个相互独立的问题：

- `processNative` 把主请求工具对象原样交给 LLM。processor 已有 summary 工具事件拒绝逻辑，不能说完全没有守卫；但 SDK 持有的 `execute` 和输入生命周期回调仍然可调用。隔离测试模拟运行时调用收到的 `write.execute`，旧实现实际执行一次。
- 摘要输入直接用整段 `modelMsgs` 替换已选 `head`，越过窗口边界，也绕过 `stripMedia` 和工具输出截断。双窗口测试在第二次摘要中复现旧窗口原文、窗口外最新请求及 pinned 图片重新入模。
- `modelMsgs` 在 Preflight 前更新，`request` 在之后更新；压缩因而可能拼出两代数据。真实本地 HTTP 流程先完成一轮，再用大输入立即触发 Preflight，确认新输入只完成组装、没有发出普通模型请求。

### 决策

1. 文字摘要显式 `toolChoice: "none"`。普通工具保留 description/inputSchema/strict/providerOptions，供应商工具保留 type/id/args/inputSchema/isProviderExecuted/providerOptions。两者都不保留执行器或输入回调。processor 仍拒绝摘要里的工具调用，不修改主请求工具。
2. 撤销无条件整段消息复用。摘要始终使用实际选中的 `head`。当时只复用 system/tools，剥离媒体、截断工具输出。后续沿用选段边界，放宽可用预算内的工具输出和[已确认发送的图片](#首次自动摘要的用户图片)，不从 pin 取回整段历史。
3. `modelMsgs` 只稳定下一轮组装。`request` 等到 processor 收到真实模型响应才记录同次请求的 agent、permission、parentSessionID、userSystem/userTools、variant、system、工具声明、搜索路由与 modelKey。预检拦截或准备失败都不覆盖旧快照。agent 和 schema 沿用引用，不深拷贝，也不保存消息正文。
4. 工具声明取自权限过滤和供应商转换后的请求。不能复制 `call_tool` 再做转换：发现目录以本轮对象为键，复制后无法恢复原生搜索和延迟工具。摘要只取同会话、同 provider/model、同 variant、同搜索路由的快照。若不匹配或前缀加选段和摘要指令超出 `usable()` 预算，退回独立 compaction agent 和空工具表。如果选好快照后才切换搜索路由，发送前丢弃不兼容的声明。缓存命中以供应商返回的 usage 为准。

### 取舍与模型可见四问

1. 原来的「完整 pinned 历史 + 摘要指令」改为「选段转换结果 + 摘要指令」；模板、工具 schema/description、旧窗口背景原文不改。工具选择从默认 auto 改为 none，执行回调只在本地剥离，不作为新提示词注入。
2. 固定前缀净增 0 token；摘要变量输入去掉窗口外消息和图片。发送快照仅保存在进程内存中用于复用已有字段，模型输入项净增为 0。
3. 正常主请求的稳定化布局和 revision 结算保持原样。摘要复用 system/tools；消息前缀从选段转换的首个差异处可能重建缓存，这是保证摘要输入准确、控制发送量的预期代价。真实命中率、耗时与额度收益以线上观测数据为准。
4. 无新增自动注入项，沿用既有摘要、选段消息、active/retained 预算与工具输出截断；额外前缀复用受现有模型输入预算约束。默认摘要上限仍是 12000 token，没有本次新增加的超大提示段。

验证覆盖回调隔离、超预算前缀回退、双窗口及图片排除、发送与组装分代、variant 隔离、快照不受后续对象修改影响。测试全部运行在隔离数据库与本地/脚本化模型上，与真实供应商和现场会话隔离。

最终定向验证：summary/preflight 7 pass，prompt-caches 与 TUI prompt-soul-submit 20 pass；opencode typecheck、版本一致性、`git diff --check` 通过。扩展连跑另外遇到既有 `stops quickly when aborted during retry backoff` 的 1 秒就绪超时，以及 `cancel with queued callers resolves all cleanly` 的 3 秒测试超时；未修改这些阈值，不宣称整文件回归全绿。TUI 另以真实 Prompt renderer 检查六组宽度/路径/分支字符帧，档位仍在模型行。未重编、提交或推送。

### 同日回归：快照深拷贝打死所有主请求

首次实现用 `structuredClone` 冻结整个快照（含 agent 与 messages）。隔离用例里这些是纯字面量对象，因此全绿；生产上 agent 是 Agent 层的活对象，`structuredClone` 抛 `DataCloneError`，而调用点在首个模型响应回调里，错误直接落成 assistant error——任何消息都只显示 `The object can not be cloned.`（`dev.log`: `service=session.processor ... stack=structuredClone@[native code] recordRequest@prompt-caches.ts`）。

修法：快照只保留压缩真正消费的字段，浅拷贝数组与工具对象，活对象按引用保留并约定调用方不原地改写；对象处理限定为字段级浅拷贝。回归测试锁定两条契约：「含函数等活对象的字段可安全入快照」与「快照只包含压缩所需字段，与下一轮组装缓存各自独立」。

模型可见四问：① 模型输入不变，只修前缀复用的内存表示；② 固定前缀 0 增量；③ 快照不再携带消息，压缩仍只复用 system/tools，消息段按选段重建；④ 无新增注入项。

## 2026-12-01：摘要请求对齐已驱逐图片的占位符

### 复现与取证

`5866d073`（11/25）去掉摘要 head 的工具输出截断后，本机摘要请求命中没有可观测变化。只读 `redcode.db`：11/25 之后 36 次摘要请求，windowed 18 次均值 9.7%，no-blocks 18 次均值 7.5%；换版后 11/30 两条 no-blocks 样本（gpt-6.2-astra 276k、gpt-6.2-sol 268k）仍只命中 system/tools 段约 25k。`flight_request.diagnostics.history` 对后者记 `firstDifference: 0`，历史第 0 条就分叉。该会话第 0 条用户消息带一张剪贴板截图：主请求按 `keepRecentMedia` 把它驱逐成 `[Historical image removed: clipboard]`，摘要路径 `stripMedia` 换成 `[Attached image/png: clipboard]`，两个占位符字面不同，其后全部失配。

### 决策

摘要 head 序列化图片时，驱逐窗口按主请求看到的整段投影视图数（`evictionInput`，排除 queued / pending_steer 输入，与 `planAutomatic` 的 latestUser 同口径）；已被驱逐的图使用主请求同款占位符与 `[historical image attachment removed]` 说明，窗口内未驱逐的图照旧 `stripMedia`。主请求与两条摘要路径共用 `MessageV2.mediaEvictionOptions` 读 `experimental.mediaEviction`。

仍在 11/04 边界内：摘要输入严格等于选中 `head`（媒体按既有占位符表示），额外发送字节为 0，本次仅对齐占位文案。11/04 第 2 条「摘要范围与媒体输入严格按选段确定」的规则保持有效。

### 当时留下的两个前缀断点

- **head 内窗口内未驱逐的图**：主请求带真图，摘要 strip，从该图起失配。图片少时断点可以非常靠前，见[首次自动摘要的用户图片](#首次自动摘要的用户图片)。
- **窗口化选段的前缀**：`floor > 0` 时主请求是 `[system][活跃块渲染][head]`，摘要是 `[system][head]`，system 之后即分叉。后续已允许预算内复用已折叠锚点和登记过的开场，仍不能补发窗口外普通消息。

### 取舍与模型可见四问

1. 摘要请求里已被驱逐的用户图占位符由 `[Attached <mime>: <name>]` 变为 `[Historical image removed: <name>]`，工具结果里已驱逐的图片附件追加 `[historical image attachment removed]`；窗口内未驱逐的图、工具输出、摘要指令不变。
2. 字节数近似不变（占位符文案只差几个字节），不新增固定前缀。
3. 只影响摘要请求自身：首次压缩与合并全吞场景下，摘要请求可从 system/tools 段起继续命中到 head 内第一张未驱逐图之前；主请求前缀不动。
4. 不新增注入项，摘要输入仍受 `usable()` 预算与选段约束。

验证：`message-v2` 99 pass（新增 `evictionInput` 语义与「与主请求前缀逐字节一致」断言）、`compaction` 110 pass（新增摘要请求占位符用例；11/04 守门用例「excludes pinned media and history outside its incremental window」仍绿）、`context-compaction` 合计 226 pass；typecheck 通过。未重编，未用真实会话验证命中率；`firstDifference` 与 `cacheRead` 的变化待含本改动的版本跑出摘要请求后对照。

## 2026-11-06：摘要复用 provider 工具定义

会话 `ses_ffe5e5153db4affecLVj0cNFq02H11` 的三次原生摘要均被 OpenAI 拒绝：`apply_patch` 的 function schema 是 string 而非 object。正常主请求发的是 `openai.custom` 工具；摘要剥离执行回调时同时丢掉 `type`、`id` 和 `args`，SDK 将剩下的 string schema 当作普通 function。失败没有提交压缩投影，后续普通请求仍可运行。

摘要投影按工具种类保留 wire 定义：provider 工具保留 `type`、`id`、`args` 和 schema；普通工具沿用原字段。两者均不携带执行或输入生命周期回调，`toolChoice: "none"` 与 processor 守卫不变。测试在旧实现上先复现字段缺失；修复后使用真实 OpenAI SDK 序列化投影结果，确认 `apply_patch` 为 custom grammar、工具选择为 none。压缩文件 87 pass；不代表已经在真实供应商完成压缩。

模型可见四问：① 摘要请求的 `apply_patch` 从错误的 function/string schema 恢复为主请求的 custom grammar；普通主请求、其余工具及摘要文字不变。② 普通请求固定前缀增量为 0；现场摘要首个工具定义日志从主请求的 1425 字符缩成 71 字符，恢复后增加约 1354 字符，精确 token 差未测。③ 普通请求前缀不变，摘要工具段从该工具开始恢复主请求形态，实际缓存命中取决于供应商；成功提交后的 revision 结算不变。④ 没有新增工具或独立注入项，复用既有主请求工具定义与输入预算；grammar 是代码内固定协议文本，未新增无界输入。

## 2026-12-20　保留开场原文、去重待办与分项核账

保留 400k 触发和 110k 目标。较早的 [62995042](https://github.com/JiaHuiRed/RedSpace/commit/62995042f00b64c1585a7edc80c907d8bba544c4) 复用了主请求前缀。[2e05efed](https://github.com/JiaHuiRed/RedSpace/commit/2e05efedf5491df845b5d241c347c51640da1268) 随后约束了执行、选段和实际已发送快照。保留这些边界，继续使用已对齐的工具结果及被驱逐图片占位符。摘要请求命中和压后第一条命中分别核账。

### 提交时才决定替换位置

首次单块，从历史开头选段，收到过同模型、同 variant 的可用快照，摘要正常装入且没有降级时，检查本来会附在摘要后的受保护原文。只允许连续的原始用户文字和已完成且仍受保护的 skill。遇到普通读文件、模型判断、工作清单、带附件工具、媒体、未完成调用或异常就停。先按原规则完成指纹和活跃预算校验，再将这一段留在原位，从新块中移除重复副本。少于 512 UTF-8 字节、超过边界或剩余段不省 token 时回退。摘要请求看到的选段没有增加，前缀仍是本次摘要引用的证据。改动这些原件会令块失效，分叉映射也要保留依赖。

原来的摘要指令假定保护内容总能拼回。继承和活跃预算都可能排除原件，所以要求独立保留有效限制、纠正、未完请求、验证结果和下一步。完整且可判定覆盖的同名待办以最新状态为准，缺项、改名、格式不明或顺序有歧义时保留。原始事件仍可按历史引用读取。工具完成不能推断任务通过。最后一次 shell 若实报非零且正文吻合，保留带来源的历史退出码，不解释具体含义。

普通输入装得下时保持工具正文一致。复用快照和单独组装都装不下时，依次缩减检索结果、其他完成的大块输出，最后缩短闭合的选段。失败状态、非零或空退出码、用户文字和受保护工具不裁正文。摘要输入内保留首尾和省略标记，原始账本不变。没有可用范围时，返回错误且不提交新块。只调一次摘要处理器，原有传输重试仍可能发生。

### 模型可见四问

1. 影响本地 native 分窗摘要及其新投影。普通系统提示、工具定义、旧块、legacy、OAuth 协议和默认窗口配置保持不变。
2. 12k 上限下，摘要请求末尾的六行指令由 724 降至 652 UTF-8 字节，o200k_base 分词由 129 降至 125。省略标记为 68 字节，计入临时结果的上限。历史退出码提示最多 160 字节另加两个换行。开场只移动既有内容，换成原始消息的封装差异随请求变化。基准样本首轮输入增加 13 token，未命中减少 7,411。
3. 摘要请求正常路径首个变化在选段后的指令，超限时最早在第一项被收短的工具输出。续作在首个被替换消息处分叉，保住开场时分叉点后移。仍按既有代际规则结算，不用未发送快照充当缓存回执。
4. 开场上限取目标的六分之一、继承预算、16,384 中的最小值，同时限制字符数和 UTF-8 字节数不超过该数值的四倍。单条 skill 参数最多 192 字节。临时工具正文限 4096 或 1024 个 UTF-16 单元。退出码每块最多一项，先保既有证据，预算不够或收益为负则跳过。压缩阶段日志记录复用条件、保留消息数、降级层级和实报缓存桶。五小时额度只新增同窗口响应头差值和间隔，不推断单次请求费用。

详见[实验、负例与复现方式](../../../plans/2026-12-20-rci-compaction.md)。

<a id="codex-v2"></a>

## 2026-12-28　主请求前缀对齐与 Codex V2

### 问题和决策

第一次压缩时，已经发出的用户原话被补上历史编号，单个字符串变成两段文本。第二次压缩时，上一个窗口的摘要被挪到请求末尾。两处都能在相同的系统提示和工具表之后提前打断前缀复用。

收到主请求响应后，仅记录哪些消息没有历史编号。摘要沿用该布局，仍从本地原文投影选段。预算允许时按原顺序保留已折叠的锚点和明确登记过的开场，去掉尾部重复背景。旧窗口提供的背景也参与原文失效检查。排队、待执行的工具、最新真实请求和未选中的普通历史不会被补进来。选段不连续、媒体剥离或预算缩减仍可能提前分叉。

开启 `compaction.native.enabled` 后，OpenAI OAuth、有账号标识、使用 `@ai-sdk/openai` 且符合 Codex 模型准入的请求，默认尝试 V2。保留现有阈值、手动入口和统一提交事务。沿用 [Responses 显式触发协议](https://developers.openai.com/api/docs/guides/compaction#request-compaction-with-an-explicit-trigger)，以 `compaction_trigger` 替代尾部文字摘要指令，继续使用现有 OAuth 路由、工具定义、流式响应和 `store=false`。成功只发一次请求。收到唯一有效的压缩项、`response.completed` 和成功的 SDK 终态后才接受结果。

检查点和可读摘录同存于账本 JSON。工具保护、用户原文、代码位置、退出码、`context_read`、`context_search` 和 `context_restore` 继续工作。模型切换、账号变化、分叉会话或关闭 V2 时依赖本地记录。摘录覆盖近期回复片段、工具状态和部分文件路径，不能承诺还原密文中的全部推理与细节。原文按需回读。分叉会话不复制密文。

- 生成前收到明确的压缩拒绝（HTTP 400 或 422），允许用文字路径重试一次。检查点内容无效只隔离该作用域下的对应条目。协议不支持按账号、模型和接口记忆 30 分钟，之后允许重新尝试。`unsupported_parameter` 本身不够；错误指向 `input[N]` 时按 SDK 请求体核对位置，普通推理项也有 `encrypted_content`。取消、额度错误、断流或非法结果不触发这次回退。
- 预检、选段、提交和压缩前后统计先取最新活跃检查点，再核对当前账号、模型和路由。不匹配时只计可读账本，不回找更早的密文。请求还要带有对应账本原文，才能计入和回放检查点。若出站时路由已变或实际退回文字请求，实报不绑定旧预检值，避免下一步错误扣减前缀。
- API Key、其他供应商、需要裁剪证据或无法带上上一窗口的压缩仍走文字路径。设置环境变量 `REDCODE_DISABLE_CODEX_COMPACTION=1` 后重启即可只用文字路径。原有块仍可读。
- 查看 `native compaction stages` 的 `status`、`engine`、`cache_read`、`cache_miss`、`output_tokens`，结合压后第一步和后续任务判断收益。回退尝试沿用 Flight Recorder 的重试归类。压缩比例和缓存读量不能直接换算为订阅额度。

### 模型可见四问

1. 系统提示和工具定义不变。V2 同账号、同模型且历史中有对应账本块时，在固定指令后放入最新检查点，再提供可读账本与原文尾部。继承记录只作背景，不改变授权。
2. 固定前缀净增 0 token。每段可读摘录最多 4096 个 UTF-16 代码单元，并受摘要上限约束。检查点受摘要 token 上限、512 KiB 和活跃预算限制，用供应商输出量保守预留，缺失时按摘要上限估算。
3. 成功提交后账本版本变更一次。对两轮本地模拟 OAuth 请求逐项比较，触发前输入与上一步公共部分一致，第二轮只回放一个检查点。实测需另核对服务端缓存和额度。
4. 密文只在出站 SDK 边界还原，不进入文本摘要、插件消息历史或检索结果。提交仍回验原文及旧块，改写或删除来源会停用依赖它的块。旧账本无需迁移。

## 2026-12-30　摘要等待和压缩回执

一次自动压缩连续六次收到 HTTP 200，响应头后 92～94 秒仍只有开始事件，均被首内容计时器中断。V2 在收齐检查点前不向通用处理器转发中间推理；没有可见分片不足以证明断流。日志里的 `engine=codex-v2` 依赖最终接收检查点，失败时不能反过来用 `engine=text` 判断实际请求协议。

- 处理器按 `assistant.summary` 标识摘要，而不是按 agent 名或是否回放检查点。摘要和普通请求都给响应头 90 秒。收到响应头后，摘要单独等 300 秒，普通请求仍等 90 秒。摘要只有推理时也由流看门狗管静默，不再和普通回复的 `reasoningStall` 计时器竞争；开始出正文后仍按流间隔判断。重试从新请求重新计时。
- `session.status` 只在摘要实际执行时携带压缩模型、尝试序号和当前等待上限。受理、等待、生成和校验都不是成功。提交后回填的 `tokens_after` 才能点亮成功标记（含 0）；失败和取消按同一父消息下的摘要错误显示，不拿会话当前忙闲覆盖旧结果。

## 首次自动摘要的用户图片

2026-12-31，OpenCode Go DeepSeek V4.1 Flash 1214 `max`，173 页公开源码，第 5 页后放两张合成截图。预热后两轮的压前请求均命中 99.9% 以上。正序原图摘要命中 99.73%，占位 2.80%。反序改用原生 `SessionCompaction.process`：占位 8,960 / 319,717，原图 **0 / 320,111**。去掉尾部摘要指令，原图保住压前请求的 261/261 项，占位只连续匹配 12 项。请求前缀相同只是缓存命中的条件，不是回执。不能把上次收益推广到其他线路或承诺订阅节省。

- 仅在实测的 Go Flash 路由、首次自动摘要、相同会话/模型/档位/登录代次下尝试。`RequestEvidence` 在已有字节数、消息数上限内检查最终 Chat Completions 的用户图片；每次发送重新取证。主请求收到模型响应才把指纹与来源消息、part 绑定到进程内快照。`modelMsgs`、预检和 SDK 组装结果都不算回执，不缓存图片原文。
- 只在选中的 `head` 内重建仍未驱逐的同一份用户附件。重复来源不明、内容更换、找不到传输证据或预算不足均退回占位；不恢复工具图、其他媒体或旧窗口。上限为 32 个候选、每个 data URL 5 MiB，仍受供应商请求体上限及 `usable()` 约束。发送中途切换身份则停止。Codex V2 不走这条路径。
- 固定前缀不增加内容。原图请求末尾单独提醒不转录临时信息。上轮图片里的两个六位码都进了摘要，因此含图摘要不发布中间推理或正文增量，正文按完整 part 屏蔽六位码和带明确标签的凭据，未完成部分丢弃。反序测试里两图的状态、按钮名保留，两个六位码都未写入摘要或账本。格式过滤不是通用的图像隐私识别。

## 压后源码预览

一次压缩后，尚未归档的几十页源码会在续跑时反复发送。8 页方案在连续复核末 24 页的离线样本中要补读 10 页，16 页只需补 3 页。因此每次原生压缩提交时，从剩余可见源码末尾数 16 页，按整条助手消息保留边界批次，在账本 JSON 中记录 `readTailID`。不按后续请求滚动窗口：新增一次读取不能改写已经发送的旧前缀。旧块无边界、撤销或分叉后找不到边界则不缩短。

只处理有文件版本和连续行号、能从本地历史按消息 ID 取回的成功源码 `read`。超过 4,096 字符的旧页保留正文首尾、分页尾注和 `context_read` 原文入口，合计至多 1,024 个 UTF-16 代码单元。带额外指令、附件、失败、折叠行、截行或受保护的读取不动；命令、日志和用户文字不参与。主请求、下次选段和压前压后估算使用同一预览；事务核验的仍是完整原文，不能用缩短后的指纹放行中段被改写的来源。

2026-12-31，按前述 173 页样本离线回放，压后可见 44 页，19 页改成预览，源码回显由 298,530 降到 146,898 字符，整份请求的内核估算从 81,484 降到 42,448 token。倒数第 12 页的目标行仍可见，19 页原文可完整读回。这是同一份模拟摘要的投影对照，不是供应商计费量。

## 纠正与选择的交接

「验完可以推」之后又说「按第二个来，先别推」，两句都保住还不够。原来合并旧块和缩减活动窗口时，按新到旧挑选的顺序也成了展示顺序，甚至会把同一条消息里的两段话颠倒。[保护记录](../../../../packages/redspace/src/session/context-compaction.ts)仍优先选用户原文、同类优先选最近的，选完按来源顺序交回。新旧来源交错时按消息位置稳定归并，同条消息保留分片顺序。预算、整条舍弃规则和原文回读不变，不重写已存的旧块。

- **文字摘要**：传统压缩和原生文字路径共用 [SUMMARY_TEMPLATE](../../../../packages/redspace/src/session/compaction.ts)。明确选择指向的动作、对象、范围和仍生效的限制；不明确就留待澄清。助手建议、工具、通知或旧摘要可以解释指代，不能代替授权。只读委派也不改变主任务的权限。旧摘要即使放在新历史后面也明确标为较早记录。模板由 2,786 增至 2,991 UTF-8 字节，只在摘要请求中使用。
- **传统自动续跑**：用最新真实请求的消息 ID 标明来源。只摘未忽略、非合成的用户文本；请求超过 600 个 UTF-16 代码单元时，首尾各保留 280 个并标明中间省略。排队消息不参与，最新请求只有附件时不借用更早的指令。
- **Codex V2**：成功时供应商收到的是触发项，不是上述文字模板。切换模型或账号时可能只能用本地摘录。选段内最新用户请求之前相邻的一条助手消息，在空间充足时预留最多 768 个字符，标明对应的用户消息 ID；多段进度之后的末尾选项也能保留。其余位置按近期步骤填充，整段仍受原预算和 4,096 个字符上限约束。这些片段只作背景，不是授权。选项在其他窗口或省略处时，仍需按来源查原文。

[账本回归](../../../../packages/redspace/test/session/context-compaction.test.ts)分别压低继承和活动预算，检查更正顺序、无关工具与合成内容、当前请求和压后投影。[压缩流程回归](../../../../packages/redspace/test/session/compaction.test.ts)检查两条文字路径实际收到的指令、自动续跑的首尾，以及模拟 V2 接受不透明检查点后还能同时看到选项和最近步骤。[线上两阶段对照](../../../plans/dsh-adoption-plan.md#第五批压缩与模型评测)只验证文字摘要和接手，不推断密文内容。

## 按用户原话回看图片

按时间补最后两张图，在用户纠正之后又发无关截图时会拿错。压缩后的第一步不自动补图。需要回看时，`context_read` 的 `ref` 仍传消息 ID 或 `block:<id>`，另给 `imageQuote` 一段原始用户文字（最多 256 字符）。这次返回图片证据而非文字分页；省略 `imageQuote` 时原有文字协议不变。

沿用 `context_read` 的会话权限。只在指定范围的活跃压缩块中查受保护的用户原文，匹配到唯一消息后，回查同会话原始角色、原句和完整来源指纹。没有原文、引用失效、多个来源、模型不支持视觉或有一张图不可用，返回 `images: "missing"` 和原因。不能把摘要转述、排队输入、其他会话或已停用的块当成来源。

只接受库内完整、尺寸合规的静态 PNG、JPEG、WebP，不打开路径或下载 URL。整组按原顺序通过图片窗口、工具和请求字节预算，作为历史工具附件返回，仍受后续请求的媒体淘汰和供应商总量限制。需要转成合成用户消息的线路逐图标记来源与顺序。重放时媒体窗口若只剩组内一部分，整组改成缺图提示，避免把图二当成图一。回归用隔离模型服务核对工具声明和传输中的两张原图，并验证干扰图、权限拒绝、歧义、损坏、跨会话和部分驱逐。
