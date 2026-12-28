# RedSpace

## 项目偏好与决策

- 提示词按任务交付成本取舍。比较同题的漏交、返工、未命中输入和耗时，保留能改变决定的短例子。[对照与代价](docs/notes/implemented/architecture/2026-10-01-fixed-prefix-contract.md)
- 主会话的搭档在新建时确定。换模型、重启、临时换人都保留旧窗身份。同一工作区共享项目结论，个人成长按工作区和 Code Soul ID 分别记录。[身份与快照](docs/notes/implemented/architecture/2026-10-07-soul-system-v2.md) · [同行设计](docs/notes/implemented/architecture/2026-12-25-workspace-partner-v1-1.md)

## 当前进度

- 同行 V1.1 用 `--partner` 按工作区启用。装配与跨窗接续已接通，真实项目还要观察无人提醒时是否主动写、换人能否接手，以及是否引入流水账。[试点与验收](docs/notes/implemented/architecture/2026-12-25-workspace-partner-v1-1.md#现在怎样试)
- 赤豆独立桌面版已到 0.8。核对旧存档时同时看回家后的纪念物与原有记录。[旅行与兼容](docs/notes/implemented/feature/2026-12-25-chidou-travel.md)

## 重点教训

- 调整记忆检索先用真实索引格式回放。旧提示曾在八个日常查询中全部漏掉；插件和内核必须只有一个写入请求，冷恢复按已固定的消息去重。[召回复盘](docs/notes/implemented/architecture/2026-12-24-memory-recall-unification.md)
- Chat 与 Code 的身份档案各自独立存放。档案缺失时先按会话归属检查对应目录。[身份归属复盘](docs/notes/implemented/architecture/2026-11-20-companion-soulid-binding.md)
