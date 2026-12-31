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
    if (req.url === "/login") return res.end(`
      <form action="/reports" onsubmit="return account.value==='fixture' && pass.value==='test-only'">
        <label for="account">账号</label><input id="account" autocomplete="username" required>
        <input id="pass" placeholder="密码" type="password" autocomplete="current-password" required>
        <button><span>登录</span></button>
      </form>`)
    if (req.url?.startsWith("/reports")) return res.end(`
      <style>#items {max-height:0;overflow:hidden} .open #items {max-height:100px}</style>
      <div id="group"><div onclick="group.classList.toggle('open')"><span>报表分析</span></div>
        <div id="items"><div onclick="result.textContent='已打开'"><span>年度对比</span></div></div>
      </div><output id="result"></output>
      <div style="height:0;overflow:hidden"><button style="position:fixed;bottom:0" id="help">帮助</button></div>`)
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
        const first = menu.items[0]
        assert(first)
        select = () => items[0]?.click?.(first, win, {} as Electron.KeyboardEvent)
      }
      return menu
    }
    await perform([{ action: "clickAt", button: "right", ...point }])
    await sleep(80)
    assert(select)
    select()
    await sleep(80)
    assert(updates.some((update) => update.note?.includes("#add")))
    assert(tab.state.shared)
  } finally {
    Menu.buildFromTemplate = build
  }
  assert((await command({ action: "capture" }))?.jpeg)
  await command({ action: "viewport" })
  assert(tab.state.shared)
  await perform([{ action: "goto", url: "https://example.invalid/" }, click], true)
  const cancel = new AbortController()
  const aborted = perform([{ action: "wait", ms: 250 }, click], true, cancel.signal)
  await sleep(40)
  cancel.abort()
  await aborted
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  await sleep(280)
  assert.equal(await js("n"), 2)
  const release = reserveServerPort(address.port)
  assert.equal(projectAddress(url), false)
  release()
  // A dialog, a collapsed preview and another conversation only affect presentation.
  const snapshot = await perform([{ action: "observe" }])
  const ref = snapshot.list[0].snapshot.match(/button.*?\[ref=(e\d+)\]/)[1]
  const background = perform([{ action: "wait", ms: 150 }, { action: "click", selector: "aria-ref=" + ref }])
  assert(tab.state.busy)
  await command({ action: "bounds" })
  assert(!tab.visible)
  await background
  await mount()
  await command({ action: "hide" })
  await perform([click])
  await command({ action: "unbind" })
  await command({ action: "bind", scope })
  assert(!updates.at(-1)?.reveal)
  await mount()
  const otherScope = { ...scope, sessionID: "ses_other" }
  await command({ action: "bind", scope: otherScope })
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])
  const before = updates.length
  const hidden = await perform([
    { action: "fill", selector: "#second", value: "后台" },
    click,
    { action: "screenshot", selector: "#add", ms: 3000 },
  ])
  assert.equal(hidden.images, 1)
  await unlink(hidden.list[2].path)
  assert.equal(updates.length, before)
  assert(!tab.visible)
  await command({ action: "bind", scope })
  assert(updates.at(-1)?.reveal)
  await mount()
  assert.deepEqual(await js("[mark,amount.value,second.value,n]"), [mark, "1107", "后台", 5])
  assert.equal(visits, 1)

  await command({ action: "hide" })
  const reloaded = once(tab.page, "did-finish-load", { signal: AbortSignal.timeout(3000) })
  tab.page.reload()
  await reloaded
  await perform([{ action: "observe" }])
  await mount()
  assert.deepEqual(latest(), [[pageKey(scope), "shared"]])

  // An unsolicited cross-origin navigation must not inherit access from the previous service.
  const second = createServer()
  await new Promise<void>((done) => second.listen(0, "127.0.0.1", done))
  const target = second.address()
  assert(target && typeof target === "object")
  const requested = once(second, "request", { signal: AbortSignal.timeout(3000) })
  const loading = tab.page.loadURL(`http://127.0.0.1:${target.port}/#route`)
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
  second.closeAllConnections()
  const read = async (maxChars: number) => (await perform([{ action: "observe", diagnostics: true, maxChars }])).list[0]
  const stale = await read(3400)
  assert.equal(stale.service, "refused")
  const repeated = await read(3700)
  assert(repeated.unchanged && repeated.snapshot === stale.snapshot)
  assert.equal((await read(4500)).snapshot, undefined)
  await assert.rejects(read(3000), /no progress/)
  assert(tab.shared)
  const restored = createServer((_req, res) => res.end("<h1>Restarted on same port</h1>"))
  await new Promise<void>((done) => restored.listen(target.port, "127.0.0.1", done))
  const current = await perform([{ action: "reload" }, { action: "observe", diagnostics: true }])
  assert.equal(current.list[1].service, "listening")
  assert.match(current.list[1].snapshot, /Restarted on same port/)
  restored.close()
  await command({ action: "bounds" })
  const next = await perform([{ action: "newpage" }, { action: "goto", url }, { action: "observe" }])
  assert.match(next.list[2].snapshot, /Add/)
  assert.equal(updates.at(-1)?.state?.url, url.split("?")[0])
  await mount()
  await command({ action: "destroy" })
  assert.deepEqual(latest(), [])
  await sleep(80)
  assert(tab.page.isDestroyed())
  await assert.rejects(perform([{ action: "goto", url }]), /was closed/)
  await assert.rejects(perform([{ action: "newpage" }]), /was closed/)
  assert.equal(await driveProject({ ...request, run: "next", steps: [{ action: "newpage" }] }), undefined)
  await command({ action: "navigate", url: new URL("/redirect", url).href }).catch(() => {})
  assert.deepEqual(latest(), [[pageKey(scope), "manual"]])
  await mount()
  assert(!host.target(request)!.page.getURL().includes("example.invalid"))

  // First goto after switching away uses its own viewport and never steals the active pane.
  const late = { ...request, ...otherScope, steps: [{ action: "goto", url }, click] }
  const opened = await driveProject(late)
  assert(opened && !opened.isError, JSON.stringify(opened?.content[0]))
  const guest = host.target(late)!
  assert(!guest.visible && host.target(request)!.visible)
  for (let i = 0; i < 4; i++) {
    await command({ action: "bind", scope: { ...scope, sessionID: "ses_warm_" + i } })
    await command({ action: "navigate", url: new URL("/other", url).href })
  }
  assert.equal(latest()?.length, 4)
  assert.equal(await guest.page.executeJavaScript("n"), 1)
  await command({ action: "bind", scope: otherScope })
  assert(updates.at(-1)?.reveal)
  await mount()
  assert.equal(host.target(late), guest)
  await share(false)
  await command({ action: "unbind" })
  await assert.rejects(driveProject(late), /manual control/)

  await command({ action: "bind", scope })
  await command({ action: "navigate", url: new URL("/login", url).href })
  await mount()
  await share()
  const loginPage = host.target(request)!.page
  const observe = { action: "observe" }
  const login = (await perform([observe])).list[0]
  const locator = (snapshot: string, label: string) => {
    const match = snapshot.split("\n").find((line) => line.includes(label))?.match(/\[ref=(e\d+)\]/)
    assert(match, `No actionable ${label} in ${snapshot}`)
    return "aria-ref=" + match[1]
  }
  assert.match(login.snapshot, /textbox "账号"/)
  assert.match(login.snapshot, /textbox "密码".*type=password/)
  assert.match(login.snapshot, /button "登录"/)
  assert.match(login.hint, /sign.in/i)
  const username = locator(login.snapshot, 'textbox "账号"')
  const password = locator(login.snapshot, 'textbox "密码"')
  const submit = locator(login.snapshot, 'button "登录"')
  const probe = (key: string) => ({ action: "eval", expr: `({${key}:!!document.querySelector('#pass')?.value})` })
  await perform([probe("filled")])
  const again = await perform([{ action: "tab", tabMode: "list" }, probe("editing")])
  assert.match(again.list[1].hint, /sign.in/i)
  await perform([observe])
  await perform([{ action: "eval", expr: "['account','pass'].some(k=>!!document.getElementById(k)?.value)" }])
  await assert.rejects(perform([
    { action: "wait", ms: 1 },
    { action: "eval", expr: "JSON.stringify({typing:!!document.querySelector('#pass').value})" },
  ]), /no progress/)
  await assert.rejects(perform([probe("typing")]), /no progress/)
  // A site may autofill without firing any input event.
  await loginPage.executeJavaScript("pass.value='autofill'")
  assert.equal((await perform([probe("ready")])).list[0].value.ready, true)
  const status = {
    action: "eval",
    expr: "({ready:!!document.querySelector('#pass').value,empty:!document.querySelector('#pass').value})",
  }
  for (let i = 0; i < 3; i++) await perform([status])
  await loginPage.executeJavaScript("pass.value=''")
  assert.deepEqual((await perform([status])).list[0].value, { ready: false, empty: true })
  // A user edit or a new turn breaks the loop. Neither consumes the original refs.
  await loginPage.executeJavaScript("account.focus()")
  await loginPage.insertText("edit")
  assert.equal((await perform([probe("afterEdit")])).list[0].hint, undefined)
  for (const key of ["first", "second"]) await perform([probe(key)])
  const reset = await driveProject({ ...request, run: "next", steps: [probe("state")] })
  assert(reset && !reset.isError)
  for (const key of ["one", "two", "three"]) await perform([probe(key)])
  await perform([{ action: "eval", expr: "document.querySelector('#account').value = ''" }])
  await perform([
    { action: "fill", selector: username, value: "fixture" },
    { action: "fill", selector: password, value: "test-only" },
  ])
  const filled = (await perform([observe])).list[0]
  assert.doesNotMatch(JSON.stringify(filled), /fixture|test-only/)
  await command({ action: "hide" })
  await perform([{ action: "click", selector: submit }, { action: "waitFor", selector: "#group" }])
  await mount()
  for (const key of ["one", "two", "three", "four"]) await perform([probe(key)])
  const menu = (await perform([observe])).list[0].snapshot
  assert.doesNotMatch(menu, /年度对比/)
  await perform([{ action: "click", selector: locator(menu, "帮助") }])
  const item = "#items > div"
  const hiddenClick = await perform([{ action: "click", selector: item }], true)
  assert.match(hiddenClick.list[0].error, /hidden/i)
  const wait = await perform([{ action: "waitFor", selector: item, ms: 100 }], true)
  assert.match(wait.list[0].error, /hidden/i)
  const expanded = await perform([
    { action: "click", selector: locator(menu, "报表分析") },
    { action: "waitFor", selector: item },
    observe,
  ])
  await perform([{ action: "click", selector: locator(expanded.list[2].snapshot, "年度对比") }])
  assert.match((await perform([observe])).list[0].snapshot, /已打开/)
  assert.match((await perform([byRef], true)).list[0].error, /expired/i)
  assert.match((await perform([{ action: "click", selector: "[" }], true)).list[0].error, /CSS selector/)
  host.dispose()
  assert.deepEqual(latest(), [])
  lifetime.abort()
  win.destroy()
  server.close()
  console.log(
    "PASS background and first goto, handover, cancellation, scaled input, isolation, retention, disposal",
  )
}
main().then(
  () => app.exit(0),
  (error) => {
    console.error(error)
    app.exit(1)
  },
)
