# RedSpace Code 性能与交付改进计划

> 状态：提案 · 基线：RedSpace master `a093cb9`

**我会先做一件小事：在 Windows 真机上用同一份长会话验收「冷开 → 收起长思考 → 切走再回来」，然后只修最慢的那段。** 现在已经有不少针对性的减负。再上一轮全局重构，反而很难说清楚体验是变快了，还是只是换了一套实现。

## 最近的工作重心

基线是 [master a093cb9](https://github.com/JiaHuiRed/RedSpace/commit/a093cb92e117b21e0963928b9e8bf2480101bf79)（0.20.11 源码），回看 11 月 27 日至 30 日的 70 条 master 提交记录；没有把 dev 上独有的工作算进 master。我的判断是：近期开发在收紧三笔日常开销，同时把 Chat 从 Code 的工作节奏里拆出来。

- **模型开销。** [固定前缀减重](https://github.com/JiaHuiRed/RedSpace/commit/1ff0aab50d83fa76b7a292adfa4f86e4b451fdda)收掉重复的工具规则和空转注入器；[诊断序列化](https://github.com/JiaHuiRed/RedSpace/commit/11fa19fc3b1bfea473e73e02bd9ad61418121116)和[会话热路径](https://github.com/JiaHuiRed/RedSpace/commit/97d8b3c281d8eb51f837f076c7e3c0cc1ece5579)则刻意不改模型看见的字节。这个分法值得保留：能从本地省，就不动缓存前缀。
- **人的等待。** [长会话内容生命周期](https://github.com/JiaHuiRed/RedSpace/commit/2bf9cdfcadd4c89f62e75e1d17dae4b2f0e9a95f)、[附件按需加载与冷开索引](https://github.com/JiaHuiRed/RedSpace/commit/13a9bc65aa2b0fd5781cb5fd93ec4bf2c17e5069)、[TUI 长会话跳转](https://github.com/JiaHuiRed/RedSpace/commit/8ce93873fde0aae6f70f23f53edea8b5da0182ba)和[Sidecar 压缩](https://github.com/JiaHuiRed/RedSpace/commit/1d0932a809c703959abe212093a90ae2bb4fffcb)分别在减少渲染、传输、查找和压缩。Windows 样本中，历史分片序列化 22.02 → 1.41 MiB，复制库上的边界查询中位数约 63 ms → 不足 1 ms；前者是载荷，后者是查询，不等于实际切会话的耗时。
- **返工与误判。** [会话执行记录](https://github.com/JiaHuiRed/RedSpace/commit/0f963f7cbf632b9bd0a103dac50835708fae7a73)让卡住的阶段可查；[读后重试](https://github.com/JiaHuiRed/RedSpace/commit/b7c2fa2b98d8ba6ba33895170cfd88008c01b050)允许修好前置条件再编辑；[MCP 回包丢失](https://github.com/JiaHuiRed/RedSpace/commit/6577231105ac23adebee406ff82ce83ed896e40f)不重放结果未知的写入；[回归测试剪枝](https://github.com/JiaHuiRed/RedSpace/commit/b3d7111ecf672e42718b8f7b5492f86f0a200b2a)合并或删除 21 个重复、陈旧或只测死代码的用例。共同方向是让正确的下一步更容易做，而不是多背一条规则。

## 外部对照

**OpenCode：借预算边界，不搬压缩策略。** [上游 compaction 文档](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/compaction.mdx)和[实现](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/compaction.ts)把摘要、近期保留区和长工具结果裁剪明确分开。RedSpace 已有压缩边界与原始记录，先标清 GUI 投影和模型历史各自的账，不照抄截断阈值，更不把 GUI 的附件引用送回模型。

**Pi：借「同份历史，两种投影」。** [Pi 会话格式](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)按活动叶节点还原分支，保留范围内的非消息条目可用于交互展示，用量条目不进入模型消息。RedSpace 不需要换 JSONL：继续用现有 SQLite 和消息树来区分「桌面要显示的记录」与「这一轮模型要看的上下文」。

## 下一轮怎么做

### P0 用一次 Windows 回放找到真实瓶颈

复用 [session-timeline smoke](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/app/e2e/smoke/session-timeline.spec.ts) 的操作轮廓，加一份脱敏的历史副本：长思考、闭合工具、内联图片、至少一个压缩边界和一个分支。取采样后的冻结副本，在同一台机器、同一构建设置下跑；冷开和暖开分记，每组各 10 次，记中位数和最慢一次，不拿小样本报 p95。

四个读数就够：启动到首屏可输入、点会话到末条正文出现、折叠到下一帧绘制、切回到旧滚动锚点恢复。顺手保留第一屏历史字节和附件请求数作定位证据。对照 [GUI 附件与 SSE 投影](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/docs/notes/implemented/bug-fix/2026-11-29-gui-tool-attachment-loading.md)、[历史窗口](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/app/src/context/message-window.ts) 和 [时间线内容生命周期](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/docs/notes/implemented/bug-fix/2026-11-29-gui-content-lifecycle.md)。如果只有升级后首次开库慢，把迁移与日常冷开分开记。

**只修一个点。** 传输慢，就追首批历史与序列化；传输已快但折叠掉帧，就追闭合内容的 Markdown/DOM；切回丢定位，就追保留窗口与补拉。建议保留补丁的门槛：最慢的那项中位数至少改善 20%，其他三项不超基线波动，切分支、补前页、点开原图仍正常。达不到就停，不用为漂亮数字继续拆模块。

### P1 让执行记录能回答「慢在哪，花在哪」

沿用 [出站证据](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/request-evidence.ts#L181)、[飞行记录仪](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/flight-recording.ts#L78) 和 [会话 HUD](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/app/src/pages/session/composer/session-activity-hud.tsx#L89)，挑一轮本地准备较重、另一轮上游首块慢的会话验证。如果界面仍让人误判，就在现有详情页显示「本地准备 / 出站至响应头 / 响应头至首块」。第二段含上传和上游排队，不能标成纯上传耗时。失败、续写和重试按请求 ID 单列，缺失的 usage 不借旁边一笔补齐。

前缀变化复用 [首差异定位](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/prefix-shape.ts#L106)，显示变化段名与计数，不保存新的完整提示词副本。验收用两条录制样本：只改 GUI 时模型出站内容不变；一次真实重试不会重算另一笔用量。缓存命中以供应商回报为准，指纹稳定不等于缓存一定命中。

### P2 把能自己修复的路留给 Code，把验证压到最小

继续用 [同会话补读后编辑](https://github.com/JiaHuiRed/RedSpace/commit/b7c2fa2b98d8ba6ba33895170cfd88008c01b050)作正例、[未知结果的 MCP 写入](https://github.com/JiaHuiRed/RedSpace/commit/6577231105ac23adebee406ff82ce83ed896e40f)作反例：前者给实际工具结果，后者保留未知状态，不自动再写一次。下一次行为回归优先复用现有场景，验收一次真实落盘、一次禁止重放；有明确失败再补一个回归。桌面改动用目标 Windows 路径验收，夜间保留跨平台覆盖；不把整个 nightly 当每次 UI 改动的交付票据，也不为界面性能新增模型提示。

## 交付与不做

首轮交付一张前后对照表、一段同轨迹 Windows 回放、至多一个热点补丁。先用半天取基线，够明确再给热点约一天；若机器上没复现，交测量结果，不立重构项目。不换存储、不重写整个会话加载、不统一 GUI 和 TUI 渲染器。Chat 的前台和后台边界单独评估。
