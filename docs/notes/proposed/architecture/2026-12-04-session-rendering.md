# RedSpace 会话渲染重构：历史与流式尾轮分开

状态：proposed。RedSpace 源码基线 `63572423`，2026-12-04。

本文保留三仓源码证据和会话渲染取舍。整个 GUI 的迁移顺序、TODO 与实测进度见 [GUI V2 总纲与施工账本](../../../plans/2026-12-04-gui-v2.md)。

要改善的是长会话打开后多久能打字、回复生成时能不能顺畅上翻，以及展开工具结果后阅读位置会不会跳。布局不在这次讨论里。**第一版建议保留 Electron、SolidJS 和后端 sidecar，用同一份数据对照新旧会话视图。** 三个参照版本的桌面端都用了 Electron，渲染策略却不同。下面比较的是源码，不是同机跑分；RedSpace 的现场瓶颈也尚未定因。

## 三个参照：一段新文字到了，谁需要更新？

### ZCode `a4b44451`：让尾轮自然长高

ZCode 的 React 时间线把已完成的历史按整轮虚拟化，历史分区按引用复用。尾轮是虚拟列表之外的普通 DOM，追加文字不必先估算尾轮行高。它有一条很适合借的断言：向活动轮发八次更新，活动轮确实渲染，而无关历史轮的渲染次数是零。这个用例放在 `manual-review/pending`，不能当作默认 CI 已经提供的保证。

整轮也是这种做法的最小单位。一轮里如果有上百次工具调用，即使只挂这一轮，工作量仍可能很大。另一个易忽略的区别是：宽屏轮次导航满足条件时会主动补齐旧历史；屏幕外没有 DOM，不代表数据没进内存。

源码：[历史分区](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationTimeline.tsx#L448-L450)、[历史与尾轮的挂载位置](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationTimeline.tsx#L2091-L2153)、[导航补历史](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationTimeline.tsx#L751-L785)、[渲染隔离断言](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/test/browser/manual-review/pending/message-render-isolation.test.mjs#L93-L109)。

### DeepSeek Harness `841f76d3`：收事件和画屏幕各有节奏

会话层按顺序把增量合入状态，React 不必为每一段文字更新一次。高频输出等三个 `requestAnimationFrame` 回调再发布；需要立即显示的变化会取消等待，直接发布。聊天正文按页加载，已加载的条目按 key 挂载和订阅；执行轨迹表才在有更早历史或记录超过 100 条时启用虚拟化。两个视图没有硬套一种列表。

值得借的是区分更新的轻重缓急，而不是照抄“三帧”：合并发布会推迟一部分文字上屏，连续翻页也会增加聊天 DOM。它的浏览器基准造了 1,000 个侧栏会话、500 轮历史和 500 次工具调用；脚本记录耗时、校验样本规模，但不设耗时门槛。

源码：[增量处理与发布](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/client/conversation/assembly.ts#L187-L236)、[聊天节点](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/ChatFlow.tsx#L47-L63)、[轨迹表](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/TrajectoryTable.tsx#L2380-L2409)、[浏览器基准与样本](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/web/tests/complex-history.perf.ts#L1-L59)。

### OpenCode `1f6c458b`：正文变长，不等于列表结构改变

OpenCode 的 Solid 时间线把两个问题拆开：一行是否可见，由正文空／非空的变化通知列表；已经可见的行直接读取最新正文。用户向上翻、主动回到底部、定位某个工具，也各有明确的滚动状态。图片加载让行变高，不代表读者想换位置。

这种做法给可变高度历史留下了清楚的行为约束，但虚拟列表仍要处理焦点和测高补偿，已加载历史也仍有按全量建立的索引。它的流式基准在 320 轮工具密集历史上每秒送 40 段增量，记录帧间隔和布局耗时；不是只等最后一句出现就算通过。

源码：[正文与行结构的订阅边界](https://github.com/anomalyco/opencode/blob/1f6c458b037277a32025707b92c2b102d97f09ae/packages/session-ui/src/timeline/projection.ts#L164-L205)、[滚动状态与用户手势](https://github.com/anomalyco/opencode/blob/1f6c458b037277a32025707b92c2b102d97f09ae/packages/app/src/session/timeline/machine.ts#L22-L45)、[测高补偿](https://github.com/anomalyco/opencode/blob/1f6c458b037277a32025707b92c2b102d97f09ae/packages/app/src/session/timeline/virtualizer.tsx#L289-L299)、[流式基准](https://github.com/anomalyco/opencode/blob/1f6c458b037277a32025707b92c2b102d97f09ae/packages/app/perf/stream.bench.ts#L27-L70)。

## RedSpace 已有的对照

RedSpace 已经有 [16 ms 事件批处理](../../../../packages/app/src/context/global-sdk.tsx#L49-L50)。[虚拟列表与普通 DOM](../../../../packages/app/src/pages/session/message-timeline.tsx#L2921-L2959)也已经共用一份行数据、分页和行组件，不用写原型就能先比较列表容器的影响。这里的“普通 DOM”挂载当前窗口的全部行，**不是** ZCode 的“只把尾轮放在普通 DOM”。

切会话时还有一条[最多 90 次的强制贴底纠偏路径](../../../../packages/app/src/pages/session/message-timeline.tsx#L1378-L1396)，[用户滚动会中止纠偏](../../../../packages/app/src/pages/session/message-timeline.tsx#L1445-L1489)，中文输入法组合期间会让路。这是值得在回放里标记的路径，不是“已经找到卡顿原因”。此前[已复现并消除的重复工作](../../implemented/bug-fix/2026-11-29-gui-content-lifecycle.md)有组件级证据，但没有 Windows 桌面帧耗时。

## 第一版的边界

- **历史与尾轮分开。** 已完成的历史按窗口挂载，流式尾轮在普通 DOM 中增长。追加文字只更新对应的内容块；尾轮结束移入历史时，仍能按原标识找回正在读的位置。轮内是否还要再拆，用下方的单轮多工具样本验证。
- **滚动位置只由一处决定。** 正在跟底才追新内容；正在读历史就保持所读位置。分页前插、图片变高和工具展开只上报高度变化，不各自发起滚动。
- **输入不等正文。** 输入框回显不排进模型输出的批处理队列。验收必须覆盖模型连续输出时的中文组合输入，不能只测空闲页面的英文键入。

暂不换框架或桌面壳，同时换掉它们会让前后差异难以归因。现有“全部行进虚拟列表”和“全部行进普通 DOM”都保留作对照；也不预设历史／尾轮分离一定胜出。

## 下次从这里开始：同轨迹回放

先测旧版，再让原型回放同一份脱敏事件序列。固定 Windows 机器、窗口大小、构建模式和输出节奏，冷开与回切分开记。不连真实模型；核对消息顺序、工具结果和末段正文，漏内容的样本不计作提速。

| 样本 | 操作 | 看什么 |
| --- | --- | --- |
| 空会话 | 打开后立即打中文 | 输入到上屏的基线。空会话也卡，先查工作台或桌面进程。 |
| 500 个短轮 | 打开、切走再回来；流式输出时上翻并补一页历史 | 从点会话到可输入、到末轮可见分别多久；补页前后，同一行相对视口的位置差多少。 |
| 一个巨轮 | 一轮内持续追加长思考和上百次工具调用，展开大 diff，同时打中文 | 按键到上屏的延迟、组合输入是否丢字、最慢帧；展开前后阅读锚点有没有被拽走。 |

复用现有[时间线浏览器夹具](../../../../packages/app/e2e/smoke/session-timeline.fixture.ts)，另记无关历史轮是否因纯文本增量重绘。**只有同轨迹下卡顿可重复改善，且没有用丢字、漏内容或滚动跳位换速度，才扩大迁移范围。** 否则保留旧视图，按采样结果重新确定瓶颈。
