# docs

按文档性质分目录；新增文档放进对应目录，不要直接堆在根下。

| 目录          | 放什么                                                                   |
| ------------- | ------------------------------------------------------------------------ |
| `audits/`     | 审计报告与任务书：第三方工程审计、GUI 交互摩擦、harness 落地、TUI 功能审计 |
| `experience/` | 体验/UX 线：优化建议、接力清单、体验审查、整合路线图                     |
| `plans/`      | 方案、路线图与交接快照：子代理角色与派发、DSH 采纳、并行系统收口、computer use |
| `prompt/`     | 提示词与伙伴对话设计：修订提案、固定前缀实验、行为契约                   |
| `reviews/`    | 版本复审收尾报告（按版本号命名）                                         |
| `notes/`      | 技术决策记录，四态目录 + 主题子目录，规则见 `notes/README.md`            |
| `previews/`   | 可交互设计稿与单页 HTML 预览                                                           |
| `assets/`     | 截图与品牌素材                                                           |

[GUI V2 总纲与施工账本](plans/2026-12-04-gui-v2.md)：完整前端的迁移范围、G01–G10 TODO、当前证据和回退条件。[会话渲染调查](notes/proposed/architecture/2026-12-04-session-rendering.md)保留三仓源码对照。

[电脑操作 1.0](notes/implemented/feature/2026-12-17-computer-use-10.md)：单窗驱动、权限与本机预览。[Windows 验收](plans/computer-use-windows-qa.md) · [使用手册](../MANUAL.md#48-授权助手操作一个窗口)

[Computer Use 1.0 参考调研（2026-12-17）](plans/computer-use-1.0-research.md)：codex 与 deepseek-harness 的 CUA 架构、工具契约、授权与 native 协议对照，以及 1.0 已定方向与待定项。

[GUI V2 第三方复审（2026-12-07）](audits/2026-12-07-gui-v2-third-party-followup.md)：九项问题的修复确认、深链草稿与 token 估算的剩余边界，以及固定提交的 CI 证据和 Windows 原生验收范围。

[master UI 与功能完整审计（2026-12-07）](audits/2026-12-07-master-ui-functionality-audit.md)：基于 `d545708e` 的最新合并复核，关闭上份遗留的深链与估算问题，记录远端文件、伙伴设置错误隔离、恢复入口等七项功能发现，以及九项产品改进、CI 快照和实施顺序。

两个留在根下的配置属于运行时契约，不进分类目录：

- `injection-registry.jsonc` — 注入项登记表，`script/check-injection-registry.ts` 读取
- `prompt-patches.yml` — 提示词时效性补丁台账

历史文档保持写就时的结论；搬迁只改指向路径，不改内容。
