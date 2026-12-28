# 电脑操作交互摩擦与延迟优化

2026-12-25 · [电脑操作 1.3 实施记录](../notes/implemented/feature/2026-12-25-computer-use-13.md)

第 1、2 项已落地。单击后未派发的短暂失焦可重新观察一次，用户手动暂停仍撤销输入框许可。第 3 项沿用原生精确读回，并补充回车前的同值复核和失焦诊断。第 5 项增加空扫描提示，不跳过真实查询。第 4 项局部回图保留为后续方案。以下记录原始问题与候选设计，行号以提案时的版本为准。

关联决策：[电脑操作 1.0：单窗授权、可见操作与派发回读](../notes/implemented/feature/2026-12-17-computer-use-10.md) · [Windows 验收](computer-use-windows-qa.md) · [1.0 调研](computer-use-1.0-research.md)

## 实测背景

本机 Code 主会话在已授权的 ChatGPT 窗口（RedMind 模式）里发出一句打招呼并读回回复，用户体感完整流程约四五分钟。实际工具序列为 11 次调用：`computer_status` → 全窗观察 → 点输入框 → 局部观察 → 全窗观察 → `computer_type` 被 `Paused` → 用户从 composer 点「恢复操作」 → 全窗观察 → 再点输入框 → `computer_type` → 点发送 → 全窗观察确认回复。其中全窗 PNG 回传 5 次，每张约 120–150 KB base64（1488×806）。

这不是精确计时拆解，但从调用序列可以直接定位耗时结构：

- 驱动自身采样等待 `[100, 200, 350, 350] ms`（[`controller.ts:855`](../../packages/redspace/src/computer-use/controller.ts)）合计不足 1 秒；延迟主要来自「每次动作要配一次新观察 + 一次模型往返」和一次用户手动恢复。
- 一次普通对话（聚焦 → 输入 → 发送 → 读回复）被迫走 3 轮输入动作、5 次截图回传；跟同样一句直接对话十几句的节奏相比，摩擦几乎全在协议层。

## 瓶颈定位

| 现象 | 实现位置 | 影响 |
| --- | --- | --- |
| 一个 `observationID` 只能配一个动作，60 秒有效 | [`tools.ts:132`](../../packages/redspace/src/computer-use/tools.ts)、[`controller.ts:651`](../../packages/redspace/src/computer-use/controller.ts)、[`controller.ts:658`](../../packages/redspace/src/computer-use/controller.ts) | 确定性三步也要三轮观察与模型决策 |
| 焦点未就绪即 `deny` → `pause()` | [`actions.ts:128`](../../packages/redspace/src/computer-use/actions.ts)、[`controller.ts:740`](../../packages/redspace/src/computer-use/controller.ts) | 一次可恢复的焦点抖动升级成用户介入；恢复时 `invalidate()` 清掉 observation 与 `editGrant`（[`controller.ts:138`](../../packages/redspace/src/computer-use/controller.ts)），再花一轮观察与点击 |
| `type` 缺少语义回读时只能报 `Could not verify` | [`verification.ts:73`](../../packages/redspace/src/computer-use/verification.ts) | 逼模型额外观察一帧核验，还不能放宽为盲重试 |
| 动作帧总是全窗，`region` 只读 | [`controller.ts:692`](../../packages/redspace/src/computer-use/controller.ts)、[`controller.ts:906`](../../packages/redspace/src/computer-use/controller.ts) | 每步都付全窗图像 token 与读图时间；`FRAMES_PER_TURN = 8`（[`controller.ts:85`](../../packages/redspace/src/computer-use/controller.ts)）很快见底 |
| Electron / 自绘窗口 UIA 返回空控件 | 本次 `computer_observe` 返回 `No accessible controls reported` | 模型会先试探 `controls=true` 或 `find`，白花一帧，再退回像素坐标 |

## 优化项

### 1. 一次观察 → 有界短动作序列

**现状**：`canMutate` 要求请求的 `observationID` 与最近一次整图观察相等，一次观察消耗后即作废。

**改法**：在已确认同一个 Edit 控件的本轮授权（`editGrant`，[`controller.ts:770`](../../packages/redspace/src/computer-use/controller.ts)）之上，允许一次工具调用提交 2–3 步有界序列，例如「打字 + Enter」或「单击 + 打字」。序列仍由驱动逐派发，每一步之前重新执行 `watch.inspect`、`checkPolicy`、`fresh()`、策略与授权复核，复用 [`controller.ts:821`](../../packages/redspace/src/computer-use/controller.ts) 的 native prepare 最后同步屏障；任一步结果不确定即立即停止后续步骤并进入 pause 状态，等待用户确认后再继续。

**安全边界**：不改窗口身份/几何复核、不改敏感操作逐次确认、不跨控件复用授权、不自动重试。每步都进同一个 `ComputerRecord` 审计链。

**收益与代价**：把「点输入框 → 打字 → 发送」的模型往返从三轮压到一到两轮，是收益最大的一项；代价是 `Request` schema、审批文案和记录结构要表达有界序列，测试面增加多步中途停止的分支。

### 2. 把「焦点抖动」从全暂停里摘出来

**现状**：`approval()` 对无控件证据的 `type`/`key` 返回 `deny`（[`actions.ts:128`](../../packages/redspace/src/computer-use/actions.ts)），控制器直接 `pause()` 并要求用户从 composer 恢复（[`controller.ts:740`](../../packages/redspace/src/computer-use/controller.ts)）；恢复动作同时清空 observation、`editGrant`、`point`（[`controller.ts:138`](../../packages/redspace/src/computer-use/controller.ts)）。

**改法**：区分两类拒绝——密码字段、禁用控件、策略上限、审批被拒仍按原规则暂停；「刚点完焦点尚未落到 Edit / UIA 暂未报出焦点」返回一次明确诊断（如「焦点未就绪，请重新观察后再输入」），保持授权有效、不升级成全暂停。暂停恢复时若窗口身份、几何、模式和策略均未变，可保留 `editGrant` 的输入授权作用域（仍需重新观察拿新 `observationID`），避免重复审批。

**安全边界**：保护字段、策略变更、目标变化、审批拒绝照旧立即暂停；不复用过期截图或过期控件证据。

**收益与代价**：消掉本次最贵的一次用户介入与二次进入成本；代价是 `approval()` 的返回类型要细分原因，并在测试中把「可恢复抖动」与「必须暂停」分开覆盖。

### 3. `type` 的回读校验吃上可用的语义信息

**现状**：`verification()` 对 `type` 只认 UIA `sent === "matched"`，拿不到就返回 `Could not verify the requested text`（[`verification.ts:73`](../../packages/redspace/src/computer-use/verification.ts)）。

**改法**：对普通 Edit 沿用「写入后读回」路径——整栏替换已有旧值比对与读回校验，普通输入也做一次同一控件的 `watch.inspect`，比较 value 的长度或摘要；能确认写入就给 `verified`，拿不到语义证据仍保持 `uncertain`，不凭画面猜输入内容。同时把 `No clear visual change` 区分为「焦点仍在、内容未变」与「焦点丢失」，前者不再等同暂停。

**安全边界**：结果状态严格区分「已验证成功 / 未确认」，只有已验证成功才允许进入下一步；日志仅记录输入长度与脱敏摘要。

**收益与代价**：减少一次因「无法核验」触发的复核观察；代价是原生读回能力在 UIA 不暴露 value 的窗口上拿不到收益，需按窗口降级。

### 4. 动作回帧优先给变化区域

**现状**：`region` 只用于只读观察（[`controller.ts:692`](../../packages/redspace/src/computer-use/controller.ts)），动作返回帧一律全窗（[`controller.ts:906`](../../packages/redspace/src/computer-use/controller.ts)）。

**改法**：动作后已有 32×32 指纹与 `visualChange` 判定（[`verification.ts:13`](../../packages/redspace/src/computer-use/verification.ts)），可让动作帧优先返回变化区域的局部图并绑定新的 `observationID`，只在模型明确需要全局定位或窗口几何变化时给整图。`FRAMES_PER_TURN = 8` 可按「动作帧 / 主动观察帧」分别记账，或改为以字节预算为主。

**安全边界**：`observationID` 与交付图像严格绑定，越界、混用、过期、窗口几何变化仍拒绝；不减少派发前的复核次数。

**收益与代价**：降低每轮图像 token 和读图时间，缓解长流程预算耗尽；代价是坐标换算与「局部图能否作为下一次动作依据」的契约要写清并测透，避免引入坐标歧义。

### 5. 控件可用性早说、授权期内缓存

**现状**：Electron / 自绘窗口常无 UIA 控件树，模型仍会先试 `controls=true` 或 `find`，白花一帧才退回像素坐标。

**改法**：观察输出附一个轻量的控件可用性信号（如「本窗口无语义控件，后续用坐标」），并在同一次授权期内缓存该判断，窗口身份/几何或模式变化时失效；Plan 模式的按名查找每次执行真实 UIA 查询，可用性缓存仅用于提示当前窗口是否具备语义树。

**安全边界**：UIA 权限范围、保护字段策略与「No matches is inconclusive」的状态语义均保持原定义。

**收益与代价**：省掉每轮开头的试探帧；代价只是返回文案与缓存失效条件。

## 不动的安全底线

以下约束是这次能安心把 ChatGPT 窗口交给助手的前提，优化不能从这些地方省：

- 单窗独占授权、应用上限（`exe` / AUMID / SHA-256）与策略变更即停（[`policy.ts:70`](../../packages/redspace/src/computer-use/policy.ts)、[`controller.ts:185`](../../packages/redspace/src/computer-use/controller.ts)）。
- 派发前最后同步屏障、窗口身份与几何复核、60 秒观察有效期（[`controller.ts:821`](../../packages/redspace/src/computer-use/controller.ts)）。
- 敏感操作逐次确认、密码字段禁用、未确认动作不重放、重复操作摘要拦截（[`verification.ts:87`](../../packages/redspace/src/computer-use/verification.ts)）。
- 不抢前台、不系统级按键、不剪贴板、不截桌面（1.0 决策「备选与否决理由」）。

## 实施顺序与验证

建议先做 **1 + 2**：一个压往返轮次，一个消掉最贵的用户恢复；改动集中在 `packages/redspace/src/computer-use/` 的 `controller.ts`、`tools.ts`、`actions.ts`，对现有安全测试面影响可控。3、4、5 属体验精修，可在 1+2 的契约稳定后跟上。

**单元测试**：在 `packages/redspace/test/computer-use/` 补齐序列中途停止、焦点抖动不暂停、暂停恢复后授权作用域、局部观察编号绑定、UIA 不可用缓存失效的用例，跑 `bun test --timeout 30000 ./test/computer-use/` 与 `bun run typecheck`。

**Windows 真机对照**：沿用同一窗口、同一句打招呼（聚焦 → 输入 → 发送 → 读回复），前后各跑若干次，按「模型工具往返数、全窗图回传数、用户审批/恢复次数、未确认动作数、墙钟」五项对照；同时验证密码字段、策略文件变更、窗口移动/缩放、审批拒绝仍按原边界停止。墙钟收益来自工具往返与恢复次数的下降，派发前复核步骤全部保留。
