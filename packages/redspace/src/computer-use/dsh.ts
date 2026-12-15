import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { CallToolResultSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import type { DesktopApp, DesktopWindow, Driver, OpenDriver } from "./driver"
import { launchDSH } from "./dsh-launch"

const app = z.object({ id: z.string().min(1), label: z.string() })
const window = app.extend({ bounds: z.string().min(1) })
const size = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  bounds: z.string().min(1),
})
const decision = z.object({
  type: z.literal("object"),
  properties: z
    .object({
      decision: z.object({ type: z.literal("string"), enum: z.array(z.string().min(1)).min(2) }),
    })
    .strict(),
  required: z.tuple([z.literal("decision")]),
})

// DSH retains JS objects for this connection. Only bounded integer indexes and coordinates ever
// enter source code. In particular an app selector, title or other external string is never evaluated.
const check = `
  const caps = await cua.getCapabilities()
  if (caps.platform !== "windows" || caps.coordinateSpace !== "screenshot-pixels" || caps.sessionLocked !== false)
    throw Error("Unavailable desktop")
`
const apps = `
  globalThis.rsApps = (await cua.listApps()).filter(a => a.isRunning &&
    !/^ai[.]red(space|code)[.]desktop([.]|$)/i.test(a.id) &&
    !/^red(space|code)( dev| beta)?([.]exe)?$/i.test(a.displayName))
  inspect(JSON.stringify(rsApps.map(a => ({ id: a.id, label: a.displayName || a.id }))))
`
const windows = (index: number) => `
  const selected = rsApps[${index}]
  if (!(await cua.listApps()).some(a => a.isRunning && a.id === selected.id && a.identity === selected.identity))
    throw Error("Application closed")
  globalThis.rsApp = await cua.getApp(selected.id)
  globalThis.rsWindows = (await rsApp.getWindows()).filter(w => w.isOnScreen && w.onCurrentSpace !== false)
  inspect(JSON.stringify(rsWindows.map(w => ({
    id: w.windowId, label: w.title || w.appName, bounds: JSON.stringify(w.bounds)
  }))))
`
const current = `
  const target = (await rsApp.getWindows()).find(w => w.windowId === id && w.isOnScreen && w.onCurrentSpace !== false)
  if (!target) throw Error("Window unavailable")
  const bounds = JSON.stringify(target.bounds)
`
const observe = (index: number) => `
  const id = rsWindows[${index}].windowId
  ${current}
  const win = await rsApp.getWindow(id)
  const image = await win.getScreenshot()
  globalThis.rsFrame = { win, bounds, title: target.title }
  inspect(JSON.stringify({ width: image.width, height: image.height, bounds }), image)
`
const click = (x: number, y: number) => `
  const frame = rsFrame
  globalThis.rsFrame = undefined
  const id = frame.win.windowId
  ${current}
  if (frame.bounds !== bounds || frame.title !== target.title) throw Error("Window changed")
  // With system input disabled, DSH rejects even an explicit false. The default is PostMessage.
  if (typeof caps.systemInput !== "boolean" || !caps.methods.includes("click")) throw Error("Unsupported input")
  const options = caps.systemInput ? { useSystemInput: false } : undefined
  const result = await frame.win.click([${x}, ${y}], options)
  inspect(JSON.stringify(result.dispatched))
`

export async function connectDSH(
  transport: StdioClientTransport,
  ...[ask, disconnected, signal]: Parameters<OpenDriver>
): Promise<Driver> {
  const client = new Client({ name: "redspace-cua", version: "0.2" }, { capabilities: { elicitation: { form: {} } } })
  const lifetime = new AbortController()
  let background = false
  let consent: AbortSignal | undefined
  let applications: DesktopApp[] = []
  let targets: DesktopWindow[] = []
  let frame: (z.infer<typeof size> & { id: string }) | undefined

  client.onclose = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    disconnected()
  }
  client.setRequestHandler(ElicitRequestSchema, async ({ params }, extra) => {
    if (!consent || params.mode === "url") return { action: "cancel" }
    const schema = decision.safeParse(params.requestedSchema)
    if (!schema.success) return { action: "cancel" }
    const options = schema.data.properties.decision.enum
    const stop = AbortSignal.any([consent, lifetime.signal, extra.signal])
    if (stop.aborted) return { action: "cancel" }
    const index = await ask({ message: params.message, options }, stop)
    if (stop.aborted || index === undefined || !Number.isInteger(index) || !options[index]) return { action: "cancel" }
    return { action: "accept", content: { decision: options[index] } }
  })

  async function call(code: string, description: string, signal: AbortSignal) {
    const stop = AbortSignal.any([signal, lifetime.signal])
    stop.throwIfAborted()
    const response = await client.callTool(
      { name: "cua_run_code", arguments: { code: `{\n${check}\n${code}\n}`, description } },
      undefined,
      { signal: stop, timeout: 60_000 },
    )
    stop.throwIfAborted()
    const result = CallToolResultSchema.parse(response)
    const text = result.content[0]
    if (result.isError || text?.type !== "text") throw new Error("DSH 无法完成操作，请检查授权、桌面锁定和目标窗口。")
    const value: unknown = JSON.parse(text.text)
    return { value, image: result.content.find((part) => part.type === "image") }
  }

  try {
    signal.throwIfAborted()
    await client.connect(transport, { signal, timeout: 30_000 })
    if (client.getServerVersion()?.name !== "dsh_cua") throw new Error("未连接至 DSH cua-mcp。")
    const reference = CallToolResultSchema.parse(
      await client.callTool({ name: "cua_get_api_reference" }, undefined, { signal, timeout: 30_000 }),
    )
    background = reference.content.some((p) => p.type === "text" && p.text.includes("PostMessage"))
    if (reference.isError) throw new Error("DSH 未加载 Windows Computer Use。")
    signal.throwIfAborted()
  } catch (error) {
    lifetime.abort()
    await client.close()
    throw error
  }

  return {
    async apps(signal) {
      frame = undefined
      targets = []
      applications = z.array(app).parse((await call(apps, "列出运行中的应用", signal)).value)
      return applications
    },
    async windows(appID, signal) {
      frame = undefined
      targets = []
      const index = applications.findIndex((a) => a.id === appID)
      if (index < 0) throw new Error("请选择列表中的应用。")
      consent = signal
      try {
        targets = z.array(window).parse((await call(windows(index), "读取所选应用的窗口列表", signal)).value)
        return targets
      } finally {
        consent = undefined
      }
    },
    async observe(windowID, signal) {
      frame = undefined
      const index = targets.findIndex((w) => w.id === windowID)
      if (index < 0) throw new Error("请选择列表中的窗口。")
      const result = await call(observe(index), "截取已授权的窗口", signal)
      const image = result.image
      if (!image?.data || !["image/jpeg", "image/png", "image/webp"].includes(image.mimeType))
        throw new Error("DSH 未返回有效截图。")
      const dimensions = size.parse(result.value)
      frame = { id: windowID, ...dimensions }
      return { ...dimensions, mime: image.mimeType, data: image.data }
    },
    async click(windowID, bounds, x, y, signal) {
      const previous = frame
      frame = undefined
      if (!background) throw new Error("当前 DSH 未声明支持 Windows 后台单击，请更新 DSH。")
      if (!previous || previous.id !== windowID || previous.bounds !== bounds) throw new Error("请重新观察窗口。")
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= previous.width || y >= previous.height)
        throw new Error("点击坐标超出截图范围。")
      return z.boolean().parse((await call(click(x, y), "在已授权窗口内后台单击一次", signal)).value)
    },
    async close() {
      lifetime.abort()
      await client.close()
    },
  }
}

export const openDriver: OpenDriver = async (ask, disconnected, signal) => {
  signal.throwIfAborted()
  const launch = launchDSH()
  const root = await mkdtemp(join(tmpdir(), "redspace-cua-"))
  const cwd = join(root, "workspace")
  const cleanup = () => rm(root, { recursive: true, force: true, maxRetries: 3 })
  try {
    await mkdir(cwd)
    const transport = new StdioClientTransport({
      ...launch,
      cwd,
      stderr: "ignore",
      env: { ...launch.env, DSH_HOME: join(root, "home"), DSH_CUA_WORKSPACE: cwd, DSH_CUA_CONSENT: "elicit" },
    })
    const driver = await connectDSH(transport, ask, disconnected, signal)
    return { ...driver, close: () => driver.close().finally(cleanup) }
  } catch (error) {
    await cleanup()
    throw error
  }
}
