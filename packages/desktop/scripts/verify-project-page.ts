// Bundle and run in Electron. See docs/notes/implemented/architecture/2026-12-30-shared-browser.md.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { unlink } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { app, BrowserWindow, Menu } from "electron"
import { pageKey, type BrowserCommand, type BrowserUpdate, type PageAccessUpdate, type PageRequest } from "@redcode-ai/core/project-browser"
import { projectHost, projectAddress, reserveServerPort, watchProjectAccess } from "../src/main/project-browser"
import { driveProject } from "../src/main/project-driver"
import { describeElement } from "../src/main/project-inspect"

async function main() {
  await app.whenReady()
  let visits = 0
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/form")) visits++
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "https://example.invalid/" })
      return res.end()
    }
    res.setHeader("Content-Type", "text/html;charset=utf-8")
    res.end(
      `<title>Form</title><style>input{width:160px}body{height:2000px}</style><input id="amount"><button id="add" onclick="window.n++;document.querySelector('output').innerText=n">Add</button><output>0</output><dialog open>Edit</dialog><script>window.n=0;window.mark=Math.random()</script>`,
    )
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  assert(address && typeof address === "object")
  const url = "http://127.0.0.1:" + address.port + "/form?token=hidden#private"
  const scope = { directory: "D:/Demo", sessionID: "ses_form" }
  const request: PageRequest = { ...scope, run: "turn", vision: true, steps: [] }
  const win = new BrowserWindow({ width: 1200, height: 900, frame: false })
  await win.loadURL("data:text/html,<title>Workbench fixture</title>")
  const host = projectHost(win)
  const lifetime = new AbortController()
  const access: PageAccessUpdate[] = []
  const latest = () => access.at(-1)?.pages
  watchProjectAccess(lifetime.signal, (event) => access.push(event))
  const command = (action: BrowserCommand) => host.command("test", action)
  const mount = () => command({ action: "bounds", bounds: { x: 18, y: 44, width: 901, height: 620 } })
  const share = (enabled = true) => command({ action: "share", enabled })
  async function perform(steps: unknown[], failure = false, signal?: AbortSignal) {
    const result = await driveProject({ ...request, steps }, signal)
    const text = result?.content[0]
    assert(text?.type === "text")
    assert.equal(!!result?.isError, failure, text.text.slice(0, 280))
    return { list: JSON.parse(text.text), images: result!.content.length - 1 }
  }
  await command({ action: "bind", scope })
  const updates: BrowserUpdate[] = []
  const send = win.webContents.send.bind(win.webContents)
  win.webContents.send = (name, ...args) => {
    if (name === "project-browser:state") updates.push(args[0])
    return send(name, ...args)
  }
  const auto = perform([
    { action: "goto", url },
    { action: "waitFor", selector: "#amount" },
  ])
  assert(updates.some((update) => update.reveal))
  await mount()
  await auto
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  const sent = access.length
  await mount()
  await share()
  assert.equal(access.length, sent)
  const other = new BrowserWindow({ show: false })
  await projectHost(other).command("other", { action: "bind", scope })
  assert.deepEqual(latest(), [[pageKey(scope), "multiple"]])
  other.destroy()
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  const tab = host.target(request)!
  const js = (code: string) => tab.page.executeJavaScript(code)
  assert.deepEqual(await js("[typeof window.api,typeof require,window.open('/new')===null]"), [
    "undefined",
    "undefined",
    true,
  ])
  assert.equal(tab.state.url, url.split("?")[0])
  await share(false)
  await command({ action: "bounds" })
  await mount()
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  const mark = await js("amount.value='1107';mark")
  // Exercise a user-initiated route. Chromium can skip history entries created without activation.
  await tab.page.executeJavaScript("history.pushState(null,'','#cost')", true)
  for (const action of ["back", "forward"] as const) {
    const moved = once(tab.page, "did-navigate-in-page", { signal: AbortSignal.timeout(3000) })
    await command({ action })
    await moved
    assert.equal(await js("location.hash"), action === "back" ? "#private" : "#cost")
    assert.equal(await js("mark"), mark)
  }
  const note = await describeElement(tab.page, 20, 18, [])
  assert(note?.includes("#amount") && !/1107|hidden|private/.test(note))
  await command({ action: "popout" })
  await sleep(120)
  assert.equal(await js("mark"), mark)
  await command({ action: "popout" })
  await sleep(120)
  assert.equal(await js("amount.value"), "1107")
  const click = { action: "click", selector: "#add" }
  await assert.rejects(perform([click]), /manual control/)
  await share()
  const observed = await perform([{ action: "goto", url: tab.state.url }, { action: "observe" }])
  assert(!/1107|hidden|private/.test(JSON.stringify(observed)))
  const id = observed.list[1].snapshot.match(/button.*?\[ref=(e\d+)\]/)[1]
  const byRef = { action: "click", selector: "aria-ref=" + id }
  await perform([byRef])
  assert.deepEqual(await js("[n,amount.value,mark,document.querySelector('dialog').open]"), [1, "1107", mark, true])
  const shot = await perform([{ action: "screenshot", selector: "#add" }])
  assert.equal(shot.images, 1)
  await unlink(shot.list[0].path)
  await js("document.body.insertAdjacentHTML('beforeend','<input id=second>')")
  await perform([
    { action: "fill", selector: "#second", value: "一" },
    { action: "type", selector: "#second", value: "二" },
    { action: "press", value: "Backspace" },
  ])
  assert.equal(await js("second.value"), "一")
  const running = perform([{ action: "wait", ms: 320 }, byRef], true)
  await sleep(45)
  assert(tab.state.busy)
  await assert.rejects(perform([click]), /already operating/)
  await share(false)
  await running
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  await share()
  await perform([byRef], true)
  await sleep(330)
  assert.equal(await js("n"), 1)
  await perform([{ action: "resize", width: 390, height: 844 }, click])
  assert.deepEqual(await js("[innerWidth,innerHeight,n]"), [390, 844, 2])
  const point = await js(
    "(()=>{const b=document.querySelector('button').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()",
  )
  // Use the real scaled guest event. Only the OS menu choice is simulated.
  const build = Menu.buildFromTemplate
  let select: (() => void) | undefined
  try {
    Menu.buildFromTemplate = (items) => {
      const menu = build(items)
      menu.popup = () => {
        select = () => items[0].click?.(menu.items[0], win, {} as Electron.KeyboardEvent)
      }
      return menu
    }
    await perform([{ action: "clickAt", button: "right", ...point }])
    await sleep(80)
    assert(select)
    select()
    await sleep(80)
    assert(updates.some((update) => update.note?.includes("#add")))
    assert(!tab.state.shared)
  } finally {
    Menu.buildFromTemplate = build
  }
  assert((await command({ action: "capture" }))?.jpeg)
  await command({ action: "viewport" })
  await share()
  await perform([{ action: "goto", url: "https://example.invalid/" }, click], true)
  const cancel = new AbortController()
  const aborted = perform([{ action: "wait", ms: 250 }, click], true, cancel.signal)
  await sleep(40)
  cancel.abort()
  await aborted
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  await sleep(280)
  assert.equal(await js("n"), 2)
  const release = reserveServerPort(address.port)
  assert.equal(projectAddress(url), false)
  release()
  await share()
  // The compaction dialog temporarily covers the native page. Never queue a click behind it.
  const interrupted = perform([{ action: "wait", ms: 500 }, click], true)
  await sleep(0)
  assert(tab.state.busy)
  await command({ action: "bounds" })
  assert.deepEqual(latest(), [[pageKey(scope), "hidden"]])
  await interrupted
  const blocked = assert.rejects(perform([click]), /hidden/)
  await mount()
  await blocked
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  await command({ action: "hide" })
  assert.deepEqual(latest(), [[pageKey(scope), "hidden"]])
  await js("history.replaceState(null, '', '#summary')")
  await command({ action: "unbind" })
  await command({ action: "bind", scope: { ...scope, sessionID: "ses_other" } })
  assert.deepEqual(latest(), [])
  await assert.rejects(perform([click]), /hidden or closed/)
  await command({ action: "bind", scope })
  await mount()
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  assert.deepEqual(await js("[mark,amount.value,n]"), [mark, "1107", 2])
  await perform([click])
  assert.equal(await js("n"), 3)
  assert.equal(visits, 1)

  // Reloading even the same URL replaces the document, unlike the hash change above.
  await command({ action: "hide" })
  const reloaded = once(tab.page, "did-finish-load", { signal: AbortSignal.timeout(3000) })
  tab.page.reload()
  await reloaded
  await mount()
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  await assert.rejects(perform([{ action: "observe" }]), /manual control/)

  // Hold the next project's response until the preview has been covered and restored.
  await share()
  const second = createServer()
  await new Promise<void>((done) => second.listen(0, "127.0.0.1", done))
  const target = second.address()
  assert(target && typeof target === "object")
  const requested = once(second, "request", { signal: AbortSignal.timeout(3000) })
  const loading = tab.page.loadURL(`http://127.0.0.1:${target.port}/`)
  const [, response] = await requested
  await command({ action: "bounds" })
  await mount()
  const ready = once(tab.page, "dom-ready", { signal: AbortSignal.timeout(3000) })
  const resource = once(second, "request", { signal: AbortSignal.timeout(3000) })
  response.setHeader("Content-Type", "text/html")
  response.end('<title>Second project</title><img src="/slow">')
  const [image, data] = await resource
  assert.equal(image.url, "/slow")
  await ready
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  await assert.rejects(perform([{ action: "observe" }]), /manual control/)

  // This document is already committed. A pending image is not a pending navigation.
  await share()
  await command({ action: "hide" })
  await mount()
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  data.end()
  await loading
  second.close()
  await command({ action: "destroy" })
  assert.deepEqual(latest(), [])
  lifetime.abort()
  await sleep(80)
  assert(tab.page.isDestroyed())
  await assert.rejects(perform([{ action: "goto", url }]), /hidden or closed/)
  assert.equal(await driveProject({ ...request, steps: [{ action: "newpage" }] }), undefined)
  await command({ action: "navigate", url: new URL("/redirect", url).href }).catch(() => {})
  assert.deepEqual(latest(), [])
  await mount()
  assert(!host.target(request)!.page.getURL().includes("example.invalid"))
  host.dispose()
  win.destroy()
  server.close()
  console.log(
    "PASS one document, handover, manual stop, cancellation, scaled input and inspection, isolation, disposal",
  )
}
main().then(
  () => app.exit(0),
  (error) => {
    console.error(error)
    app.exit(1)
  },
)
