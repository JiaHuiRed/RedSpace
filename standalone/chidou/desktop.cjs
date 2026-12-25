const { app, BrowserWindow, screen, ipcMain } = require("electron")
const { join } = require("node:path")
const { mkdirSync } = require("node:fs")
const { createReader } = require("./profile.cjs")

const data = join(app.getPath("appData"), "ChidouDesktop")
mkdirSync(data, { recursive: true })
app.setPath("userData", data)
app.setPath("sessionData", data)
if (process.platform === "win32") app.setAppUserModelId("redspace.chidou.desktop")
const read = createReader()
let win
let fullBounds
let floating = false

function fit(rect, area) {
  const width = Math.min(area.width, rect.width)
  const height = Math.min(area.height, rect.height)
  return {
    width, height,
    x: Math.max(area.x, Math.min(rect.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(rect.y, area.y + area.height - height)),
  }
}

function setFloat(on) {
  if (floating === on) return on
  const here = win.getBounds()
  const area = screen.getDisplayMatching(here).workArea
  if (on) fullBounds = here
  win.setIgnoreMouseEvents(false)
  win.setAlwaysOnTop(on, "floating")
  win.setBounds(fit(on ? {
    width: 528, height: 266,
    x: area.x + area.width - 548, y: area.y + area.height - 286,
  } : fullBounds, on ? area : screen.getDisplayMatching(fullBounds).workArea))
  floating = on
  return on
}

function main() {
  const area = screen.getPrimaryDisplay().workArea
  win = new BrowserWindow({
    title: "赤豆 · 小狗旅行记",
    width: Math.min(area.width, 960), height: Math.min(area.height, 640),
    frame: false, transparent: true, resizable: false, maximizable: false,
    show: false, backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      nodeIntegration: false, sandbox: true, contextIsolation: true,
      webviewTag: false,
    },
  })
  win.setMenu(null)
  const web = win.webContents
  const own = e => e.sender === web && e.senderFrame === web.mainFrame
  web.setWindowOpenHandler(() => ({ action: "deny" }))
  web.on("will-navigate", e => e.preventDefault())
  web.session.setPermissionRequestHandler((_wc, _type, decide) => decide(false))
  web.session.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: !url.startsWith("file:") && !url.startsWith("data:") })
  })
  ipcMain.handle("bean:read", (e, source, force) => {
    if (!own(e) || typeof source !== "string") throw Error("Unknown source")
    return read(source, force === true)
  })
  ipcMain.handle("bean:float", (e, on) => own(e) && setFloat(on === true))
  ipcMain.on("bean:pass", (e, ignore) => {
    if (!own(e) || !floating) return
    if (ignore === true && ["win32", "darwin"].includes(process.platform))
      win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  })
  ipcMain.on("bean:minimize", e => { if (own(e)) win.minimize() })
  ipcMain.on("bean:close", e => { if (own(e)) win.close() })
  win.on("show", () => win.setIgnoreMouseEvents(false))
  win.on("restore", () => win.setIgnoreMouseEvents(false))
  win.on("closed", () => { win = undefined })
  screen.on("display-removed", () => {
    if (win) win.setBounds(fit(win.getBounds(), screen.getPrimaryDisplay().workArea))
  })
  win.once("ready-to-show", () => win.show())
  win.loadFile(join(__dirname, "index.html"))
}

if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.setIgnoreMouseEvents(false)
    win.show()
  })
  app.on("window-all-closed", () => app.quit())
  app.whenReady().then(main)
} else app.quit()
