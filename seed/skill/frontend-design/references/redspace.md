# RedSpace 设计系统事实

只在 RedSpace 工作区（`E:/AI/RedCode`）内有效。改动前用「怎么查」里的命令重新核对，本文件会随代码漂移。

## V1

- 颜色与字号源文件：`packages/ui/src/styles/theme.css`。字号 5 档：`--font-size-x-small` 11 / `small` 13 / `base` 14 / `large` 16 / `x-large` 20。
- Tailwind 字号映射与圆角：`packages/ui/src/styles/tailwind/index.css`。
- 表面按**角色**命名：`--surface-base`、`--surface-brand-base`、`--surface-diff-add-base` 等。
- 调性偏 macOS。按角色选择背景、内凹、抬升、浮层或遮罩。主要交互卡片可轻微抬升并逐渐加深阴影，密集列表用更克制的反馈。
- 代码、Diff、终端沿用专用排版。

## V2

- token 在 `packages/ui/src/v2/styles/`：`colors.css`（色阶）+ `theme.css`（语义）+ `tailwind.css`（只 import 前两者）。
- 组件在 `packages/app/src/gui-v2/`，入口 `packages/app/v2.html` 与 `src/v2.tsx`，样式入口 `src/gui-v2/gui-v2.css`。
- **V2 只有颜色与阴影 token，没有字号、圆角、间距 token。** `theme.css` 的变量只有 background / state / icon / overlay / text / elevation / illustration / border 八类。`tailwind.css` 里 `radius` 出现 0 次。写死是现状，不是违规——按 SKILL.md 的默认档位取值。
- 表面按**层级**命名：`--v2-background-bg-base` / `-deep` / `-layer-01..03` / `-inverse` / `-contrast` / `-button-neutral` / `-accent`。不是角色命名，别把 V1 的 `surface-*` 名字套过来。
- **V2 入口不加载 V1 的 `index.css`。** V2 组件只引用 `--v2-*`。引用 V1 的 `--surface-*` / `--text-weak-*` / `--border-weak-*` 会静默落到硬编码 fallback，深色主题下弹层、菜单、卡片会变成白底色块。
- V2 主题色：`--v2-blue-*`、`--v2-red-*`、`--v2-purple-*` 等色阶在 `colors.css`；语义色在 `theme.css`。工作台强调色是 `gui-v2.css` 里定义的 `--workbench-accent` / `--workbench-tint`。

## 怎么查

```bash
cd E:/AI/RedCode
# 确认某类 token 到底有没有
grep -oE "\-\-v2-(radius|space|spacing|font)[a-z0-9-]*" packages/ui/src/v2/styles/*.css | sort -u
grep -oE "\-\-font-size-[a-z-]+: [^;]+" packages/ui/src/styles/theme.css
# 找 V2 里误用 V1 token 的地方
grep -rn -- "--surface-\|--text-weak\|--text-strong\|--border-weak\|--border-strong" packages/app/src/gui-v2/
# 统计硬编码档位发散程度
grep -rhoE "border-radius: [0-9]+px" packages/app/src/gui-v2/*.css | sort | uniq -c | sort -rn
grep -rhoE "font-size: [0-9]+px" packages/app/src/gui-v2/*.css | sort | uniq -c | sort -rn
grep -rhoE "font-weight: [0-9]+" packages/app/src/gui-v2/*.css | sort | uniq -c | sort -rn
```

## 已知的发散现状

261207 统计 `packages/app/src/gui-v2/*.css`：圆角 19 种取值、字号 12 档、字重 11 种（其中 8 种是可变字重中间值）、阴影 3 套、强调色 5 种。新改动按 SKILL.md 默认档位收敛，不要再添新取值。
