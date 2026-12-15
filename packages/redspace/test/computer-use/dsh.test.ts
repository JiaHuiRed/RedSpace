import { describe, expect, test } from "bun:test"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { connectDSH } from "../../src/computer-use/dsh"
import type { OpenDriver } from "../../src/computer-use/driver"

// Run the fixed programs against a fake CUA facade in a real, separate stdio MCP process.
// This also exercises the persisted objects, protocol handshake and server-to-client form.
const server = String.raw`
  import { Server } from "@modelcontextprotocol/sdk/server/index.js"
  import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
  import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js"
  const mcp = new Server({name: "dsh_cua", version: "0.3"}, {capabilities: {tools: {}}})
  const mode = process.env.FIXTURE
  const selected = {id: 'foo";throw Error("unsafe")//', displayName: "Demo", isRunning: true}
  const image = {width: 100, height: 60}
  const window = {windowId: "123", title: "Demo", isOnScreen: true, bounds: {x: 0, y: 0, width: 500, height: 300}}
  let observed = false
  let reference = false
  let clicks = 0
  const win = {
    windowId: "123",
    getScreenshot: async () => {
      observed = true
      if (mode === "moved") window.bounds.x++
      return image
    },
    click: async (point, options) => ({
      dispatched: ++clicks === 1 && observed && point[0] === 99 && point[1] === 59 &&
        (mode === "system" ? options?.useSystemInput === false : options === undefined)
    })
  }
  const cua = {
    getCapabilities: async () => ({platform:"windows", systemInput:mode==="system", methods:["click"], coordinateSpace:"screenshot-pixels",sessionLocked: mode === "locked" && observed}),
    listApps: async () => [{...selected,id:"ai.redcode.desktop.dev"},{...selected,displayName:"RedSpace"},selected],
    getApp: async id => {
      if (id !== selected.id) throw Error("wrong app")
      const answer = await mcp.elicitInput({
        mode:"form",message:"Grant Demo?",
        requestedSchema:{type:"object",properties:{decision:{type:"string",title:"Decision",enum:["Deny","Approve"]}},required:["decision"]}
      })
      if (answer.action !== "accept" || answer.content?.decision !== "Approve") throw Error("denied")
      return {getWindows: async () => [window], getWindow: async id => id === "123" ? win : undefined}
    }
  }
  mcp.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    if (!reference && params.name === "cua_get_api_reference") {
      reference = true
      return {content: [{type:"text",text:mode === "old" ? "unsupported" : "## cua API reference: background via PostMessage"}]}
    }
    const {code, description} = params.arguments
    if (!reference || params.name !== "cua_run_code" || !description || code.includes(selected.id)) throw Error("protocol violation")
    if (mode === "exit") process.exit(0)
    const content = []
    const inspect = (text, frame) => {
      content.push({type:"text",text})
      if (frame === image) content.push({type:"image",data:"AQID",mimeType:"image/png"})
    }
    try {
      const program = Object.getPrototypeOf(async () => {}).constructor
      await new program("cua", "inspect", code)(cua, inspect)
      return {content}
    } catch {
      return {content:[{type:"text",text:"failed"}],isError:true}
    }
  })
  await mcp.connect(new StdioServerTransport())
`

const signal = new AbortController().signal
function open(mode: string, ask: Parameters<OpenDriver>[0] = async () => 1, disconnected = () => {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["-e", server],
    env: { FIXTURE: mode },
  })
  return connectDSH(transport, ask, disconnected, signal)
}

describe("DSH stdio adapter", () => {
  test("forwards consent, restricts targets and consumes each screenshot once using its actual pixels", async () => {
    const driver = await open("normal", async (question) => {
      expect(question).toEqual({ message: "Grant Demo?", options: ["Deny", "Approve"] })
      return 1
    })
    try {
      const [app] = await driver.apps(signal)
      expect(app.label).toBe("Demo")
      await expect(driver.windows("invalid", signal)).rejects.toThrow("列表")
      const [target] = await driver.windows(app.id, signal)
      await expect(driver.observe("124", signal)).rejects.toThrow("列表")
      const frame = await driver.observe(target.id, signal)
      expect(frame).toMatchObject({ width: 100, height: 60, mime: "image/png", data: "AQID", bounds: target.bounds })
      await expect(driver.click(target.id, frame.bounds, 100, 60, signal)).rejects.toThrow("范围")
      await driver.observe(target.id, signal)
      expect(await driver.click(target.id, frame.bounds, 99, 59, signal)).toBe(true)
      await expect(driver.click(target.id, frame.bounds, 99, 59, signal)).rejects.toThrow("重新观察")
    } finally {
      await driver.close()
    }
  })

  for (const mode of ["moved", "locked"]) {
    test(`does not dispatch after desktop state changed (${mode})`, async () => {
      const driver = await open(mode)
      try {
        const [app] = await driver.apps(signal)
        const [target] = await driver.windows(app.id, signal)
        const frame = await driver.observe(target.id, signal)
        await expect(driver.click(target.id, frame.bounds, 99, 59, signal)).rejects.toThrow("DSH")
        await expect(driver.click(target.id, frame.bounds, 99, 59, signal)).rejects.toThrow("重新观察")
      } finally {
        await driver.close()
      }
    })
  }

  for (const mode of ["system", "old"]) {
    test(`requires explicit background support and never opts into system input (${mode})`, async () => {
      const driver = await open(mode)
      try {
        const [app] = await driver.apps(signal)
        const [target] = await driver.windows(app.id, signal)
        const frame = await driver.observe(target.id, signal)
        const result = driver.click(target.id, frame.bounds, 99, 59, signal)
        if (mode === "system") expect(await result).toBe(true)
        else await expect(result).rejects.toThrow("后台单击")
      } finally {
        await driver.close()
      }
    })
  }

  test("dismissed consent cannot open the app", async () => {
    const driver = await open("normal", async () => undefined)
    try {
      const [app] = await driver.apps(signal)
      await expect(driver.windows(app.id, signal)).rejects.toThrow("DSH")
    } finally {
      await driver.close()
    }
  })

  test("revoking the connection cancels a pending approval even if the dialog answers late", async () => {
    const asking = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const driver = await open("normal", async (_, abort) => {
      abort.addEventListener("abort", () => stopped.resolve(), { once: true })
      asking.resolve()
      await stopped.promise
      return 1
    })
    try {
      const [app] = await driver.apps(signal)
      const pending = driver.windows(app.id, signal).then(
        () => "approved",
        () => "cancelled",
      )
      await asking.promise
      await driver.close()
      await stopped.promise
      expect(await pending).toBe("cancelled")
    } finally {
      await driver.close()
    }
  })

  test("a broken connection reports disconnection once and cannot resume", async () => {
    let exits = 0
    const driver = await open("exit", undefined, () => {
      exits++
    })
    try {
      await expect(driver.apps(signal)).rejects.toThrow()
      await expect(driver.apps(signal)).rejects.toThrow()
      expect(exits).toBe(1)
    } finally {
      await driver.close()
    }
  })
})
