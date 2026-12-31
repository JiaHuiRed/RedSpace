// 260819 Karina: webqa MCP server — Playwright screenshot + interaction for visual verification.
// Tools:
//   webqa_screenshot(url, {width,height,fullPage,waitUntil,waitMs}) -> {path,width,height}
//   webqa_interact(steps) -> per-step results (goto/reload/click/clickAt/hover/scroll/fill/type/press/
//                            screenshot/resize/wait/observe/waitFor/eval/tab/newpage/close)
// Screenshots land in os.tmpdir()/webqa so any agent can read them back.
// 260824 优化（借鉴 ego-lite 的 snapshotText 设计）：
//   - 新增 observe action：page.locator("body").ariaSnapshot({ mode: "ai" }) 输出带
//     [ref=eN] 注解的 aria 语义树；后续 click/fill/type 直接传 "aria-ref=eN"
//     作为 selector（Playwright 原生选择器引擎解析，无需自建 refMap）。
//     ref 只在页面结构稳定期间可靠，大幅 DOM 变化后请重新 observe；
//   - 新增 waitFor action：mode=selector/loadState/url，替代死等 wait(ms)；
//   - 截图文件名加 pid+序号，避免同毫秒覆盖。
//
// 260819 优化（跨调用保留页面状态）：
//   - browser/page 提升为进程级单例（按 Instance 隔离），interact 调用之间页面、DOM、localStorage 不再重置；
//   - 新增 press action（page.keyboard.press，支持 "Enter"/"Tab"/"Escape" 等键名），
//     补上 type 无法可靠模拟的特殊键；
//   - 新增 newpage（重置到空白页）/ close（关闭页面与浏览器）管理生命周期；
//   - 除 eval 外所有步骤结果附带当前 page.url()，便于跨调用定位页面。
//
// 260908 Red v1.2.0（对照 ZCode browser-use 实战缺口补齐）：
//   - clickAt：坐标点击（CSS 像素，视口左上为原点）。canvas / 自绘控件在 aria 快照里
//     不可见（实测 xterm.js 终端整页都是画出来的），observe 找不到目标时这是唯一兜底；
//   - scroll：滚轮，可先 move 到指定点再滚（hover 触发的懒加载/工具提示也能吃到）；
//   - hover：悬停（导航菜单、工具提示）；
//   - tab：多标签 list/new/switch/close，弹窗/新标签流不再挤死在单页里；
//   - screenshot 支持 selector 元素级特写，结果附带视口尺寸供坐标换算；
//   - observe 支持 selector 限定子树（弹窗/抽屉不必全页快照），结果带 title；
//   - 单步容错：一步失败返回已执行结果 + 该步 error 并中止，不再整批蒸发；
//   - describe 全面改写为「观察优先」纪律：observe（纯文本，便宜）→ aria-ref 定位 →
//     waitFor / 再 observe 验证效果 → 只有需要视觉判断时才 screenshot。
//
// 261024 Red v1.4.0：新增 drag（move→down→move(steps)→up 真实鼠标拖拽）。合成
//   PointerEvent 不建立活动指针，setPointerCapture 组件（如 ResizeHandle）会抛
//   NotFoundError 且测不出真实拖拽；drag 走 CDP 真输入管道，指针捕获语义全真。
//   起终点坐标同 clickAt 口径：视口内 CSS 像素，从截图上量。
//
// 261019 Red v1.3.0（公司日常高频使用下的内存/提效优化，工具名与参数保持兼容）：
//   - playwright 延迟加载：顶层 import 实测 50→113MiB RSS（+63MiB），没在用浏览器的
//     会话不该付这份常驻；首次调用再解析，模块缺失仍会在调用点报原错误；
//   - screenshot 复用已有浏览器（独立 context 隔离，不污染交互页面）；浏览器原本没开时
//     用完立即回收，保持"只截图不常驻"的旧行为；
//   - 交互调用串行化：MCP 客户端并发投递时共享 page 的 goto/click 不再交错；
//   - tab new 上限 10 个，超出关闭最旧的非当前页，避免长时间会话页面堆积；
//   - observe 默认 120000 字符上限（maxChars 可调），防整页快照失控；
//   - 启动时清理 7 天前的截图与 Playwright 残留 profile（实测 386 张 / 36MiB、93 个目录）；
//   - 可选 WEBQA_IDLE_CLOSE_MS：空闲自动关浏览器。默认关——Playwright 用临时 profile，
//     关掉会丢登录态；内网系统重新登录成本高，所以保持常驻是默认行为。
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import os from "node:os"
import path from "node:path"
import { failure, invalidate, observe, resetObservation, safeUrl, trackPage } from "./observation.js"
import { livePreview } from "./live-preview.js"

// 261019 Red 延迟加载：模块解析放在首次真实调用，省掉未使用时的 63MiB 常驻。
let chromiumPromise = null
const getChromium = () => {
  chromiumPromise ??= import("playwright").then((m) => m.chromium)
  return chromiumPromise
}

const OUT_DIR = path.join(os.tmpdir(), "webqa")
mkdirSync(OUT_DIR, { recursive: true })

// 261019 Red 清理历史残留：异常退出会留下截图与 Playwright 临时 profile。
// 只清 7 天前的，避免碰到另一个实例正在使用的 profile。
const STALE_MS = 7 * 24 * 60 * 60 * 1000
function cleanupStale() {
  const now = Date.now()
  const stale = (p) => {
    try {
      return now - statSync(p).mtimeMs > STALE_MS
    } catch {
      // 文件同时在别处被删/占用：跳过这一条即可，清理不是启动的前置条件
      return false
    }
  }
  try {
    for (const name of readdirSync(OUT_DIR)) {
      if (!/^shot-.*\.png$/.test(name)) continue
      const p = path.join(OUT_DIR, name)
      if (stale(p)) unlinkSync(p)
    }
  } catch {}
  try {
    for (const name of readdirSync(os.tmpdir())) {
      if (!name.startsWith("playwright_chromiumdev_profile-")) continue
      const p = path.join(os.tmpdir(), name)
      if (stale(p)) rmSync(p, { recursive: true, force: true })
    }
  } catch {} // temp 目录不可读时跳过清理；启动不因清扫失败而失败
}
cleanupStale()

// 截图序号：与 pid 组合保证并发/同毫秒不撞名（借鉴 ego-browser screenshot 命名）
let shotSeq = 0
const nextShotPath = () => path.join(OUT_DIR, `shot-${process.pid}-${++shotSeq}.png`)

const server = new McpServer({ name: "webqa", version: "1.4.0" })

// ---- 单例浏览器/页面：跨 interact 调用保留状态，同一工作区的会话可能共用进程 ----
let browser = null
let context = null
let page = null
let observationScope

async function getBrowser() {
  if (browser?.isConnected()) return browser
  const chromium = await getChromium()
  const launched = await chromium.launch({
    headless: true,
    executablePath: process.env.WEBQA_CHROMIUM_EXECUTABLE || undefined,
  })
  browser = launched
  launched.once("disconnected", () => {
    if (browser !== launched) return
    clearIdle()
    page = context = browser = null
  })
  return browser
}

const formResponses = new WeakSet()

async function getPage() {
  if (!page) {
    const b = await getBrowser()
    // 260908 Red 必须显式 context：browser.newPage() 造的隐式 context 禁止再 newPage()，
    // tab new 会直接抛 "Please use browser.newContext()"。显式 context 还让多标签
    // 共享 cookie/localStorage，与真实浏览器语义一致。
    if (!context) {
      const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } })
      context = ctx
      ctx.on("page", (opened) => {
        trackPage(opened)
        opened.on("response", (response) => {
          const request = response.request()
          if (!request.isNavigationRequest() || response.frame() !== opened.mainFrame()) return
          if (request.method() === "GET") formResponses.delete(opened)
          else formResponses.add(opened)
        })
        opened.once("close", () => {
          if (page !== opened) return
          page = ctx.pages().at(-1) ?? null
          invalidate(page)
        })
      })
      ctx.once("close", () => {
        if (context === ctx) page = context = null
      })
    }
    page = context.pages()[0] ?? (await context.newPage())
  }
  return page
}

async function closePage() {
  clearIdle()
  try {
    if (page) await page.close()
  } catch {} // 关闭链 best-effort：前一步失败不能挡住后面的 browser 回收
  page = null
  try {
    if (context) await context.close()
  } catch {}
  context = null
  try {
    if (browser) await browser.close()
  } catch {}
  browser = null
}

// 261019 Red 空闲自动关闭（默认关）。Playwright 每次 launch 都用临时 profile，
// 关浏览器 = 丢登录态；内网系统重新登录成本高，所以默认常驻。
// 需要省内存时设 WEBQA_IDLE_CLOSE_MS（例如 900000 = 15 分钟）。
const IDLE_CLOSE_MS = Number(process.env.WEBQA_IDLE_CLOSE_MS ?? 0)
let idleTimer = null
function clearIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
}
function touchIdle() {
  if (!(IDLE_CLOSE_MS > 0) || !browser) return
  clearIdle()
  idleTimer = setTimeout(() => void serialize(closePage), IDLE_CLOSE_MS)
}

// 261019 Red 串行化：MCP 客户端可能并发投递工具调用，而 interact 共享单例 page，
// 交错执行会让 goto/click 落到彼此的页面。screenshot 共用同一 browser，一并排队。
let queue = Promise.resolve()
function serialize(fn, signal) {
  const run = queue.then(async () => {
    signal?.throwIfAborted()
    clearIdle()
    try {
      return await fn()
    } finally {
      touchIdle()
    }
  })
  queue = run.then(
    () => {},
    () => {},
  )
  return run
}

// Playwright Browser has no process() API. Release its handles on MCP EOF.
server.server.onclose = () => void serialize(closePage)
// StdioServerTransport listens to data/error, not the end of its input pipe.
process.stdin.once("end", () => void server.close())

// Only explicit screenshots go to a vision-capable client. Preview frames stay
// out of context. Always keep the original path, even for oversized images.
function screenshots(extra) {
  let remaining = 2 * 1024 * 1024
  const images = []
  return {
    add(bytes, result) {
      if (extra?._meta?.["redspace/webqaVision"] !== true) return result
      if (images.length >= 2 || bytes.length > remaining) return { ...result, inline: false }
      remaining -= bytes.length
      images.push({
        type: "image",
        mimeType: bytes[0] === 0xff ? "image/jpeg" : "image/png",
        data: bytes.toString("base64"),
      })
      return { ...result, imageIndex: images.length - 1 }
    },
    reply(result) {
      return { content: [{ type: "text", text: JSON.stringify(result) }, ...images] }
    },
  }
}

server.tool(
  "webqa_screenshot",
  "Capture a URL in a fresh browser context. For the current tab use webqa_interact with action screenshot.",
  {
    url: z.string().describe("page URL (http/https/file)"),
    width: z.number().int().positive().optional().describe("viewport width, default 1280"),
    height: z.number().int().positive().optional().describe("viewport height, default 800"),
    fullPage: z.boolean().optional().describe("capture full scrollable page"),
    waitUntil: z.enum(["load", "domcontentloaded", "networkidle", "commit"]).optional(),
    waitMs: z.number().int().positive().optional().describe("extra settle time after load"),
  },
  async ({ url, width, height, fullPage, waitUntil, waitMs }, extra) =>
    serialize(async () => {
      // 261019 Red 复用已有浏览器，用独立 context 隔离截图与交互页面；
      // 浏览器原本没开时用完立即回收，避免"只截一次图"把 Chromium 留成常驻。
      const reused = browser?.isConnected()
      const b = await getBrowser()
      let ctx
      const live = livePreview(extra, url)
      try {
        ctx = await b.newContext({ viewport: { width: width ?? 1280, height: height ?? 800 } })
        const p = await ctx.newPage()
        live?.show(p)
        await p.goto(url, { waitUntil: waitUntil ?? "networkidle", timeout: 30000 })
        if (waitMs) await p.waitForTimeout(waitMs)
        const out = nextShotPath()
        const bytes = await p.screenshot({ path: out, fullPage: fullPage ?? false })
        const shots = screenshots(extra)
        return shots.reply(shots.add(bytes, { path: out, width: width ?? 1280, height: height ?? 800 }))
      } finally {
        await live?.finish()
        await ctx?.close().catch(() => {})
        if (!reused && !page) await closePage()
      }
    }, extra.signal),
)

const stepSchema = z.object({
  action: z.enum([
    "goto",
    "reload",
    "click",
    "clickAt",
    "hover",
    "scroll",
    "fill",
    "type",
    "press",
    "drag",
    "screenshot",
    "resize",
    "wait",
    "observe",
    "waitFor",
    "eval",
    "tab",
    "newpage",
    "close",
  ]),
  url: z.string().optional(),
  selector: z.string().optional().describe("CSS 或最近 observe 的 aria-ref=eN，可限定观察或截图范围"),
  value: z.string().optional().describe("press 键名，type/fill 文本，loadState 状态名"),
  path: z.string().optional(),
  fullPage: z.boolean().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  x: z.number().optional().describe("clickAt/scroll/drag 用视口 CSS 像素 x,y，左上为原点"),
  y: z.number().optional(),
  x2: z.number().optional().describe("drag 终点 x2,y2"),
  y2: z.number().optional(),
  steps: z.number().int().positive().optional().describe("drag 插值步数，默认 12"),
  deltaX: z.number().optional().describe("scroll 正值向右"),
  deltaY: z.number().optional().describe("scroll 正值向下"),
  button: z.enum(["left", "right", "middle"]).optional().describe("clickAt 默认 left"),
  index: z.number().int().nonnegative().optional().describe("tab switch/close 用 list 返回的下标"),
  ms: z.number().int().positive().optional().describe("wait 时长或 waitFor/hover/eval 超时。eval 默认 30000，超时只停止等待"),
  maxChars: z.number().int().positive().optional().describe("observe 字符上限，默认 120000"),
  diagnostics: z.boolean().optional().describe("observe 附最近 12 条错误。桌面共享页另报当前端口状态 service，历史 HTTP 错误不代表已停服"),
  incremental: z.boolean().optional().describe("observe 同页同范围差异，+ 行可操作，空表示无变化，否则回全量"),
  expr: z.string().optional().describe("eval 的 JavaScript 表达式"),
  mode: z.enum(["selector", "loadState", "url"]).optional().describe("waitFor 分别传 selector、value 或 url（支持 glob）"),
  tabMode: z.enum(["list", "new", "switch", "close"]).optional(),
  waitUntil: z.enum(["load", "domcontentloaded", "networkidle", "commit"]).optional(),
})

// 261019 Red 标签上限：长时间会话里弹窗/新标签会累积，超过就关最旧的非当前页。
const MAX_TABS = 10

server.tool(
  "webqa_interact",
  "Control a browser across calls. Use existing selectors or refs. Observe when targets are unknown or stale. Use goto for an initial or different URL, reload after a server restart, newpage for a fresh context.",
  {
    steps: z.array(stepSchema).min(1).describe(
      "按序执行。用 CSS 或 aria-ref=eN 操作。等待变化用 waitFor。看布局或画布用 screenshot，自绘控件用视口截图坐标 clickAt。"
    ),
  },
  async ({ steps }, extra) => serialize(() => runSteps(steps, extra), extra.signal),
)

class EvalTimeout extends Error {}

// A page promise may need a click from the next call. Stop waiting without
// reloading the page, replaying the expression or deciding on the user's behalf.
async function evaluate(page, step, signal) {
  const done = new AbortController()
  const ms = step.ms ?? 30000
  const deadline = delay(ms, undefined, { signal: AbortSignal.any([signal, done.signal]) }).then(() => {
    throw new EvalTimeout(`eval timed out after ${ms}ms. The script may still be running or waiting for input. Use observe before continuing; do not repeat the action.`)
  })
  try {
    return await Promise.race([page.evaluate(step.expr), deadline])
  } finally {
    done.abort()
  }
}

async function runSteps(steps, extra) {
  const token = extra?._meta?.["redspace/webqaScope"]
  const scope = typeof token === "string" && token.length <= 64 ? token : undefined
  if (!scope || scope !== observationScope) {
    for (const tab of context?.pages() ?? []) resetObservation(tab)
  }
  observationScope = scope
  const results = []
  const shots = screenshots(extra)
  let live = livePreview(extra, steps[0]?.action === "goto" ? steps[0].url : page?.url())
  try {
    for (const s of steps) {
      extra.signal.throwIfAborted()
      let p = page
      try {
        if (s.action === "newpage" || s.action === "close") {
          await closePage()
          if (s.action === "newpage") await getPage()
          results.push({ action: s.action, ok: true, url: "about:blank" })
          continue
        }
        if (!page && s.action !== "goto") throw new Error("no page open — start with goto or newpage")
        p = await getPage()
        extra.signal.throwIfAborted()
        if (!live && s.action === "goto") live = livePreview(extra, s.url)
        live?.show(p)
        switch (s.action) {
          case "goto":
            await p.goto(s.url, { waitUntil: s.waitUntil ?? "networkidle", timeout: 30000 })
            results.push({ action: "goto", ok: true, url: safeUrl(p.url()) })
            break
          case "reload":
            if (formResponses.has(p)) throw new Error("Reload would resubmit a form. Check its result without resubmitting.")
            await p.reload({ waitUntil: s.waitUntil ?? "networkidle", timeout: 30000 })
            results.push({ action: "reload", ok: true, url: safeUrl(p.url()) })
            break
          case "click":
            await p.click(s.selector, { timeout: 10000 })
            results.push({ action: "click", ok: true, url: safeUrl(p.url()) })
            break
          case "clickAt":
            // 260908 Red aria 快照看不见自绘控件（canvas/终端/图表），坐标是唯一落点
            await p.mouse.click(s.x, s.y, { button: s.button ?? "left" })
            results.push({ action: "clickAt", x: s.x, y: s.y, ok: true, url: safeUrl(p.url()) })
            break
          case "hover":
            await p.hover(s.selector, { timeout: s.ms ?? 10000 })
            results.push({ action: "hover", ok: true, url: safeUrl(p.url()) })
            break
          case "scroll": {
            if (s.x !== undefined || s.y !== undefined) await p.mouse.move(s.x ?? 640, s.y ?? 400)
            await p.mouse.wheel(s.deltaX ?? 0, s.deltaY ?? 0)
            // 260908 Red wheel 派发不等滚动完成，紧跟着的 eval/observe 会读到旧 scrollY——
            // 留一拍合成器沉降，避免模型每次都在 scroll 后面补一个 wait
            await p.waitForTimeout(50)
            results.push({
              action: "scroll",
              deltaX: s.deltaX ?? 0,
              deltaY: s.deltaY ?? 0,
              ok: true,
              url: safeUrl(p.url()),
            })
            break
          }
          case "fill":
            await p.fill(s.selector, s.value)
            results.push({ action: "fill", ok: true, url: safeUrl(p.url()) })
            break
          case "type":
            await p.type(s.selector, s.value)
            results.push({ action: "type", ok: true, url: safeUrl(p.url()) })
            break
          case "press":
            await p.keyboard.press(s.value)
            results.push({ action: "press", ok: true, url: safeUrl(p.url()) })
            break
          case "drag": {
            // 261024 Red RC-A04 真实输入管道：合成 PointerEvent 不建立活动指针，
            // ResizeHandle 这类 setPointerCapture 组件会抛 NotFoundError，测的也是假链路。
            // mouse.move→down→move(steps)→up 走 CDP 真输入，capture/hover/焦点语义全真。
            if (s.x === undefined || s.y === undefined || s.x2 === undefined || s.y2 === undefined)
              throw new Error("drag 需要 x/y（起点）与 x2/y2（终点）")
            await p.mouse.move(s.x, s.y)
            await p.mouse.down()
            await p.mouse.move(s.x2, s.y2, { steps: s.steps ?? 12 })
            await p.mouse.up()
            results.push({ action: "drag", x: s.x, y: s.y, x2: s.x2, y2: s.y2, ok: true, url: safeUrl(p.url()) })
            break
          }
          case "screenshot": {
            const out = s.path ?? nextShotPath()
            const bytes = s.selector
              ? await p.locator(s.selector).first().screenshot({ path: out, timeout: 10000 })
              : await p.screenshot({ path: out, fullPage: s.fullPage ?? false })
            results.push(
              shots.add(bytes, { action: "screenshot", path: out, viewport: p.viewportSize(), url: safeUrl(p.url()) }),
            )
            break
          }
          case "resize":
            await p.setViewportSize({ width: s.width, height: s.height })
            results.push({ action: "resize", ok: true, url: safeUrl(p.url()) })
            break
          case "wait":
            await p.waitForTimeout(s.ms)
            results.push({ action: "wait", ok: true, url: safeUrl(p.url()) })
            break
          case "observe":
            results.push(await observe(p, s))
            break
          case "waitFor": {
            // selector → 元素出现；loadState → 页面状态；url → 导航目标（Playwright glob 匹配）
            const mode = s.mode ?? "selector"
            if (mode === "url") {
              await p.waitForURL(s.url, { timeout: s.ms ?? 30000 })
            } else if (mode === "loadState") {
              await p.waitForLoadState(s.value ?? "networkidle", { timeout: s.ms ?? 30000 })
            } else {
              await p.waitForSelector(s.selector, { timeout: s.ms ?? 10000 })
            }
            results.push({ action: "waitFor", mode, ok: true, url: safeUrl(p.url()) })
            break
          }
          case "eval":
            results.push({ action: "eval", value: await evaluate(p, s, extra.signal), url: safeUrl(p.url()) })
            break
          case "tab": {
            // 260908 Red 多标签：弹窗/新标签流用 switch 切过去再操作，list 给出全部下标
            const ctx = p.context()
            const mode = s.tabMode ?? "list"
            if (mode === "list") {
              results.push({
                action: "tab",
                mode,
                pages: ctx.pages().map((pg, i) => ({ index: i, url: safeUrl(pg.url()) })),
                url: safeUrl(p.url()),
              })
            } else if (mode === "new") {
              page = await ctx.newPage()
              // 261019 Red 上限保护：长时间会话里弹窗/新标签会累积，超限关最旧的非当前页。
              const pages = ctx.pages()
              if (pages.length > MAX_TABS) {
                const oldest = pages.find((pg) => pg !== page)
                if (oldest) await oldest.close()
              }
              results.push({ action: "tab", mode, index: ctx.pages().length - 1, ok: true, url: safeUrl(page.url()) })
            } else if (mode === "switch") {
              const pages = ctx.pages()
              const target =
                (s.index !== undefined ? pages[s.index] : pages.find((pg) => pg.url().includes(s.url ?? ""))) ?? null
              if (!target)
                throw new Error(`no page matches ${s.index !== undefined ? `index ${s.index}` : `url ${s.url}`}`)
              await target.bringToFront()
              page = target
              results.push({ action: "tab", mode, ok: true, url: safeUrl(page.url()) })
            } else {
              await p.close()
              page = null
              const rest = ctx.pages()
              if (rest.length) {
                page = rest[rest.length - 1]
                await page.bringToFront()
              }
              results.push({ action: "tab", mode, ok: true, url: page ? safeUrl(page.url()) : "about:blank" })
            }
            break
          }
        }
        if (page !== p) invalidate(page)
        if (page) live?.show(page)
      } catch (e) {
        extra.signal.throwIfAborted()
        // 260908 Red 单步容错：状态链一步失败后面全错位，中止并保留已成功的结果，
        // 不让一次坏 selector 把整批 observe/截图一起带走。
        results.push(await failure(p, s, e))
        // A timed-out page script has no completion receipt for session recovery.
        if (e instanceof EvalTimeout) return { ...shots.reply(results), isError: true }
        break
      }
    }
    return shots.reply(results)
  } finally {
    // 页面/浏览器保持打开，供下一次调用复用
    await live?.finish()
  }
}

const transport = new StdioServerTransport()
await server.connect(transport)
