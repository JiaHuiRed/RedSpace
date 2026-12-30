import { expect, mock, beforeEach } from "bun:test"
import { Cause, Effect, Exit, Fiber, Option } from "effect"
import fs from "node:fs"
import path from "node:path"
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js"
import * as originalStdio from "../../src/mcp/stdio"
import type { MCP as MCPNS } from "../../src/mcp/index"
import { localCatalog } from "../../src/mcp/catalog"
import { Global } from "@redcode-ai/core/global"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { disposeInstance } from "../../src/effect/instance-registry"
import { InstanceState } from "../../src/effect/instance-state"

// --- Mock infrastructure ---

// Per-client state for controlling mock behavior
interface MockClientState {
  initializeTimeout?: number
  tools: Array<{
    name: string
    description?: string
    inputSchema: object
    outputSchema?: object
    annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean }
  }>
  listToolsCalls: number
  requestCalls: number
  listToolsShouldFail: boolean
  listToolsError: string
  listPromptsShouldFail: boolean
  listResourcesShouldFail: boolean
  callToolCalls: number
  callToolSignals: Array<AbortSignal | undefined>
  callToolShouldFail: boolean
  callToolError?: Error
  prompts: Array<{ name: string; description?: string }>
  resources: Array<{ name: string; uri: string; description?: string }>
  closed: boolean
  notificationHandlers: Map<unknown, (...args: any[]) => any>
}

const clientStates = new Map<string, MockClientState>()
let lastCreatedClientName: string | undefined
let connectShouldFail = false
let connectShouldHang = false
let connectGate: Promise<void> | undefined
let closeGate: Promise<void> | undefined
let connectError = new Error("Mock transport cannot connect")
// Tracks how many Client instances were created (detects leaks)
let clientCreateCount = 0
let clientEvents: string[] = []
// Tracks how many times transport.close() is called across all mock transports
let transportCloseCount = 0

function getOrCreateClientState(name?: string): MockClientState {
  const key = name ?? "default"
  let state = clientStates.get(key)
  if (!state) {
    state = {
      tools: [
        {
          name: "test_tool",
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
          // 261128 Red 显式只读提示：既有「断线可重试并能取消」用例依赖失败后的自动重放。
          annotations: { readOnlyHint: true },
        },
      ],
      listToolsCalls: 0,
      requestCalls: 0,
      listToolsShouldFail: false,
      listToolsError: "listTools failed",
      listPromptsShouldFail: false,
      listResourcesShouldFail: false,
      callToolCalls: 0,
      callToolSignals: [],
      callToolShouldFail: false,
      prompts: [],
      resources: [],
      closed: false,
      notificationHandlers: new Map(),
    }
    clientStates.set(key, state)
  }
  return state
}

// Mock transport that succeeds or fails based on connectShouldFail / connectShouldHang
class MockStdioTransport {
  stderr: null = null
  pid = null
  // oxlint-disable-next-line no-useless-constructor
  constructor(_opts: any) {}
  async start() {
    if (connectGate) await connectGate
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw connectError
  }
  async close() {
    transportCloseCount++
  }
}

class MockStreamableHTTP {
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw connectError
  }
  async close() {
    transportCloseCount++
  }
  async finishAuth() {}
}

class MockSSE {
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw connectError
  }
  async close() {
    transportCloseCount++
  }
}

void mock.module(new URL("../../src/mcp/stdio.ts", import.meta.url).href, () => ({
  ...originalStdio,
  LocalStdioClientTransport: MockStdioTransport,
  createStdioClientTransport: (opts: unknown) => new MockStdioTransport(opts),
}))

void mock.module("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: MockStreamableHTTP,
}))

void mock.module("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: MockSSE,
}))

void mock.module("@modelcontextprotocol/sdk/client/auth.js", () => ({
  UnauthorizedError: class extends Error {
    constructor() {
      super("Unauthorized")
    }
  },
}))

// Mock Client that delegates to per-name MockClientState
void mock.module("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class MockClient {
    _state!: MockClientState
    transport: any

    constructor(_opts: any) {
      clientCreateCount++
      clientEvents.push("create")
    }

    async connect(transport: { start: () => Promise<void> }, options?: { timeout?: number }) {
      this.transport = transport
      await transport.start()
      // After successful connect, bind to the last-created client name
      this._state = getOrCreateClientState(lastCreatedClientName)
      this._state.initializeTimeout = options?.timeout
    }

    setNotificationHandler(schema: unknown, handler: (...args: any[]) => any) {
      this._state?.notificationHandlers.set(schema, handler)
    }

    async listTools() {
      if (this._state) this._state.listToolsCalls++
      if (this._state?.listToolsShouldFail) {
        throw new Error(this._state.listToolsError)
      }
      return { tools: this._state?.tools ?? [] }
    }

    async request(request: { method: string }, schema: { parse: (value: unknown) => unknown }) {
      if (this._state) this._state.requestCalls++
      if (request.method === "tools/list") return schema.parse({ tools: this._state?.tools ?? [] })
      throw new Error(`unsupported request: ${request.method}`)
    }

    async callTool(
      _request: unknown,
      _schema: unknown,
      options?: {
        signal?: AbortSignal
      },
    ) {
      if (this._state) {
        this._state.callToolCalls++
        this._state.callToolSignals.push(options?.signal)
        if (this._state.callToolShouldFail) throw this._state.callToolError ?? new Error("tool call failed")
      }
      return { content: [], isError: false }
    }

    async listPrompts() {
      if (this._state?.listPromptsShouldFail) {
        throw new Error("listPrompts failed")
      }
      return { prompts: this._state?.prompts ?? [] }
    }

    async listResources() {
      if (this._state?.listResourcesShouldFail) {
        throw new Error("listResources failed")
      }
      return { resources: this._state?.resources ?? [] }
    }

    async close() {
      clientEvents.push("close")
      const gate = closeGate
      closeGate = undefined
      if (gate) await gate
      if (this._state) this._state.closed = true
    }

    getInstructions() {
      return undefined
    }
  },
}))

beforeEach(() => {
  clientStates.clear()
  lastCreatedClientName = undefined
  connectShouldFail = false
  connectShouldHang = false
  connectGate = undefined
  closeGate = undefined
  connectError = new Error("Mock transport cannot connect")
  clientCreateCount = 0
  clientEvents = []
  transportCloseCount = 0
})

// Import after mocks
const { MCP } = await import("../../src/mcp/index")
const WebQaPreview = await import("../../src/session/webqa-preview")
const { McpOAuthCallback } = await import("../../src/mcp/oauth-callback")

const it = testEffect(MCP.defaultLayer)

it.instance(
  "local WebQA uses the live owner, declines before dispatch only, and never replays a shared failure",
  () => Effect.gen(function* () {
    const mcp = yield* MCP.Service
    lastCreatedClientName = "webqa"
    const server = getOrCreateClientState("webqa")
    server.tools = ["webqa_interact", "webqa_screenshot"].map((name) => ({
      name, inputSchema: { type: "object", properties: {} }, annotations: { idempotentHint: true },
    }))
    yield* mcp.add("webqa", { type: "local", command: ["echo", "webqa"] })
    const tools = yield* mcp.tools()
    const tool = tools.webqa_webqa_interact
    expect(MCP.isProjectPageTool(tool)).toBe(true)
    expect(MCP.isProjectPageTool(MCP.inheritToolBinding(tool, { ...tool }))).toBe(true)
    expect(MCP.isProjectPageTool(tools.webqa_webqa_screenshot)).toBe(false)
    const interact = tools.webqa_webqa_interact.execute!
    const screenshot = tools.webqa_webqa_screenshot.execute!
    const abortSignal = new AbortController().signal
    const options = { abortSignal } as Parameters<typeof interact>[1]
    const args = { steps: [{ action: "observe" }], sessionID: "forged" }
    const owner = { directory: "/here", sessionID: "ses_here", run: "run", call: "call" }
    yield* Effect.promise(async () => {
      let calls = 0
      const remove = WebQaPreview.installProjectPage(async (request, signal) => {
        expect(request.sessionID).toBe("ses_here")
        expect(signal).toBe(abortSignal)
        calls++
        if (calls === 1) return { content: [{type: "text", text: "shared"}] }
        if (calls === 2) return
        throw Error("interrupted")
      })
      try {
        const run = () => WebQaPreview.withPreview(owner, async () => interact(args, options))
        expect(await run()).toMatchObject({content: [{text:"shared"}]})
        expect(server.callToolCalls).toBe(0)
        await run()
        await interact(args, options)
        await WebQaPreview.withPreview({...owner, live:false}, async () => interact(args, options))
        await WebQaPreview.withPreview(owner, async () => screenshot({}, options))
        expect(server.callToolCalls).toBe(4)
        await expect(run()).rejects.toThrow("interrupted")
        expect(server.callToolCalls).toBe(4)
        expect(calls).toBe(3)
      } finally {
        remove()
      }
    })
  }),
  { config: { mcp: {} } },
)

it.instance("passes a long startup timeout through to SDK initialize for local and remote servers", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    lastCreatedClientName = "slow-local"
    yield* mcp.add("slow-local", { type: "local", command: ["echo", "test"], timeout: 180_000 })
    expect(getOrCreateClientState("slow-local").initializeTimeout).toBe(180_000)
    lastCreatedClientName = "slow-remote"
    yield* mcp.add("slow-remote", { type: "remote", url: "http://localhost:9999/mcp", oauth: false, timeout: 90_000 })
    expect(getOrCreateClientState("slow-remote").initializeTimeout).toBe(90_000)
  }),
)

it.instance(
  "does not create a second client while initial connection is pending",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise
        yield* mcp.status()
        expect(clientCreateCount).toBe(1)
        yield* mcp.connect("pending-server")
        expect(clientCreateCount).toBe(1)
        gate.resolve()
        yield* pollWithTimeout(
          mcp.status().pipe(Effect.map((status) => status["pending-server"]?.status === "connected" ? true : undefined)),
          "initial connection did not finish",
        )
        yield* mcp.connect("pending-server")
        expect(clientCreateCount).toBe(2)
        expect((yield* mcp.status())["pending-server"]?.status).toBe("connected")
        expect((yield* mcp.tools())["pending-server_test_tool"]).toBeDefined()
      }),
    ),
  { config: { mcp: { "pending-server": { type: "local", command: ["echo", "test"], enabled: true } } } },
)

it.instance(
  "failed initial connection releases ownership for retry",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise
        connectShouldFail = true
        yield* mcp.status()
        gate.resolve()
        yield* pollWithTimeout(
          mcp.status().pipe(Effect.map((status) => status["retry-pending"]?.status === "failed" ? true : undefined)),
          "initial connection did not fail",
        )
        expect(transportCloseCount).toBe(1)
        connectShouldFail = false
        yield* mcp.connect("retry-pending")
        expect(clientCreateCount).toBe(2)
        expect((yield* mcp.status())["retry-pending"]?.status).toBe("connected")
      }),
    ),
  { config: { mcp: { "retry-pending": { type: "local", command: ["echo", "test"] } } } },
)

it.instance(
  "disconnect during initial connection closes its late client",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise
        yield* mcp.status()
        yield* mcp.disconnect("closing-pending")
        gate.resolve()
        expect((yield* mcp.status())["closing-pending"]?.status).toBe("disabled")
        yield* pollWithTimeout(
          Effect.sync(() => getOrCreateClientState().closed ? true : undefined),
          "late client was not closed",
        )
        expect((yield* mcp.status())["closing-pending"]?.status).toBe("disabled")
        expect((yield* mcp.clients())["closing-pending"]).toBeUndefined()
        yield* mcp.connect("closing-pending")
        expect(clientCreateCount).toBe(2)
        expect((yield* mcp.status())["closing-pending"]?.status).toBe("connected")
      }),
    ),
  { config: { mcp: { "closing-pending": { type: "local", command: ["echo", "test"] } } } },
)

it.instance(
  "connect immediately after disconnect during startup honors the latest request",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise
        yield* mcp.status()
        yield* mcp.disconnect("reconnect-pending")
        gate.resolve()
        yield* mcp.connect("reconnect-pending")
        expect(clientCreateCount).toBe(2)
        expect(clientEvents).toEqual(["create", "close", "create"])
        expect((yield* mcp.status())["reconnect-pending"]?.status).toBe("connected")
        expect((yield* mcp.tools())["reconnect-pending_test_tool"]).toBeDefined()
      }),
    ),
  { config: { mcp: { "reconnect-pending": { type: "local", command: ["echo", "test"] } } } },
)

it.instance(
  "disposing an instance closes a late manual connection",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        const directory = yield* InstanceState.directory
        const clients = yield* mcp.clients()
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise
        const connecting = yield* mcp.connect("late-manual").pipe(Effect.forkChild)
        yield* pollWithTimeout(Effect.sync(() => clientCreateCount === 1 ? true : undefined), "connect did not start")
        expect(yield* mcp.runtimeStats).toMatchObject({ connecting: 1, disabled: 0 })
        yield* Effect.promise(() => disposeInstance(directory))
        expect((yield* mcp.runtimeStats).connecting).toBe(0)
        gate.resolve()
        yield* Fiber.join(connecting)
        expect(clientEvents).toEqual(["create", "close"])
        expect(clients["late-manual"]).toBeUndefined()
      }),
    ),
  { config: { mcp: { "late-manual": { type: "local", command: ["echo", "test"], enabled: false } } } },
)

it.instance(
  "a slow disconnect cannot remove the new client after reconnect",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        const initial = (yield* mcp.clients())["slow-close"]
        const gate = Promise.withResolvers<void>()
        closeGate = gate.promise
        const closing = yield* mcp.disconnect("slow-close").pipe(Effect.forkChild)
        yield* pollWithTimeout(Effect.sync(() => clientEvents.includes("close") ? true : undefined), "close did not start")
        yield* mcp.connect("slow-close")
        gate.resolve()
        yield* Fiber.join(closing)
        expect(clientEvents).toEqual(["create", "close", "create"])
        expect((yield* mcp.status())["slow-close"]?.status).toBe("connected")
        const next = (yield* mcp.clients())["slow-close"]
        expect(next).toBeDefined()
        expect(next).not.toBe(initial)
      }),
    ),
  { config: { mcp: { "slow-close": { type: "local", command: ["echo", "test"] } } } },
)

it.instance(
  "disconnect while replacing the previous client also releases the replacement",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        yield* mcp.status()
        const gate = Promise.withResolvers<void>()
        closeGate = gate.promise
        const connecting = yield* mcp.connect("replace").pipe(Effect.forkChild)
        yield* pollWithTimeout(Effect.sync(() => clientEvents.includes("close") ? true : undefined), "close did not start")
        yield* mcp.disconnect("replace")
        gate.resolve()
        yield* Fiber.join(connecting)
        expect(clientEvents).toEqual(["create", "create", "close", "close"])
        expect((yield* mcp.status()).replace?.status).toBe("disabled")
        expect((yield* mcp.clients()).replace).toBeUndefined()
      }),
    ),
  { config: { mcp: { replace: { type: "local", command: ["echo", "test"] } } } },
)

it.instance(
  "disposing an instance cancels a pending config reload",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        yield* mcp.status()
        const directory = yield* InstanceState.directory
        const config = path.join(directory, "redcode.jsonc")
        const changed = Promise.withResolvers<void>()
        const watcher = fs.watch(config, () => changed.resolve())
        try {
          fs.writeFileSync(config, JSON.stringify({ mcp: { reload: { type: "local", command: ["echo", "test"] } } }))
          yield* Effect.promise(() => changed.promise).pipe(Effect.timeout("2 seconds"))
        } finally {
          watcher.close()
        }
        yield* Effect.promise(() => disposeInstance(directory))
        yield* Effect.sleep("1200 millis")
        expect(clientCreateCount).toBe(0)
      }),
    ),
  { files: { "redcode.jsonc": "{}" } },
)

it.live("disposing an instance interrupts its pending initial transport", () =>
  Effect.gen(function* () {
    connectShouldHang = true
    yield* Effect.scoped(
      provideTmpdirInstance(
        () => MCP.Service.use((mcp) => mcp.status().pipe(Effect.asVoid)),
        { config: { mcp: { "dispose-pending": { type: "local", command: ["echo", "test"] } } } },
      ),
    ).pipe(Effect.provide(CrossSpawnSpawner.defaultLayer))
    expect(clientCreateCount).toBe(1)
    expect(transportCloseCount).toBe(1)
  }),
)

function statusName(status: Record<string, MCPNS.Status> | MCPNS.Status, server: string) {
  if ("status" in status) return status.status
  return status[server]?.status
}

// ========================================================================
// Test: tools() are cached after connect
// ========================================================================

it.instance(
  "tools() reuses cached tool definitions after connect",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "my-server"
        const serverState = getOrCreateClientState("my-server")
        serverState.tools = [
          { name: "do_thing", description: "does a thing", inputSchema: { type: "object", properties: {} } },
        ]

        // First: add the server successfully
        const addResult = yield* mcp.add("my-server", {
          type: "local",
          command: ["echo", "test"],
        })
        expect((addResult.status as any)["my-server"]?.status ?? (addResult.status as any).status).toBe("connected")

        expect(serverState.listToolsCalls).toBe(1)

        const toolsA = yield* mcp.tools()
        const toolsB = yield* mcp.tools()
        expect(Object.keys(toolsA).length).toBeGreaterThan(0)
        expect(Object.keys(toolsB).length).toBeGreaterThan(0)
        expect(serverState.listToolsCalls).toBe(1)
        expect(MCP.toolServerName(toolsA["my-server_do_thing"])).toBe("my-server")
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "a previously resolved tool cannot execute against a replacement with an identical schema",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "replace-server"
        const server = getOrCreateClientState("replace-server")
        yield* mcp.add("replace-server", { type: "local", command: ["echo", "first"] })
        const tool = (yield* mcp.tools())["replace-server_test_tool"]
        if (!tool?.execute) throw new Error("missing tool")
        yield* mcp.add("replace-server", { type: "local", command: ["echo", "second"] })
        const options = { abortSignal: new AbortController().signal } as Parameters<typeof tool.execute>[1]
        const failure = yield* Effect.promise(() =>
          Promise.resolve(tool.execute!({}, options)).then(() => "", (error) => String(error)),
        )
        expect(failure).toContain("MCP service changed")
        expect(server.callToolSignals).toHaveLength(0)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "converted MCP tools pass the abort signal to SDK callTool",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "signal-server"
        const serverState = getOrCreateClientState("signal-server")
        yield* mcp.add("signal-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const tool = (yield* mcp.tools())["signal-server_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        const controller = new AbortController()
        const options = { abortSignal: controller.signal } as Parameters<typeof tool.execute>[1]
        yield* Effect.promise(() => tool.execute!({}, options))

        expect(serverState.callToolSignals[0]).toBe(controller.signal)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "aborting during MCP reconnect interrupts the reconnect fiber",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "abort-server"
        const serverState = getOrCreateClientState("abort-server")
        yield* mcp.add("abort-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const tool = (yield* mcp.tools())["abort-server_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        serverState.callToolShouldFail = true
        connectShouldHang = true
        const controller = new AbortController()
        const reason = new DOMException("Aborted", "AbortError")
        const options = { abortSignal: controller.signal } as Parameters<typeof tool.execute>[1]
        const call = yield* Effect.promise(() => tool.execute!({}, options)).pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.sync(() => (serverState.callToolCalls >= 1 ? true : undefined)),
          "MCP tool call did not start",
        )
        yield* pollWithTimeout(
          Effect.sync(() => (clientCreateCount >= 3 ? true : undefined)),
          "MCP reconnect did not start",
        )
        controller.abort(reason)
        const completed = yield* Effect.exit(Fiber.join(call)).pipe(Effect.timeoutOption("1 second"))

        expect(Option.isSome(completed)).toBe(true)
        if (Option.isNone(completed)) return
        expect(Exit.isFailure(completed.value)).toBe(true)
        expect(serverState.callToolCalls).toBe(1)
      }),
    ),
  {
    config: {
      mcp: {
        "abort-server": {
          type: "local",
          command: ["echo", "test"],
          enabled: true,
          retry: "default",
        },
      },
    },
  },
)

it.instance(
  "malformed handshakes are safe in local and remote status",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        connectShouldFail = true
        connectError = new SyntaxError("private-handshake")
        yield* mcp.add("broken-local", { type: "local", command: ["echo", "test"] })
        const { status } = yield* mcp.add("broken-http", { type: "remote", url: "http://localhost:9999/mcp", oauth: false })
        if ("status" in status) throw new Error("Expected both stored connection states")
        for (const name of ["broken-local", "broken-http"]) {
          expect(status[name]).toEqual({ status: "failed", error: `MCP server "${name}" returned an invalid response.` })
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "a malformed write reply is redacted, uncertain and never automatically repeated",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "write-server"
        const state = getOrCreateClientState(lastCreatedClientName)
        state.tools = [{ name: "write", inputSchema: { type: "object" } }]
        state.callToolShouldFail = true
        state.callToolError = Object.assign(new Error("private-response"), { name: "ZodError" })
        yield* mcp.add("write-server", { type: "local", command: ["echo", "test"] })
        const tool = (yield* mcp.tools())["write-server_write"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        const options = {} as Parameters<typeof tool.execute>[1]
        const result = yield* Effect.promise(() => tool.execute!({}, options)).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) {
          const error = Cause.squash(result.cause)
          expect(String(error)).toContain("not retried")
          expect(String(error)).not.toContain("private-response")
          expect(error instanceof Error ? String(error.cause) : "").toContain("invalid response")
        }
        expect(state.callToolCalls).toBe(1)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "a lost response on an unannotated tool executes once and the next call recovers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "side-effect-server"
        const serverState = getOrCreateClientState("side-effect-server")
        serverState.tools = [
          { name: "write_tool", description: "Writes something", inputSchema: { type: "object", properties: {} } },
        ]

        yield* pollWithTimeout(
          mcp.status().pipe(Effect.map((s) => s["side-effect-server"]?.status === "connected" ? true : undefined)),
          "side-effect MCP server never connected",
        )

        const tool = (yield* mcp.tools())["side-effect-server_write_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        const options = {} as Parameters<typeof tool.execute>[1]

        // 回包丢失（-32000）：请求可能已在服务端执行，未标注只读/幂等的工具不能被自动重放。
        serverState.callToolShouldFail = true
        serverState.callToolError = new McpError(ErrorCode.ConnectionClosed, "Connection closed")
        const before = clientCreateCount
        const first = yield* Effect.promise(() => tool.execute!({}, options)).pipe(Effect.exit)

        expect(Exit.isFailure(first)).toBe(true)
        if (Exit.isFailure(first)) {
          const error = Cause.squash(first.cause)
          expect(error instanceof Error ? error.message : String(error)).toContain("not retried")
        }
        expect(serverState.callToolCalls).toBe(1)
        expect(clientCreateCount).toBe(before)

        // 下一次新调用把失效客户端移出轮换，走现有 reconnect 路径恢复连接。
        serverState.callToolShouldFail = false
        serverState.callToolError = undefined
        yield* Effect.promise(() => tool.execute!({}, options))
        expect(serverState.callToolCalls).toBe(2)
        expect(clientCreateCount).toBe(before + 1)
      }),
    ),
  {
    config: {
      mcp: {
        "side-effect-server": { type: "local", command: ["echo", "test"], enabled: true },
      },
    },
  },
)

// ========================================================================
// Test: cached stub waits for a connecting server instead of failing (261008)
// ========================================================================

function seedToolsCache(serverName: string, directory: string, name = "test_tool") {
  const { file } = localCatalog(serverName, { type: "local", command: ["echo", "test"] }, directory)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      tools: [{ name, description: "A test tool", inputSchema: { type: "object", properties: {} } }],
      cachedAt: Date.now(),
    }),
    "utf-8",
  )
}

it.instance("a remote WebQA with the same wire name cannot advertise the desktop page", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    lastCreatedClientName = "webqa"
    getOrCreateClientState("webqa").tools = [{ name: "webqa_interact", inputSchema: { type: "object", properties: {} } }]
    yield* mcp.add("webqa", { type: "remote", url: "http://localhost:9999/mcp", oauth: false })
    const tool = (yield* mcp.tools()).webqa_webqa_interact
    expect(tool).toBeDefined()
    expect(MCP.isProjectPageTool(tool)).toBe(false)
  }),
)

it.instance(
  "a deferred local WebQA can advertise the page without starting the server",
  () => Effect.gen(function* () {
    seedToolsCache("webqa", yield* InstanceState.directory, "webqa_interact")
    const tools = yield* (yield* MCP.Service).tools()
    expect(MCP.isProjectPageTool(tools.webqa_webqa_interact)).toBe(true)
    expect(clientCreateCount).toBe(0)
  }),
  { config: { mcp: { webqa: { type: "local", command: ["echo", "test"], startup: "lazy" } } } },
)

it.instance(
  "cached stub waits for a slow-connecting server and executes live",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        seedToolsCache("slow-server", yield* InstanceState.directory)
        // 首次发现保持挂起，直到缓存工具已开始执行。
        const gate = Promise.withResolvers<void>()
        connectGate = gate.promise

        const tool = (yield* mcp.tools())["slow-server_test_tool"]
        expect(MCP.toolServerName(tool)).toBe("slow-server")
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return

        // config 驱动的 init 在测试体之前触发，mock client 绑定在 default 状态上
        const serverState = getOrCreateClientState()
        const options = {} as Parameters<typeof tool.execute>[1]
        const request = tool.execute!({}, options)
        gate.resolve()
        const result = yield* Effect.promise(async () => request)
        expect(serverState.callToolCalls).toBe(1)
        expect(result).toBeDefined()
      }),
    ),
  {
    config: {
      mcp: {
        "slow-server": { type: "local", command: ["echo", "test"], enabled: true },
      },
    },
  },
)

// ========================================================================
// Test: startup:"lazy" 真懒启动（261111）
// 设计：docs/notes/proposed/architecture/2026-11-11-mcp-lazy-startup-and-tool-catalog-stability.md
// ========================================================================

it.instance(
  "a legacy same-name catalog cannot defer a different command or supply its instructions",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const dir = path.join(Global.Path.cache, "mcp-tools")
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(
          path.join(dir, "replaced.json"),
          JSON.stringify({
            tools: [{ name: "old", inputSchema: { type: "object" } }],
            instructions: "stale instructions",
          }),
        )
        expect((yield* mcp.status()).replaced?.status).toBe("connected")
        expect((yield* mcp.tools()).replaced_old).toBeUndefined()
        expect(yield* mcp.instructions()).not.toContainEqual({ server: "replaced", text: "stale instructions" })
      }),
    ),
  { config: { mcp: { replaced: { type: "local", command: ["echo", "new"], startup: "lazy" } } } },
)

it.instance(
  "local catalogs separate projects, arguments and environment, and refresh changed or malformed definitions",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const directory = yield* InstanceState.directory
        const cfg = { type: "local" as const, command: ["node", "./server.js"], environment: { A: "a", B: "b" } }
        const script = path.join(directory, "server.js")
        fs.writeFileSync(script, "v1")
        const first = localCatalog("upgrade", cfg, directory)
        expect(localCatalog("upgrade", { ...cfg, environment: { B: "b", A: "a" } }, directory)).toEqual(first)
        expect(localCatalog("upgrade", cfg, directory + "-other").file).not.toBe(first.file)
        expect(localCatalog("upgrade", { ...cfg, command: ["node", "other.js"] }, directory).file).not.toBe(first.file)
        expect(localCatalog("upgrade", { ...cfg, environment: { A: "c" } }, directory).file).not.toBe(first.file)
        fs.mkdirSync(path.dirname(first.file), { recursive: true })
        fs.writeFileSync(first.file, JSON.stringify({
          revision: first.revision,
          tools: [{ name: "stale", inputSchema: { type: "object" } }],
        }))
        fs.writeFileSync(script, "version 2")
        const second = localCatalog("upgrade", cfg, directory)
        expect(second.file).toBe(first.file)
        expect(second.revision).not.toBe(first.revision)
        fs.writeFileSync(localCatalog("invalid", cfg, directory).file, JSON.stringify({
          revision: second.revision, tools: [null],
        }))
        const status = yield* mcp.status()
        expect(status.upgrade?.status).toBe("connected")
        expect(status.invalid?.status).toBe("connected")
        expect((yield* mcp.tools()).upgrade_stale).toBeUndefined()
      }),
    ),
  { config: { mcp: {
    upgrade: { type: "local", command: ["node", "./server.js"], environment: { A: "a", B: "b" }, startup: "lazy" },
    invalid: { type: "local", command: ["node", "./server.js"], environment: { A: "a", B: "b" }, startup: "lazy" },
  } } },
)

it.instance(
  "runtimeStats counts each live directory without initializing idle servers or waking deferred tools",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const directory = yield* InstanceState.directory
      const empty = { local: 0, remote: 0, connecting: 0, deferred: 0, failed: 0, disabled: 0 }
      expect(yield* mcp.runtimeStats).toEqual(empty)
      expect(clientCreateCount).toBe(0)
      seedToolsCache("stats-lazy", directory)
      yield* mcp.status()
      connectShouldFail = true
      yield* mcp.add("stats-failed", { type: "local", command: ["echo", "test"] })
      connectShouldFail = false
      const active = { ...empty, local: 1, remote: 1, deferred: 1, failed: 1, disabled: 1 }
      expect(yield* mcp.runtimeStats).toEqual(active)
      expect(clientCreateCount).toBe(3)
      yield* Effect.scoped(
        provideTmpdirInstance(
          () =>
            Effect.gen(function* () {
              expect(yield* mcp.runtimeStats).toEqual(active)
              yield* mcp.status()
              expect(yield* mcp.runtimeStats).toEqual({ ...active, local: 2 })
            }),
          { config: { mcp: { "stats-local": { type: "local", command: ["echo", "test"] } } } },
        ),
      ).pipe(Effect.provide(CrossSpawnSpawner.defaultLayer))
      expect(yield* mcp.runtimeStats).toEqual(active)
      expect(clientCreateCount).toBe(4)
      yield* Effect.promise(() => disposeInstance(directory))
      expect(yield* mcp.runtimeStats).toEqual(empty)
    }),
  {
    config: {
      mcp: {
        "stats-local": { type: "local", command: ["echo", "test"] },
        "stats-remote": { type: "remote", url: "http://localhost:9999/mcp", oauth: false },
        "stats-lazy": { type: "local", command: ["echo", "test"], startup: "lazy" },
        "stats-disabled": { type: "local", command: ["echo", "test"], enabled: false },
      },
    },
  },
)

it.instance(
  "startup:lazy with a seeded cache stays deferred and never creates a client",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const directory = yield* InstanceState.directory
        seedToolsCache("lazy-server", directory)

        const status = yield* mcp.status()
        expect(status["lazy-server"]?.status).toBe("deferred")

        // Evicting the disk cache mid-session must not hide the deferred tools.
        fs.unlinkSync(localCatalog("lazy-server", { type: "local", command: ["echo", "test"] }, directory).file)
        const tool = (yield* mcp.tools())["lazy-server_test_tool"]
        expect(tool?.execute).toBeDefined()

        // 没有 spawn：mock client 一个都没创建
        expect(clientCreateCount).toBe(0)
        const clients = yield* mcp.clients()
        expect(clients["lazy-server"]).toBeUndefined()
      }),
    ),
  {
    config: {
      mcp: {
        "lazy-server": { type: "local", command: ["echo", "test"], startup: "lazy" },
      },
    },
  },
)

it.instance(
  "startup:lazy falls back to eager when no tool cache exists",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        // 不 seed 缓存：deferred 会让工具表里彻底缺这组工具，必须当场连
        const status = yield* mcp.status()
        expect(status["lazy-nocache"]?.status).not.toBe("deferred")
        expect(clientCreateCount).toBeGreaterThan(0)
      }),
    ),
  {
    config: {
      mcp: {
        "lazy-nocache": { type: "local", command: ["echo", "test"], startup: "lazy" },
      },
    },
  },
)

it.instance(
  "a stale deferred tool cannot start a new instance after disposal",
  () =>
    MCP.Service.use((mcp) =>
      Effect.gen(function* () {
        seedToolsCache("lazy-stale", yield* InstanceState.directory)
        const tool = (yield* mcp.tools())["lazy-stale_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        const directory = yield* InstanceState.directory
        yield* Effect.promise(() => disposeInstance(directory))
        const options = {} as Parameters<typeof tool.execute>[1]
        const result = yield* Effect.promise(() => tool.execute!({}, options)).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(clientCreateCount).toBe(0)
      }),
    ),
  { config: { mcp: { "lazy-stale": { type: "local", command: ["echo", "test"], startup: "lazy", timeout: 500 } } } },
)

it.instance(
  "first call on a deferred server creates the client on demand",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        seedToolsCache("lazy-ondemand", yield* InstanceState.directory)
        const tool = (yield* mcp.tools())["lazy-ondemand_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return
        expect(clientCreateCount).toBe(0)

        // 调用触发按需连接，连接后执行真实调用体
        const options = {} as Parameters<typeof tool.execute>[1]
        const aborted = { ...options, abortSignal: AbortSignal.abort() }
        const result = yield* Effect.promise(() => tool.execute!({}, aborted)).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(clientCreateCount).toBe(0)
        const second = (yield* mcp.tools())["lazy-ondemand_test_tool"]
        if (!second?.execute) throw new Error("missing second catalog")
        yield* Effect.promise(() => Promise.all([tool.execute!({}, options), second.execute!({}, options)]))

        expect(clientCreateCount).toBe(1)
        expect((yield* mcp.status())["lazy-ondemand"]?.status).toBe("connected")
      }),
    ),
  {
    config: {
      mcp: {
        "lazy-ondemand": { type: "local", command: ["echo", "test"], startup: "lazy" },
      },
    },
  },
)

it.instance(
  "cached stub fails fast when the server errors",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        seedToolsCache("broken-server", yield* InstanceState.directory)
        connectShouldFail = true

        const tool = (yield* mcp.tools())["broken-server_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return

        const outcome = yield* Effect.exit(
          Effect.tryPromise({
            try: () => tool.execute!({}, {} as Parameters<typeof tool.execute>[1]),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
        )
        expect(Exit.isFailure(outcome)).toBe(true)
        if (Exit.isFailure(outcome)) {
          const failure = Cause.findErrorOption(outcome.cause)
          expect(Option.isSome(failure)).toBe(true)
          if (Option.isSome(failure)) expect(failure.value.message).toContain("read-only")
        }
      }),
    ),
  {
    config: {
      mcp: {
        "broken-server": { type: "local", command: ["echo", "test"], enabled: true },
      },
    },
  },
)

it.instance(
  "cached stub gives up after the server timeout",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        seedToolsCache("hung-server", yield* InstanceState.directory)
        connectShouldHang = true

        const tool = (yield* mcp.tools())["hung-server_test_tool"]
        expect(tool?.execute).toBeDefined()
        if (!tool?.execute) return

        const outcome = yield* Effect.exit(
          Effect.tryPromise({
            try: () => tool.execute!({}, {} as Parameters<typeof tool.execute>[1]),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
        )
        expect(Exit.isFailure(outcome)).toBe(true)
        if (Exit.isFailure(outcome)) {
          const failure = Cause.findErrorOption(outcome.cause)
          expect(Option.isSome(failure)).toBe(true)
          if (Option.isSome(failure)) expect(failure.value.message).toContain("read-only")
        }
      }),
    ),
  {
    config: {
      mcp: {
        "hung-server": { type: "local", command: ["echo", "test"], enabled: true, timeout: 800 },
      },
    },
  },
)

// ========================================================================
// Test: tool change notifications refresh the cache
// ========================================================================

it.instance(
  "tool change notifications refresh cached tool definitions",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "status-server"
        const serverState = getOrCreateClientState("status-server")

        yield* mcp.add("status-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const before = yield* mcp.tools()
        expect(Object.keys(before).some((key) => key.includes("test_tool"))).toBe(true)
        expect(serverState.listToolsCalls).toBe(1)

        serverState.tools = [
          { name: "next_tool", description: "next", inputSchema: { type: "object", properties: {} } },
        ]

        const handler = Array.from(serverState.notificationHandlers.values())[0]
        expect(handler).toBeDefined()
        yield* Effect.promise(() => handler?.())

        const after = yield* mcp.tools()
        expect(Object.keys(after).some((key) => key.includes("next_tool"))).toBe(true)
        expect(Object.keys(after).some((key) => key.includes("test_tool"))).toBe(false)
        expect(serverState.listToolsCalls).toBe(2)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: connect() / disconnect() lifecycle
// ========================================================================

it.instance(
  "disconnect sets status to disabled and removes client",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "disc-server"
        getOrCreateClientState("disc-server")

        yield* mcp.add("disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const statusBefore = yield* mcp.status()
        expect(statusBefore["disc-server"]?.status).toBe("connected")

        yield* mcp.disconnect("disc-server")

        const statusAfter = yield* mcp.status()
        expect(statusAfter["disc-server"]?.status).toBe("disabled")

        const tools = yield* mcp.tools()
        const serverTools = Object.keys(tools).filter((k) => k.startsWith("disc-server"))
        expect(serverTools.length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "disc-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "connect() after disconnect() re-establishes the server",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "reconn-server"
        const serverState = getOrCreateClientState("reconn-server")
        serverState.tools = [
          { name: "my_tool", description: "a tool", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("reconn-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("disabled")

        yield* mcp.connect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("connected")

        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("my_tool"))).toBe(true)
      }),
    ),
  {
    config: {
      mcp: {
        "reconn-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Test: add() closes existing client before replacing
// ========================================================================

it.instance(
  "add() closes the old client when replacing a server",
  // Don't put the server in config — add it dynamically so we control
  // exactly which client instance is "first" vs "second".
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "replace-server"
        const firstState = getOrCreateClientState("replace-server")

        yield* mcp.add("replace-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(firstState.closed).toBe(false)

        // Create new state for second client
        clientStates.delete("replace-server")
        const secondState = getOrCreateClientState("replace-server")

        // Re-add should close the first client
        yield* mcp.add("replace-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(firstState.closed).toBe(true)
        expect(secondState.closed).toBe(false)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: state init with mixed success/failure
// ========================================================================

it.instance(
  "init connects available servers even when one fails",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        // Set up good server
        const goodState = getOrCreateClientState("good-server")
        goodState.tools = [{ name: "good_tool", description: "works", inputSchema: { type: "object", properties: {} } }]

        // Set up bad server - will fail on listTools during create()
        const badState = getOrCreateClientState("bad-server")
        badState.listToolsShouldFail = true

        // Add good server first
        lastCreatedClientName = "good-server"
        yield* mcp.add("good-server", {
          type: "local",
          command: ["echo", "good"],
        })

        // Add bad server - should fail but not affect good server
        lastCreatedClientName = "bad-server"
        yield* mcp.add("bad-server", {
          type: "local",
          command: ["echo", "bad"],
        })

        const status = yield* mcp.status()
        expect(status["good-server"]?.status).toBe("connected")
        expect(status["bad-server"]?.status).toBe("failed")

        // Good server's tools should still be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("good_tool"))).toBe(true)
      }),
    ),
  {
    config: {
      mcp: {
        "good-server": {
          type: "local",
          command: ["echo", "good"],
        },
        "bad-server": {
          type: "local",
          command: ["echo", "bad"],
        },
      },
    },
  },
)

it.instance(
  "falls back when MCP output schema refs fail SDK tool discovery",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "stitch-like-server"
        const serverState = getOrCreateClientState("stitch-like-server")
        serverState.listToolsShouldFail = true
        serverState.listToolsError = "can't resolve reference #/$defs/ScreenInstance from id #"
        serverState.tools = [
          {
            name: "render_screen",
            description: "renders a screen",
            inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
            outputSchema: { type: "object", properties: { screen: { $ref: "#/$defs/ScreenInstance" } } },
          },
        ]

        const addResult = yield* mcp.add("stitch-like-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(statusName(addResult.status, "stitch-like-server")).toBe("connected")

        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((key) => key.includes("render_screen"))).toBe(true)
        expect(serverState.listToolsCalls).toBe(1)
        expect(serverState.requestCalls).toBe(1)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "does not fall back for non-schema MCP tool discovery errors",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "broken-server"
        const serverState = getOrCreateClientState("broken-server")
        serverState.listToolsShouldFail = true
        serverState.listToolsError = "transport closed"

        const addResult = yield* mcp.add("broken-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(statusName(addResult.status, "broken-server")).toBe("failed")
        expect(serverState.listToolsCalls).toBe(1)
        expect(serverState.requestCalls).toBe(0)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: disabled server via config
// ========================================================================

it.instance(
  "disabled server is marked as disabled without attempting connection",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const countBefore = clientCreateCount

        yield* mcp.add("disabled-server", {
          type: "local",
          command: ["echo", "test"],
          enabled: false,
        } as any)

        // No client should have been created
        expect(clientCreateCount).toBe(countBefore)

        const status = yield* mcp.status()
        expect(status["disabled-server"]?.status).toBe("disabled")
      }),
    ),
  {
    config: {
      mcp: {
        "disabled-server": {
          type: "local",
          command: ["echo", "test"],
          enabled: false,
        },
      },
    },
  },
)

// ========================================================================
// Test: prompts() and resources()
// ========================================================================

it.instance(
  "prompts() returns prompts from connected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-server"
        const serverState = getOrCreateClientState("prompt-server")
        serverState.prompts = [{ name: "my-prompt", description: "A test prompt" }]

        yield* mcp.add("prompt-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(1)
        const key = Object.keys(prompts)[0]
        expect(key).toContain("prompt-server")
        expect(key).toContain("my-prompt")
      }),
    ),
  {
    config: {
      mcp: {
        "prompt-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "resources() returns resources from connected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "resource-server"
        const serverState = getOrCreateClientState("resource-server")
        serverState.resources = [{ name: "my-resource", uri: "file:///test.txt", description: "A test resource" }]

        yield* mcp.add("resource-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const resources = yield* mcp.resources()
        expect(Object.keys(resources).length).toBe(1)
        const key = Object.keys(resources)[0]
        expect(key).toContain("resource-server")
        expect(key).toContain("my-resource")
      }),
    ),
  {
    config: {
      mcp: {
        "resource-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "prompts() skips disconnected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-disc-server"
        const serverState = getOrCreateClientState("prompt-disc-server")
        serverState.prompts = [{ name: "hidden-prompt", description: "Should not appear" }]

        yield* mcp.add("prompt-disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("prompt-disc-server")

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "prompt-disc-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Test: connect() on nonexistent server
// ========================================================================

it.instance(
  "connect() on nonexistent server does not throw",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        // Should not throw
        yield* mcp.connect("nonexistent")
        const status = yield* mcp.status()
        expect(status["nonexistent"]).toBeUndefined()
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: disconnect() on nonexistent server
// ========================================================================

it.instance(
  "disconnect() on nonexistent server does not throw",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        yield* mcp.disconnect("nonexistent")
        // Should complete without error
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: tools() with no MCP servers configured
// ========================================================================

it.instance(
  "tools() returns empty when no MCP servers are configured",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).length).toBe(0)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: connect failure during create()
// ========================================================================

it.instance(
  "server that fails to connect is marked as failed",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "fail-connect"
        getOrCreateClientState("fail-connect")
        connectShouldFail = true
        connectError = new Error("Connection refused")

        yield* mcp.add("fail-connect", {
          type: "local",
          command: ["echo", "test"],
        })

        const status = yield* mcp.status()
        expect(status["fail-connect"]?.status).toBe("failed")
        if (status["fail-connect"]?.status === "failed") {
          expect(status["fail-connect"].error).toContain("Connection refused")
        }

        // No tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "fail-connect": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Bug #5: McpOAuthCallback.cancelPending uses wrong key
// ========================================================================

it.live("McpOAuthCallback.cancelPending is keyed by mcpName but pendingAuths uses oauthState", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => McpOAuthCallback.waitForCallback("abc123hexstate", "my-mcp-server")),
    (callback) =>
      Effect.gen(function* () {
        McpOAuthCallback.cancelPending("my-mcp-server")

        const exit = yield* Effect.tryPromise({
          try: () => callback,
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for OAuth cancellation")),
          }),
          Effect.exit,
        )

        expect(Exit.isFailure(exit)).toBe(true)
      }),
    () => Effect.promise(() => McpOAuthCallback.stop()).pipe(Effect.ignore),
  ),
)

// ========================================================================
// Test: multiple tools from same server get correct name prefixes
// ========================================================================

it.instance(
  "tools() prefixes tool names with sanitized server name",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "my.special-server"
        const serverState = getOrCreateClientState("my.special-server")
        serverState.tools = [
          { name: "tool-a", description: "Tool A", inputSchema: { type: "object", properties: {} } },
          { name: "tool.b", description: "Tool B", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("my.special-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const tools = yield* mcp.tools()
        const keys = Object.keys(tools)

        // Server name dots should be replaced with underscores
        expect(keys.some((k) => k.startsWith("my_special-server_"))).toBe(true)
        // Tool name dots should be replaced with underscores
        expect(keys.some((k) => k.endsWith("tool_b"))).toBe(true)
        expect(keys.length).toBe(2)
      }),
    ),
  {
    config: {
      mcp: {
        "my.special-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Test: transport leak — local stdio timeout (#19168)
// ========================================================================

it.instance(
  "local stdio transport is closed when connect times out (no process leak)",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "hanging-server"
        getOrCreateClientState("hanging-server")
        connectShouldHang = true

        const addResult = yield* mcp.add("hanging-server", {
          type: "local",
          command: ["node", "fake.js"],
          timeout: 100,
        })

        const serverStatus = (addResult.status as any)["hanging-server"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        expect(serverStatus.error).toContain("timed out")
        // Transport must be closed to avoid orphaned child process
        expect(transportCloseCount).toBeGreaterThanOrEqual(1)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: transport leak — remote timeout (#19168)
// ========================================================================

it.instance(
  "remote transport is closed when connect times out",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "hanging-remote"
        getOrCreateClientState("hanging-remote")
        connectShouldHang = true

        const addResult = yield* mcp.add("hanging-remote", {
          type: "remote",
          url: "http://localhost:9999/mcp",
          timeout: 100,
          oauth: false,
        })

        const serverStatus = (addResult.status as any)["hanging-remote"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        // Transport must be closed to avoid leaked HTTP connections
        expect(transportCloseCount).toBeGreaterThanOrEqual(1)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: transport leak — failed remote transports not closed (#19168)
// ========================================================================

it.instance(
  "failed remote transport is closed before trying next transport",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "fail-remote"
        getOrCreateClientState("fail-remote")
        connectShouldFail = true
        connectError = new Error("Connection refused")

        const addResult = yield* mcp.add("fail-remote", {
          type: "remote",
          url: "http://localhost:9999/mcp",
          timeout: 5000,
          oauth: false,
        })

        const serverStatus = (addResult.status as any)["fail-remote"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        // Both StreamableHTTP and SSE transports should be closed
        expect(transportCloseCount).toBeGreaterThanOrEqual(2)
      }),
    ),
  { config: { mcp: {} } },
)
