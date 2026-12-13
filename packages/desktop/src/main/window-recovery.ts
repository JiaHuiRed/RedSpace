import type { BrowserWindow, MessageBoxOptions } from "electron"
import { isTrustedRendererUrl, rendererEntry, rendererPage } from "./renderer-url"
import type { createUnresponsiveSampler } from "./unresponsive"

type RecoveryActions = {
  ask: (options: MessageBoxOptions) => Promise<{ response: number }>
  exportLogs: () => Promise<unknown>
  relaunch: () => void
  quit: () => void
  onError: (error: unknown) => void
}

export function createRecoveryDialog(
  win: BrowserWindow,
  sampler: ReturnType<typeof createUnresponsiveSampler>,
  actions: RecoveryActions,
) {
  let prompt: { controller: AbortController; wait: boolean } | undefined
  const dismiss = () => {
    prompt?.controller.abort()
    prompt = undefined
  }

  const show = async (message: string, detail: string, wait: boolean) => {
    // A crash supersedes a hang. Ignore duplicate load errors and any late dialog response.
    if (win.isDestroyed() || (prompt && (!prompt.wait || wait))) return
    dismiss()
    const controller = new AbortController()
    prompt = { controller, wait }
    const { signal } = controller
    const active = () => !signal.aborted && !win.isDestroyed() && !win.webContents.isDestroyed()
    const buttons = ["仅重新加载此窗口", "导出日志", wait ? "继续等待" : "稍后处理", "重启整个应用"]
    if (!wait) buttons.push("退出应用")
    try {
      while (active()) {
        const result = await actions.ask({
          type: "warning",
          buttons,
          defaultId: wait ? 2 : 0,
          cancelId: 2,
          message,
          detail: [detail, "重新加载仅影响此窗口，未保存的草稿可能丢失。"].join("\n\n"),
          signal,
        })
        if (!active()) return
        const action = buttons[result.response]
        if (action === "导出日志") {
          const sampling = sampler.stopAndFlush()
          await actions.exportLogs().catch(actions.onError)
          if (active() && wait && sampling) sampler.start()
          continue
        }
        if (action === "仅重新加载此窗口") {
          sampler.stopAndFlush()
          dismiss()
          // Reload the trusted route, or the known entry if navigation never committed.
          // A forced renderer crash could also kill other windows sharing that process.
          if (isTrustedRendererUrl(win.webContents.getURL(), true)) win.reload()
          else await win.loadURL(rendererPage(rendererEntry()))
          return
        }
        if (action !== "重启整个应用" && action !== "退出应用") return
        const confirmed = await actions.ask({
          type: "warning",
          buttons: [action, "取消"],
          defaultId: 1,
          cancelId: 1,
          message: `确定${action}？`,
          detail: "所有窗口都将关闭，本地服务及其后台任务会停止。请先保存其他窗口中的工作。",
          signal,
        })
        if (!active()) return
        if (confirmed.response !== 0) continue
        sampler.stopAndFlush()
        if (action === "重启整个应用") actions.relaunch()
        else actions.quit()
        return
      }
    } catch (error) {
      actions.onError(error)
    } finally {
      if (prompt?.controller === controller) prompt = undefined
    }
  }

  win.on("responsive", () => {
    if (prompt?.wait) dismiss()
  })
  win.on("closed", dismiss)
  win.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) dismiss()
  })

  return show
}
