# RedSpace 工程文档

查行为先看[使用手册](../MANUAL.md)，查版本看[更新日志](../CHANGELOG.md)，查取舍看[现行决策](notes/implemented/)。检索到旧方案时，先核对同一小节的更正和当前代码。已实现的功能也可能在等真机验收。

## 当前工作与验收

每组沿用第一份清单记录结果，其他链接定位具体机制和反例。版本号表示清单的来源，实测须注明实际提交和环境。

- **Code 提示词**　[逐条对照与盲测结果](prompt/2026-12-30-code-prompt-comparison.md)列出 12 处原文、改稿和验收场景，标明本轮采用的 5 处。
- **ZCode 4.2 对照**　[取舍与验收清单](plans/2026-12-27-zcode-v4.2.md)从 TypeScript 附件、撤销完整性和自动 Git 读取开始。
- **同行 V2**　[日常记录、工作区初生与固定前缀](notes/implemented/architecture/2026-12-28-workspace-partner-v2.md) · [本地交接与旧资料整理](plans/2026-12-28-workspace-partner-v2-handoff.md) · [项目导读](../RedSpace.md)。
- **赤豆桌面版**　[0.5 至 1.0 路线与拆分方案](plans/2026-12-25-chidou-desktop-roadmap.md)说明自主行为、双人互动、小游戏和只读存档的边界。
- **长会话缓存**　[请求完整性和前缀复用](plans/2026-12-22-long-session-prefix.md)记录读图、桌面授权、目标变化、大附件恢复和未命中统计的对照方法。
- **历史附件整理**　[零重复时的 Base64 开销与无损整理](notes/implemented/architecture/2027-01-01-legacy-attachment-migration.md)对照预览收益、SQLite 在用页和回看耗时。新消息写入和原件生命周期见[附件共享与去重](notes/implemented/architecture/2026-12-30-attachment-storage.md)。
- **检索与长任务**　[真实模型对照](plans/2026-12-21-rci-verification-first.md)记录首次有效修改和用户实际等待。按[压缩成本](plans/2026-12-20-rci-compaction.md)计算摘要、缓存重建和补读。[工具与交接](plans/2026-12-19-harness-efficiency.md)、[执行收敛](notes/implemented/feature/2026-10-14-execute-prompt-convergence.md)和[历史图片](notes/implemented/feature/2026-10-24-media-eviction.md)共用任务结果。
- **代码与数据**　[交付与清理](plans/2026-12-21-verification-worktree.md)核对无快照补丁和忽略文件的保留范围。[后端性能](notes/proposed/architecture/2026-12-11-backend-hot-path-optimization.md)记录可见分支点查与事件写入。相关边界有[历史费用币种](notes/implemented/bug-fix/2026-09-30-session-cost-currency-truth.md)、[消息树第四阶段](notes/implemented/feature/2026-11-14-message-tree-branching.md)及[MCP 健康检查](notes/implemented/feature/2026-11-05-zcode-v3.17.2-absorption.md)。
- **GUI V2**　[第二轮界面评审](plans/2026-12-23-gui-v2-visual-review.md)记录会话布局和后台字号的复核方法，以及主题、胶囊、伙伴小屋、字体分组与飞行记录仪的五项建议。
- **Windows 桌面**　[十小时使用](plans/2026-12-13-redspace-v1.2.0-10h.md)合并[冷暖启动和跨日接续](kun/2026-12-01-first-pass.md)、[输入法与托盘](notes/implemented/bug-fix/2026-12-05-gui-v2-audit-followup.md)、[通知](notes/implemented/bug-fix/2026-09-30-session-notification-delivery.md)、[桌宠](notes/implemented/feature/2026-11-18-tui-shared-desktop-pet.md)。[安装和升级](plans/2026-12-08-standalone-windows-harness.md)一并核实[依赖树](plans/2026-12-13-redspace-v1.2.0.md)、[进程退出](notes/implemented/bug-fix/2026-10-21-sidecar-supervisor.md)、[WSL 延迟](notes/implemented/bug-fix/2026-10-21-wsl-async-path.md)和[MCP 首次调用](notes/implemented/architecture/2026-11-11-mcp-lazy-startup-and-tool-catalog-stability.md)。[Git Bash 停止命令与后台作业管理](plans/2026-12-23-windows-git-bash-process-tree.md)说明取消、退出和保留规则。
- **电脑操作与跨端**　[Windows 客户端清单](plans/computer-use-windows-qa.md)覆盖[单窗授权与操作](notes/implemented/feature/2026-12-17-computer-use-10.md)。真机按[配对](plans/lan-relay-v0.1.md)、[委托与撤销](plans/lan-relay-v0.2.md)连跑，另核[微信投递与回程](notes/implemented/feature/2026-12-01-weixin-companion-chat.md)。
- **Windows 语音随行**　[中文识别对照与接入计划](plans/2026-12-25-windows-voice-companion.md)从本地录音回放开始，分开验收断句、会话投递、插话停播和任务停止。
- **记忆与交互**　[按需查文档](notes/proposed/architecture/2026-12-01-memory-v4-1.md)核算选用率、正确率、往返和费用。[本机记忆](notes/proposed/architecture/2026-10-19-memory-v4.md)保留人工对账，[伙伴长聊](notes/implemented/architecture/2026-11-29-chat-friend-first.md)和[输入联想](notes/implemented/feature/2026-12-19-composer-next-step-suggestions.md)按实际体验验收。

## 查历史和候选方案

- [Kimi Code 的 400 条提交](audits/2026-12-23-kimi-code-400.md)记录桌面进程回收、透明图转码、缓存读数和 MCP 读帧的实验与验收方法。
- [决策目录](notes/README.md)按四态维护。[提案](notes/proposed/)保留方案和依赖条件，[归档](notes/archived/)和[否决](notes/rejected/)用于追溯。先查已有主题，避免为同一件事另开记录。
- [DSH 采纳路线图](plans/dsh-adoption-plan.md)从子代理回执、搜索完整性和新建文件保护开始，后续按 DeepSeek 和 GPT 分别验证。[FFF 的独立入口](plans/2026-12-20-rci-fff.md)按实际需求重评。其余[计划](plans/)保留写作时的基线，包括 [GUI V2 迁移](plans/2026-12-04-gui-v2.md)与[旧版 RCI 回放](plans/2026-12-20-rci-sessions.md)。
- [审计](audits/)、[体验回顾](experience/)、[版本复审](reviews/)、[提示词实验](prompt/)和[交接](kun/)按当时的版本理解。引用旧问题时核对后续提交。原有路径保留，避免破坏历史链接。
- [视觉方案](Visual/)、[预览与验收页面](previews/)和[素材](assets/)供对照。电脑操作的[离线样页](previews/computer-use-fixture.html)仍用于验收。

根目录保留[提示词补丁台账](prompt-patches.yml)，按复核日期核对模型专属补丁的适用范围与实际表现。
