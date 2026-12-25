# 设计系统硬约束进 frontend-design skill

状态:implemented

## 2026-12-15 通用前端设计与项目约束分开维护

[内置前端设计技能](../../../../seed/skill/frontend-design/SKILL.md) 会随桌面端分发，也会在其他项目中使用。原附页绑定本机路径，还把 V2 已有的字号和圆角变量写成缺失。把具体项目的样式清单放进通用技能，容易让后续实现沿用过期数值。

通用部分保留字阶和语义色约束，要求从实际入口核对组件和主题。新增可见功能也属于设计任务。以侧栏为例，可迁移的判断是能否看清内容、保留背景层次、在展开后辨认并确认选项。不同产品可用留白、色阶或透光材质做到这一点。[视觉实例](../../../../seed/skill/frontend-design/references/visual-craft.md)与[动效细节](../../../../seed/skill/frontend-design/references/motion.md)按需读取。

本仓的实现依据留在[界面设计与验收](../../../../packages/app/AGENTS.md#界面设计与验收)、[工作台材质](../feature/2026-11-28-code-workbench-material.md)和[侧聊选择器](../feature/2026-12-15-side-chat-ui.md)。V2 字阶与圆角取自[主题定义](../../../../packages/ui/src/v2/styles/theme.css)。内置资源以主仓 seed 为准，开发副本按[显式同步约定](2026-12-13-source-home-sync.md)更新。下文记录早期方案与当时的验证数据。

## 2026-09-29 盘查

ZCode（v3.14.3）审计里最值得学的一层，是它把「给 agent 看的规范」做成一等公民：`DESIGN.md` 537 行，开头即声明 This file is meant for coding agents。真正起作用的不是它长，而是其中三条是**硬约束**而非风格建议：

- **字阶是封闭集**：禁止 Tailwind 内置字号与任意值（`text-[13px]`），唯一缩放入口是 `--ui-font-size`；「违反本节视为设计系统缺陷而非风格偏好」。
- **最小档带用途禁令**：`text-ui-2xs` 只准用于图表轴家具。没有这条禁令，最小档会渗进所有地方——层级就是这么塌的。
- **语义色 token 带用途禁令**：background → surface → card → popover → menu 的 elevation 链不许混用，结构面禁作通用卡片色；成功/警告/危险各配一对 foreground token，色盲用户不必只靠色相读状态。

当时 `--font-size-x-small` 有 6 处引用却没有定义，字号静默回退到继承值；另有 100 处像素字号，其中 44 处在 11–14px。前者已在[共享主题](../../../../packages/ui/src/styles/theme.css)定义，后者是历史样本，不是待改清单。

## 当时的取舍

先把字阶和语义色的判断条件放进按需加载的技能正文，不增加每轮提示。后来将具体项目的变量名和文件位置移回项目，避免同一份技能给其他项目带去错误约束。

## 备选与否决理由

- **照抄 ZCode 新建 DESIGN.md / CONTEXT.md**：否决——RedCode 的同类信息已由 `theme.css` 与 CHANGELOG 圆角注释承载，再立一份文档体系就是第三处真相；且新文档不在任何自动加载路径上，等于没人读。
- **在 app 包说明里复制所有变量**：否决——变量归共享 UI 维护，包说明只需指向定义。
- **CI 一次拦下全部像素字号**：否决——统一替换既有字号需要大范围视觉回归，超出技能改动的范围。
- **改 skill frontmatter description 提升触发精度**：否决——description 随 `<available_skills>` **每轮全量注入**，为它付固定前缀不值；现有描述已覆盖「构建前端界面 / 参考图实现风格」的触发场景。

## 当时的验证

技能文件从 6,377 增至 9,907 字节。只改按需加载的正文，工具定义和固定前缀未变。当时验证了清单解析、正文加载和开发副本一致性，没有验证全站字号替换。
