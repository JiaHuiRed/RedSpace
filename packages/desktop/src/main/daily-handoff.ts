import { app, dialog, globalShortcut, shell, type BrowserWindow, type MenuItemConstructorOptions } from "electron"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"

const flag = "--redspace-daily-files"
const key = "Control+Alt+Q"
let registered = false

// Internal delivery through the existing ready/queue handshake, never an open-project URI.
function links(files: string[]) {
  return files.filter((file) => /^[a-z]:[\\/]/i.test(file) && !/[\r\n]/.test(file)).map((file) => "daily-file:" + file)
}

export function dailyFileArgs(argv: string[]) {
  const index = argv.indexOf(flag)
  return process.platform === "win32" && index >= 0 ? links(argv.slice(index + 1)) : []
}

function sendTo(): MenuItemConstructorOptions {
  const link = join(app.getPath("appData"), "Microsoft", "Windows", "SendTo", "RedSpace - 日常草稿.lnk")
  const owned = () => {
    try {
      const info = shell.readShortcutLink(link)
      return info.target.toLowerCase() === process.execPath.toLowerCase() && info.args === flag
    } catch {
      return false
    }
  }
  return {
    label: "在资源管理器的“发送到”中显示",
    type: "checkbox",
    checked: owned(),
    enabled: app.isPackaged && (!existsSync(link) || owned()),
    click(item) {
      try {
        if (item.checked) {
          if (existsSync(link) || !shell.writeShortcutLink(link, "create", { target: process.execPath, args: flag }))
            throw new Error("无法创建快捷方式")
        } else if (owned()) unlinkSync(link)
      } catch {
        dialog.showErrorBox("RedSpace", "未能更改“发送到”菜单，请检查快捷方式或目录权限。")
      }
      item.checked = owned()
    },
  }
}

export function releaseDailyKey() {
  if (registered) globalShortcut.unregister(key)
  registered = false
}

export function dailyMenu(
  focus: () => BrowserWindow | undefined,
  clipboard: (win: BrowserWindow) => void,
  deliver: (files: string[]) => void,
): MenuItemConstructorOptions {
  const paste = () => {
    const win = focus()
    if (win) clipboard(win)
  }
  return {
    label: "交给日常伙伴",
    submenu: [
      { label: "把剪贴板文字或截图放入草稿", click: paste },
      {
        label: "选择文件放入草稿…",
        async click() {
          const win = focus()
          if (!win) return
          const picked = await dialog.showOpenDialog(win, { title: "引用到日常草稿", properties: ["openFile", "multiSelections"] })
          if (!picked.canceled) deliver(links(picked.filePaths))
        },
      },
      { type: "separator" },
      {
        label: "本次运行启用 Ctrl+Alt+Q 投递剪贴板",
        type: "checkbox",
        click(item) {
          if (!item.checked) return releaseDailyKey()
          registered = globalShortcut.register(key, paste)
          item.checked = registered
          if (!registered) dialog.showErrorBox("RedSpace", "无法注册 Ctrl+Alt+Q，可从托盘投递。")
        },
      },
      sendTo(),
    ],
  }
}
