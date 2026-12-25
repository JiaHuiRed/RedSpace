# RedSpace

## 项目偏好与决策

- 提示词按任务交付成本取舍。比较同题的漏交、返工、未命中输入和耗时，保留能改变决定的短例子。[对照与代价](docs/notes/implemented/architecture/2026-10-01-fixed-prefix-contract.md)
- 主会话的搭档在新建时确定。换模型、重启、临时换人都要保留旧窗身份。项目结论可交接，私人经历只属于在场的搭档。[身份与快照](docs/notes/implemented/architecture/2026-10-07-soul-system-v2.md) · [同行设计](docs/notes/proposed/architecture/2026-12-25-workspace-partner-v1.md)

## 当前进度

- 同行 V1 可在原工作区由[旧搭档准备交接](docs/notes/proposed/architecture/2026-12-25-workspace-partner-v1.md#给旧搭档的交接)。生产 Code 仍走原入口。下一步验证新窗单次装配、来访隔离和回退。[试点顺序](docs/notes/proposed/architecture/2026-12-25-workspace-partner-v1.md#试点顺序)
- 赤豆独立桌面版已到 0.8。核对旧存档时同时看回家后的纪念物与原有记录。[旅行与兼容](docs/notes/implemented/feature/2026-12-25-chidou-travel.md)

## 重点教训

- 调整记忆检索先用真实索引格式回放。旧提示曾在八个日常查询中全部漏掉；插件和内核必须只有一个写入请求，冷恢复按已固定的消息去重。[召回复盘](docs/notes/implemented/architecture/2026-12-24-memory-recall-unification.md)
- Chat 与 Code 可以有同名身份。档案缺失先查归属，不能借另一模式的稿件补位。[身份归属复盘](docs/notes/implemented/architecture/2026-11-20-companion-soulid-binding.md)
