> 本包 = **GUI**（`packages/desktop`）：Electron main/renderer、sidecar 与打包入口。
> 日常伙伴由会话绑定，工作区从本项目的 `RedSpace.md` 起步。

# Desktop package notes

- Renderer process should only call `window.api` from `src/preload`.
- Main process should register IPC handlers in `src/main/ipc.ts`.

## Commands

- `bun run typecheck` (from `packages/desktop`)
- `bun run build` → `bun run package`（打包 electron 安装包）
- `bun run dev`（electron-vite 开发模式）
