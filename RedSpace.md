# RedSpace

## 项目偏好与决策

- 提示词按任务交付成本取舍。比较同题的漏交、返工、未命中输入和耗时，保留能改变决定的短例子。[对照与代价](docs/notes/implemented/architecture/2026-10-01-fixed-prefix-contract.md)
- 首页和工作区侧栏接续同一位日常伙伴。工作区的称呼、协作约定与技术复盘由本机项目目录里的 `RedSpace.md` 承接。这里是随仓库发布的项目导读。[同行 V2 设计](docs/notes/implemented/architecture/2026-12-28-workspace-partner-v2.md)

## 当前进度

- 同行 V2 已接入桌面入口和工程引擎。真机回放、旧资料范围与初生对照见[本地交接](docs/plans/2026-12-28-workspace-partner-v2-handoff.md)。
- 赤豆独立桌面版已到 0.8。核对旧存档时同时看回家后的纪念物与原有记录。[旅行与兼容](docs/notes/implemented/feature/2026-12-25-chidou-travel.md)

## 重点教训

- 调整记忆检索先用真实索引格式回放。旧提示曾在八个日常查询中全部漏掉；插件和内核必须只有一个写入请求，冷恢复按已固定的消息去重。[召回复盘](docs/notes/implemented/architecture/2026-12-24-memory-recall-unification.md)
- Chat 与 Code 的身份档案各自独立存放。档案缺失时先按会话归属检查对应目录。[身份归属复盘](docs/notes/implemented/architecture/2026-11-20-companion-soulid-binding.md)
