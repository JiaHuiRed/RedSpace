## Debugging

- NEVER try to restart the app, or the server process, EVER.

## Commands

- `bun run typecheck` (from `packages/app`)
- Dev: `bun run dev` (from `packages/app`)
- Backend (from `packages/redspace`): `bun run --conditions=browser ./src/index.ts serve --port 4097`
- Open `http://localhost:5173` to verify UI changes (it targets the backend at `http://localhost:4097`).
- `redcode web` starts a local server and opens the local web UI — it proxies nothing hosted.
- 全量单测用 `bun run test:unit`。定向用 `bun run test:one ./src/gui-v2/session-search.test.tsx ./src/gui-v2/session-content.test.tsx`，可一次传多个完整路径。`test:unit` 已指定 `./src`，追加路径会取并集，仍跑全量。

## Testing

- **`mock.module` 必须静态 import 真模块展开**（文件顶部 `import * as m from "..."`，工厂返回 `{...m, 覆盖项}`）：bun 的 factory `original` 实参是 undefined，手工枚举导出面必然残缺——mock 是进程级全局替换，同进程后加载的测试文件会消费到残缺 mock，链接期 `Export named X not found` 直接崩（报错指向真实 dist 路径，极具迷惑性；指纹=单文件绿、全量挂）。行为性替换（如同步版 `createEffect`）同样会泄漏，功能性替身改用真 solid-js `createRoot` + signal 驱动。261003/261012 两犯，详见全局记忆 #658。

## 界面设计与验收

- 可恢复的操作优先保留现场。切换、收起和缩放后，回到原会话能继续工作，内容不串到别处。
- 不可逆的操作保留必要确认。用户明确停止、放弃或撤权后，迟到的结果不能让操作复活。
- 只限制真正有风险的动作。核对鼠标和键盘的行为是否一致，等待写入时仍应允许无关的阅读和起草。

- 视觉效果与交互一起验收。优先复用同场景的组件、主题色和材质。已有 Soul、模型等专用选择器时，保留头像、简介、选中态和键盘操作，避免系统下拉框破坏主题。
- 改动可见界面后，实际打开并查看渲染效果，按影响范围检查深浅色、有无壁纸、窄窗和长列表。兼顾壁纸透出、文字对比度、焦点和弹层边界。减少透明度时保持可读。

## SolidJS

- Always prefer `createStore` over multiple `createSignal` calls

## Tool Calling

- ALWAYS USE PARALLEL TOOLS WHEN APPLICABLE.

## Browser Automation

Use the `webqa` MCP server (configured in `seed/redcode.home.jsonc`, enabled by default):
`webqa_screenshot` 截图、`webqa_interact` 驱动点击/输入/eval（Playwright headless）。
旧 `browsermcp` 已移除，There is no `agent-browser` CLI in this repo.
