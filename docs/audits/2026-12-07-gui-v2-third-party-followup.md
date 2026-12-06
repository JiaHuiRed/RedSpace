# GUI V2 第三方复审：修复确认与剩余边界

审计日期：2026-12-07（Asia/Hong_Kong）。审阅：Kun。本文冻结记录当前提交的证据，不将后续分支状态视为已经复核。

**结论：2026-12-06 复审提出的三个 P1，其原始触发路径均已修复；其余六项也都有针对性改动。当前保留一个 P2 深链草稿边界问题，以及一个 P3 压缩前 token 估算口径问题。可以进入真实 Windows 桌面的日常使用验收，尚不能用浏览器 CI 代替原生进程、通知和系统协议验证。**

## 1. 范围与分支基线

| 对象 | 冻结提交 | 用途 |
| --- | --- | --- |
| 上轮 master | `a519ad20258a7443732adf870d697d57177e47d6` | 2026-12-06 第三方复审基线 |
| 上轮 dev | `6fe9590ee00d1c31693d8437caa8fedc9077dd50` | 上轮已单独审查的 GUI V2 修复 |
| 本轮同步前 dev | `e4685f90b98353237aad238f60a825c610073495` | 已包含核心、桌面修复及 Office 计划 |
| 本轮 master／文档父提交 | `ef28335cd264b60ded35886406f95bc532d4d5a5` | 本文全部代码结论与 CI 证据的实际对象 |

同步前 dev 是 master 的祖先，master 多 5 个可达提交。本报告落库前，dev 已从 `e4685f90` 快进到 `ef28335c`；审计文档再以独立提交追加。同步保留了全部原分支历史。[分支比较][branch-compare]

相对上轮 master，本轮有 12 个新增可达提交、73 个变更文件、2,644 行新增与 637 行删除；其中包含上轮已经审查过的 `6fe9590e`。这些数字描述差异规模，不用于推断运行性能或代码质量。

重点检查以下提交及其合并结果：

| 提交 | 主要内容 | 本轮关注点 |
| --- | --- | --- |
| [`7339fec3`][commit-core] | selected 消息链、历史恢复、终端生命周期及关联修复 | 是否解决原始触发条件，是否保留正确的队列写入语义 |
| [`1cc454c0`][commit-avatar] | 合并 master 并恢复伙伴头像持久化 | 合并是否保留生命周期保护及 SettingsBridge |
| [`f0aec0dc`][commit-host] | V2 提醒与原生深链 | 宿主接线、草稿保护、冷启动和运行中事件 |
| [`4313e7d6`][commit-solid] | 插件 SDK 的 Solid 开发依赖对齐 TUI 宿主 | 依赖变更范围；未另作原生 TUI 运行验证 |
| [`ef28335c`][commit-head] | 快捷键修改、停用、恢复及即时生效 | 发送语义、输入法、冲突、持久化和终端焦点 |

本轮也检查了伙伴卡片、文件入口和 Office 计划的改动范围。Office 当前交付的是[计划文档][office-plan]，不能计作已实现功能。玻璃、泛光等视觉改动未做新的帧率或 GPU 开销测量。

## 2. 证据标准与执行范围

本报告区分三类证据：

1. **代码核对**：读取当前生产实现、调用方、差异与测试断言；所有源码链接固定到 `ef28335c`。
2. **本地定向重放**：直接导入纯函数，或提取生产函数体、模拟外围依赖，复现特定状态转换。Solid Store 验证使用匹配的 Solid 1.9.17 浏览器实现。
3. **既有 CI 日志**：读取同一提交的 Windows smoke、类型检查、契约检查和 Chromium E2E 结果。本轮未重新触发工作流。

本轮未运行整套本地测试、安装依赖、调用真实模型或启动真实 PTY；未执行原生 Windows Electron 验收，也未修改生产代码。函数重放不能证明原生窗口、进程树和系统通知行为已经实机通过。

## 3. 上轮九项问题的处理状态

沿用上轮 R01–R09 编号。这里的“关闭原问题”针对当时已确认的缺陷机制，不表示相关模块所有边界均已验证。

| 编号 | 原级别与问题 | 本轮状态 | 主要依据 |
| --- | --- | --- | --- |
| R01 | P1：跨压缩边界的排队消息丢工具结果，重复请求模型 | **关闭原 P1** | selected chain 补读；同场景重放与既有 2 次调用回归通过；估算入口另列 F02 |
| R02 | P1：局部历史窗口被当作完整恢复后缀 | **关闭原问题** | 确认边界存在、目标有效、后继或真实尾部；等待停止后再次核对 |
| R03 | P1：会话切换卸载终端并删除 PTY | **关闭原问题** | 终端归 Shell 持有；切换隐藏；显式 Close 才销毁 |
| R04 | P2：`@` 工作区文件引用从恢复草稿中消失 | **新记录已修复** | 区分 workspace 引用与上传附件；旧记录兼容边界见下文 |
| R05 | P2：继承权限／细则权限误显示为 ask | **关闭原问题** | 显式呈现 inherit／custom，主动选择才写工具字段 |
| R06 | P2：头像异步保存时无法取得 Settings context | **关闭原问题** | 从 SettingsBridge 调用稳定 setter，不在 await 后取 context |
| R07 | P2：直接写 Solid Store 导致 fork 锁不生效 | **关闭原问题** | 改用 setRewind；并发调用验证只发出一次请求 |
| R08 | P2：V2 不消费提醒且无管理入口 | **关闭原问题** | Shell 领取提醒、通知回退和管理页均已接入 |
| R09 | P2：深链无监听、初始消费和 ready 握手 | **原始断链修复；保留 F01** | 宿主接线完整；同一路由空白草稿仍忽略 prompt |

### 3.1 R01：消息链补读解决主执行缺口

原场景中，排队用户消息 Q 的创建时间早于压缩触发 U 和摘要 S，但投递后的 selected 链是 `U → S → Q → B`，B 包含后续工具结果。按创建时间倒序扫描，在 U 处遇到已完成的压缩边界就停止，收集集缺少 Q；旧 visiblePath 因断链丢掉 B，后续仅补回 Q 也不能恢复 B。

本次变更让 [visiblePath][message-tree] 按 ID 补读缺失的 selected child，并使用 seen 防环。[readStored][read-stored] 通过 sessionID 与 messageID 双重约束读取；[filterCompactedEffect][filter-effect] 在投影时提供 resolver。native 路径也接入补读，并将额外读取计入已有 maxMessages 上限。[prompt 的当前用户选择][prompt-user] 保留更晚 steer 的优先级。

同一生产函数重放结果：

| 输入／路径 | 可见结果 | 补读 |
| --- | --- | --- |
| 创建顺序 Q、U、S、B；selected 链 U→S→Q→B；缺少 resolver | U、S | 无 |
| 当前主执行入口提供 resolver | U、S、Q、B | 仅 Q |

现有 [queued 回归][queue-test] 保留 2 次模型调用、queued 原文进入请求、assistant parent 和 delivery 状态断言，并新增第二次请求包含 `retained queue tool result`。最新 Windows smoke 中此测试通过。上轮观察到的 300 次调用来自测试模型，不是实际付费模型调用。

因此关闭原 P1；不撤销此前按逻辑尾部链接消息的改进。数组估算入口尚未统一的问题单独列为 F02。

### 3.2 R02：恢复前先证明窗口覆盖所需边界

[rewindSuccessor][rewind-helper] 要求回滚边界在已加载窗口中、目标不早于该边界且可回滚。找到后继 user 消息时返回后继；没有后继时，只有 `newer=false` 才允许按真实尾部处理。[restoreTo][restore-handler] 在等待会话停止后再次核对，恢复栏也不再把缺少边界的整页误当作后缀。

直接导入生产函数验证了四种情况：边界不在窗口时拒绝；局部尾部且 newer=true 时拒绝；已知后继时返回正确后继；已确认真实尾部时允许 unrevert。新增[单测][rewind-test]覆盖上轮两条危险路径。

### 3.3 R03：终端生命周期与阅读器分开

终端实例和原始 client／directory 由 [GuiV2Shell][terminal-owner] 持有。[挂载点][terminal-mount] 位于会话阅读器外，跨会话及 Code／Chat 导航通过 hidden 控制；显式关闭才清空 terminal signal。旧会话 loading 不再卸载终端。终端真正卸载时仍清理 PTY，并保留晚到 create 的回收。

[终端 E2E][terminal-test] 覆盖会话切换、Code／Chat 切换期间仅一次 create、零次 DELETE，以及明确关闭和晚到 create 的清理。这证明前端请求与挂载行为；真实 Windows 子进程仍需原生验收。

### 3.4 R04–R07：草稿、权限、头像与分叉

- **工作区引用**：[readComposerFiles][composer-parser] 与 attachPath 共同使用 `source: "workspace"`，检查本目录范围、纯文本 MIME 和零上传大小；上传附件继续走原有 `.attachments` 校验。实际解析函数验证了 Windows 路径大小写、反斜杠、相邻目录前缀和 `..` 越界。新增[刷新恢复断言][composer-test]覆盖新记录。修复前已保存、没有 source 标记的引用没有迁移，不能声称旧草稿附件已自动找回。
- **权限显示**：[权限映射][permissions] 将缺少工具字段显示为 inherit，将对象细则显示为 custom；两者是展示状态，用户主动选择 allow／ask／deny 才写字段。此界面没有计算所有 agent／project 叠加后的最终有效权限，不能把 inherit 文案解释成具体授权结论。
- **头像**：[异步保存][avatar-handler] 调用 SettingsBridge 持有的稳定 setter；真实 context 在组件初始化时取得。新增[上传后刷新测试][avatar-test]覆盖 Chat 菜单入口的持久化路径。
- **分叉**：[forkAt][fork-handler] 改用 setRewind 设置和清理锁，同时保留晚到响应的导航保护。提取实际函数并使用真实 Solid Store 验证：两次并发调用产生 1 次 SDK 请求，pending 时 forking=true，完成后恢复 false。对应 E2E 验证按钮禁用以及额外点击不会再发请求。

### 3.5 R08–R09：独立 V2 入口补齐宿主能力

[Shell 提醒服务][reminders] 随 client 和 networkGeneration 建立领取流程；[桌面入口][desktop-host]接真实通知，无法显示系统通知时回落到界面提示；设置中加入管理页。[提醒 E2E][reminder-test]覆盖首次 503 后恢复领取，以及进入管理页。

[深链适配器][deep-link-listener] 按“注册监听 → 消费冷启动链接 → 标记 ready”的顺序接线，并有卸载保护。直接导入该适配器的探针验证了冷链、ready、暖链与取消订阅。Shell 在 SDK 可用后解析目录、映射 V2 路由，并保护已有草稿和待确认发送；当前[深链 E2E][deep-link-test]覆盖跨路由种草稿、不覆盖已有文本、不发送消息。同一路由的缺口见 F01。

## 4. 尚未关闭的发现

### F01 · P2：同一路由的空白新会话忽略深链 prompt

**影响范围：** 外部 new-session 链接指向当前已经打开的新会话草稿路由。它不会自动发送消息，但链接携带的文本会被静默忽略。

**复现条件：**

1. 已处于 `#code/<projectID>/new`，文本、附件和待确认发送均为空。
2. 打开 `redcode://new-session?directory=<同一项目目录>&prompt=Hello`。
3. project.current 返回同一项目，生成的 href 与 location.hash 相等。
4. 页面仍为空，没有把 Hello 放入输入框。

[当前分支条件][deep-link-prompt] 将 `href !== location.hash` 放在写入草稿之前，导致同路由时连“当前草稿是否为空”的判断都不执行。随后将 hash 再赋为同一个值，也不会触发新的路由交接。

提取当前生产深链 effect、模拟 SDK／location／草稿存储后的结果：

| 起点 | 目标 | 草稿写入 |
| --- | --- | --- |
| `#chat` | `#code/p/new` | Hello |
| `#code/p/new`，空白草稿 | `#code/p/new` | 无 |

**建议修复：** 同路由时向已挂载 composer 做受保护的草稿交接；保留文本、文件、待确认发送及异步期间用户输入的保护。只删除条件并写 localStorage，不能保证已挂载编辑器刷新。

**最小验收：** 增补同一路由空草稿接收 prompt 的用例，并确认已有文字、附件或待确认发送时不覆盖；仍不自动发送。现有暖链测试先导航到项目列表，因此不覆盖此场景。

### F02 · P3：压缩前 token 估算未采用完整 selected 链

**影响范围：** legacy 压缩前的 token 估算与显示口径。原 P1 的模型主执行入口已经修复，此项不表示主循环仍在丢工具结果或重复调用模型。

这是本轮确认的既有次要残留，并非 `ef28335c` 新引入的回归；数组包装和估算调用没有随本轮主执行修复一起更新。

[filterCompacted(array)][filter-array] 排序后调用 filterCompactedOrdered，但没有提供 resolver；[compaction.ts][tokens-before] 计算 tokensBefore 时调用该数组入口。同一包含 Q、U、S、B 的完整数组，在此入口仍可能被裁为 U、S，估算低于实际可见历史。

**建议修复：** 数组入口基于完整输入建立按 ID 的索引，在走 selected 链时补足缺失节点；让数组与存储入口共享可见路径语义，同时保留边界懒停、去重与防环约束。

**最小验收：** 对同一跨压缩边界队列样本，数组入口与主执行入口得到相同消息 ID 序列，工具结果进入估算。无需为该局部修正重跑全仓套件。

另有 context-import 的直接调用未接 resolver，但该模块没有生产调用者，当前仅测试使用；本文不将其列为实际用户导入故障。

## 5. 最新快捷键提交的专项核对

`ef28335c` 涉及 20 个文件，新增 641 行、删除 129 行。核心是复用 settings.v3 存储和既有键位解析，统一 V2 的操作入口。[实现][shortcuts]／[设置页][shortcut-settings]。

| 能力 | 当前实现与证据 |
| --- | --- |
| 搜索、终端、附件改键 | 支持录入、停用、恢复；同一偏好存储即时更新 |
| 主会话与子任务发送 | 共用 Enter／mod+Enter 偏好；多行输入与发送语义分开 |
| 输入法和键盘边界 | 检查 composing、keyCode 229、AltGraph、repeat 和 defaultPrevented |
| 配置加载期间 | 不按可能错误的默认发送键提前发送 |
| 冲突与保留键 | 拒绝已被其他 V2 操作占用的组合与既定保留键 |
| 焦点与终端 | 从终端中切换时阻止组合键进入 PTY；重开聚焦，关闭时尝试还原原控件焦点 |

本地提取实际解析和分发函数验证了默认发送、改键后换行、输入法保护、重复键保护、loading 保护、保留键、冲突和停用。新增[改键持久化 E2E][shortcut-test]与[多行发送 E2E][send-test]在该提交 CI 中通过。本轮范围内未发现证据充分的新 P1。

伙伴文件入口会将路径交给系统打开，网页端回退为复制路径；该交付是文件入口，不是内嵌编辑器。Office 的真实状态、共享 SSE、关闭动画和不发额外模型请求等约束目前写在计划中，后续实现应按计划独立验收。

## 6. 同一提交的 CI 结果与测试质量

| 工作流／任务 | 结果 | 记录 |
| --- | --- | --- |
| typecheck | 成功；日志显示 11 个实际类型检查任务成功，并执行脚本类型检查、OpenAPI drift 和 subprocess timeout gate | [47673333655][ci-types] |
| Windows smoke | 411 项：399 通过、12 跳过、0 失败 | [146157349093][ci-smoke] |
| Windows Chromium E2E | 108 项：103 直接通过、4 跳过、1 项首次失败后重试通过；工作流成功 | [146157349070][ci-e2e] |
| secrets scan | 成功 | [47673333673][ci-test-run] |

E2E 的 flaky 用例为 `session-management.spec.ts` 的 Chat 重命名、归档、恢复和伙伴切换流程。首次在点击会话后等待 `aria-current="page"` 超时，重试通过。现有证据不能将它归因于最新快捷键，也不能将此次 E2E 描述成完全没有不稳定项。

上轮四项 Windows smoke 失败，本轮全部通过，但变化性质不同：

| 用例 | 本次变化 | 审计判断 |
| --- | --- | --- |
| queued message behind compaction | 修复生产消息链；保留 2 次调用等原断言，新增工具结果断言 | 生产根因修复有直接证据 |
| concurrent loop callers same error | 将 SSE 中断夹具改成确定不可重试的 HTTP 400；保留原 3 秒上限，加强为相同 assistant、error 和 1 次调用 | 夹具语义修正，不等同于重新修复生产并发算法 |
| accepted background compaction after active failure | 失败分支使用受 gate 控制的 HTTP 400；中断分支使用 hang 后显式 abort；保留状态、错误、调用数、marker 和 token 断言 | 测试明确区分失败与取消，关键行为断言仍存在 |
| DeepSeek DSML | 去掉已删除提示词及旧标点断言；保留策略出现次数、3 次调用、native 重发、无 DSML 泄漏、工具完成和最终答案 | 陈旧文本断言修正，实际行为检查保留 |

依据：[并发错误测试][concurrent-test]、[后台压缩测试][background-test]、[DSML 测试][dsml-test]及对应 CI 日志。不能把这三项夹具／断言调整包装为三个新的生产算法修复。

仓库 [E2E 工作流][e2e-scope] 明确使用 Vite + mock HTTP，不启动引擎或 Electron。绿色结果支持前端行为与本轮回归覆盖，不证明 Windows 原生宿主已经完成验收。

## 7. 后续顺序与验收边界

建议按以下顺序收尾，每次只验证与具体变化有关的行为：

1. **修 F01**：补同路由的受保护草稿交接及一组针对性回归。
2. **统一 F02**：数组与存储消息投影保持一致，核对估算输入，不改动已正确的队列写入方向。
3. **做一次真实 Windows 桌面验收**：运行中的终端任务经历会话切换、Code／Chat 切换和隐藏重开仍存活；明确关闭才结束；从系统外部触发冷／暖深链；前后台提醒可见且点击进入管理；中文输入法与自定义发送键正确配合。

上述验收无需把全部功能重新扫描一遍。原生终端、系统通知、协议启动属于浏览器夹具无法覆盖的具体剩余边界。

另保留两项兼容说明：旧 source 缺失的 `@` 草稿没有迁移；macOS 原生业务菜单的 renderer 订阅仍只有 V1，V2 未接入。后者不影响 Windows，也不涉及 main 直接处理的复制、缩放等系统菜单动作。[macOS 菜单][mac-menu]／[V1 订阅][v1-menu]

**本次改进值得保留的边界是明确的：消息历史按 selected 链解释，恢复操作由已知窗口边界约束，终端属于 Shell，偏好通过 SettingsBridge 提供，提醒与深链作为独立 V2 入口必须具备的宿主能力接入。下一步围绕剩余两项和原生验收收尾。**

## 8. 文档验证记录

本次文档提交仅新增本报告并在 docs/README.md 加入入口。检查文件差异、Markdown 链接目标、冻结源码行号和 git diff --check；不因文档变更重新运行生产类型检查或全量测试。本文第 6 节为生产基线的既有 CI 结果，与文档提交后的工作流状态区分。

[branch-compare]: https://github.com/JiaHuiRed/RedSpace/compare/e4685f90b98353237aad238f60a825c610073495...ef28335cd264b60ded35886406f95bc532d4d5a5
[commit-core]: https://github.com/JiaHuiRed/RedSpace/commit/7339fec3647d3e20734b82dc1ebcbe2f50dfda47
[commit-avatar]: https://github.com/JiaHuiRed/RedSpace/commit/1cc454c0067ecd9b49d2bb36b850ad1a9af2736b
[commit-host]: https://github.com/JiaHuiRed/RedSpace/commit/f0aec0dcb292a38d3ea2beeace6fc9d224c21963
[commit-solid]: https://github.com/JiaHuiRed/RedSpace/commit/4313e7d69d17a5c29f8f69ce2f90e0f47921cd58
[commit-head]: https://github.com/JiaHuiRed/RedSpace/commit/ef28335cd264b60ded35886406f95bc532d4d5a5
[office-plan]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/docs/plans/2026-12-06-redspace-office.md
[message-tree]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/message-tree.ts#L49
[read-stored]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/message-v2.ts#L1751
[filter-effect]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/message-v2.ts#L1888
[prompt-user]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/prompt.ts#L1672
[queue-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/test/session/prompt.test.ts#L2219
[rewind-helper]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/rewind-window.ts#L5
[restore-handler]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/session-reader.tsx#L1023
[rewind-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/rewind-window.test.ts#L18
[terminal-owner]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/index.tsx#L395
[terminal-mount]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/index.tsx#L1097
[terminal-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-terminal.spec.ts#L97
[composer-parser]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/composer-files.tsx#L140
[composer-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-composer.spec.ts#L130
[permissions]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/workspace-settings-code.tsx#L34
[avatar-handler]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/companion-actions.tsx#L69
[avatar-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-souls.spec.ts#L134
[fork-handler]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/session-reader.tsx#L1127
[reminders]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/index.tsx#L518
[desktop-host]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/desktop/src/renderer/v2.tsx#L145
[reminder-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-reminders.spec.ts#L5
[deep-link-listener]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/desktop/src/renderer/deep-link-listener.ts#L7
[deep-link-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-deep-links.spec.ts#L23
[deep-link-prompt]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/index.tsx#L564
[filter-array]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/message-v2.ts#L1791
[tokens-before]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/src/session/compaction.ts#L1009
[shortcuts]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/workspace-shortcuts.ts
[shortcut-settings]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/src/gui-v2/workspace-settings-keys.tsx#L62
[shortcut-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-settings-code.spec.ts#L165
[send-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/app/e2e/smoke/gui-v2-send.spec.ts#L173
[ci-types]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47673333655
[ci-smoke]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47673333673/job/146157349093
[ci-e2e]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47673333699/job/146157349070
[ci-test-run]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47673333673
[concurrent-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/test/session/prompt.test.ts#L4967
[background-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/test/server/httpapi-sdk.test.ts#L938
[dsml-test]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/redspace/test/session/processor-effect.test.ts#L1488
[e2e-scope]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/.github/workflows/e2e.yml#L3
[mac-menu]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/desktop/src/main/menu.ts#L19
[v1-menu]: https://github.com/JiaHuiRed/RedSpace/blob/ef28335cd264b60ded35886406f95bc532d4d5a5/packages/desktop/src/renderer/index.tsx#L337
