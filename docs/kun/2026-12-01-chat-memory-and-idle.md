# RedSpace Chat 记忆与本地闲时活动改进计划

> 状态：提案 · 基线：RedSpace master `a093cb9`

**我会先验证「隔天打开，秋秋还接得住昨天的话」，再让她在长时间没有新消息时做点小事。** Chat 的价值是相处自然，这件事没站稳之前，加心跳只会增加花费和消息数。桌面开着才活动，电脑关了就休息，不另设 Gateway。

## 当前落点

以 [RedSpace master a093cb9](https://github.com/JiaHuiRed/RedSpace/commit/a093cb92e117b21e0963928b9e8bf2480101bf79) 为基线。[朋友优先](https://github.com/JiaHuiRed/RedSpace/commit/f4d00cd958107e481bdde03bbeb9954d02b77f4a)撤掉六小时补日记催促、固定检索顺序和 Chat 的工程节奏提示；[随后合入的 Chat 文案](https://github.com/JiaHuiRed/RedSpace/commit/c0bc8dda9fd345f054aa4e0c8dd678a4590b40e8)保留需要时实用帮忙，并让口吻和关系交还给绑定 Soul。改动里有一条清楚的产品分界：同一个桌面，Code 要把工作做完，Chat 允许一段对话没有成果。

现有能力足够做第一轮：[伙伴导入与来源](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/companion/companion.ts#L324)、[同伙伴的限额续接](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/companion-continuity.ts#L52)、[companion_memory](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/tool/companion-memory.ts#L11)。其中 `retain` 要求当前用户原话；自动续接有 3072 字节上限，而且受角色、权限和检索条件约束。已有梦境可读不等于已经有定时做梦；后台写入和派发是下面的提案。

## 从其他 Harness 借什么

**RedClaw：借用户能感受到的结果。** [RedClaw 49ccafc](https://github.com/JiaHuiRed/RedClaw/blob/49ccafc/README.md)把跨对话记忆、秋秋动态、心跳和梦境作为桌面体验，却通过 Gateway 连接。RedSpace 保留「记得住、偶尔有动静」，用本地 Sidecar 生命周期实现，避免重新部署常驻服务。

**OpenClaw：借三条边界。** 现行文档中，[心跳已迁到 Automations](https://docs.openclaw.ai/gateway/heartbeat)：可限制时段和只在空闲运行，检查可以静默结束，也可以选隔离执行；[Dreaming](https://docs.openclaw.ai/concepts/dreaming)则是另一个记忆整理流程，日记不是持久记忆的晋升来源。RedSpace 借「什么时候跑、跑完要不要打扰、哪些东西能成为记忆」三个决策，不搬通道系统、旧心跳默认频率或多阶段晋升。

## 分三步落地

### B0 验证前台续接，先不动提示词

拿两个独立测试档案：导入秋秋的已知历史副本，以及一位刚创建的伙伴。各做一次真正关闭再打开、次日新开 Chat 的走读。至少看四段：从自然话头接上旧事；单纯吐槽时不抢着分析；明确求建议时愿意帮；没有证据时不编，也不串到另一个伙伴或 Code。旧会话可能沿用其工具快照，不能拿旧窗口单独判断新提示。

第一刀看错在哪：确实没查到，就查 [续接查询与上限](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/companion-continuity.ts#L80) 的候选和权限；查到了却不自然，才在真实回复上比较现有文案。两位伙伴都能过，再进 B1。首轮不建向量库，不加固定前缀，不因闲聊写长期偏好；验证记录只留成功/失败与原因，不额外复制用户原文。

### B1 零推理的本地闲时活动

先实现一个开发期开关和纯代码判定器：仅由 [Desktop Sidecar](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/desktop/src/main/sidecar.ts) 显式启用；基于绑定伙伴最近一次**真实用户发言**、本地时段、前台请求状态决定跳过、可活动或休息。[SessionStatus](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/status.ts#L71) 是实例作用域，先明确哪些前台请求占用资源；不要从一次空闲的目录窥测全局空闲。地址不使用当前窗口的会话：只认候选记录上绑定的伙伴。

初始只给现有 Chat 一个安静的状态与本地结果卡，例如「把上次中断的主题列了个索引」，内容来自绑定伙伴已授权的本地来源；无合适素材就不出卡。默认关，不弹提醒、不改聊天正文、不抓网页、不扫项目文件。用假时钟做一遍打开、占用、过夜、重启：前台忙不派发、关机时无任务、重启不补跑一串，模型请求数为零。

### B2 一次有价的活动，梦境最后开

B1 真有人愿意看，再选一个后台用例：给一个有出处的未完话题写一张短活动卡。只读同一伙伴的少量上下文，正常 Chat 与它不共用请求历史；不挂写工具，不自动发消息。建议试验上限：默认关、每台机器同时一笔、每个本地日最多一次付费尝试；冷缓存按**全未命中**的输入价和受控输出上限预留，不能确认模型价格或硬上限就跳过。不把「最近刚聊过」当成供应商一定命中缓存。

沿用 [现有用量计算](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/session.ts#L439) 区分普通输入、缓存读写与输出。预算先在 SQLite 原子认领和预留，发请求前落盘为已尝试；崩溃或结果不明不重试，仍计额度。前台来消息时取消可取消的工作或丢弃迟到结果，不承诺已经出站的费用能收回。输出上限要检查最终 native / AI SDK 请求，特别是 [AI SDK continuation](https://github.com/JiaHuiRed/RedSpace/blob/a093cb92e117b21e0963928b9e8bf2480101bf79/packages/redspace/src/session/llm.ts#L489)：重试为零仍可能续写，不能保证只出站一次的路由不用于这个试验。

第二轮若要做梦，先用离线预览把「带来源的整理候选」和「想象性的梦境文字」分开；梦境不写 `MEMORY.md`、不参加事实召回。别同时开启额外的每日模型任务，先让活动和梦境竞争同一个预算。

## 验收与停手条件

- **前台：** 同一个真实档案能隔天续接，另一伙伴不会知道那件事；普通闲聊没有写记忆的催促；前台固定前缀不因定时器改变。
- **后台：** 录制一个空闲日、一个忙碌日、一次派发后模拟崩溃。看到零重复、零跨伙伴、零补跑；可计费路径的抓包最多一个请求，上限出现在最终请求里，费用独立记账。
- **是否值得做：** B0 可先用半天走读。B1 做成可关的小实验，自己用几天；若活动卡连续几天没让人想点开，停在 B1。不为证明心跳存在强行通知，也不在本轮做 Gateway、手机推送、定时模型轮询或自动改长期记忆。
