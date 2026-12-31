/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { Global } from "@redcode-ai/core/global"
import { tmpdir } from "../../../fixture/fixture"
import { withTimeout } from "@/util/timeout"
import { ArgsProvider } from "../../../../src/cli/cmd/tui/context/args"
import { ExitProvider } from "../../../../src/cli/cmd/tui/context/exit"
import { KVProvider, useKV } from "../../../../src/cli/cmd/tui/context/kv"
import { ProjectProvider, useProject } from "../../../../src/cli/cmd/tui/context/project"
import { SDKProvider, useSDK, type EventSource } from "../../../../src/cli/cmd/tui/context/sdk"
import { SyncProvider, useSync } from "../../../../src/cli/cmd/tui/context/sync"
import type { GlobalEvent } from "@redcode-ai/sdk/v2"

export const worktree = "/tmp/redcode"
export const directory = `${worktree}/packages/redcode`

export async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

export function json(data: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  })
}

export function eventSource(): EventSource {
  return { subscribe: async () => () => {} }
}

export function createEventSource() {
  let fn: ((event: GlobalEvent) => void) | undefined

  return {
    source: {
      subscribe: async (handler: (event: GlobalEvent) => void) => {
        fn = handler
        return () => {
          if (fn === handler) fn = undefined
        }
      },
    } satisfies EventSource,
    emit(event: GlobalEvent) {
      if (!fn) throw new Error("event source not ready")
      fn(event)
    },
  }
}

export type FetchHandler = (url: URL) => Response | Promise<Response> | undefined

export function createFetch(override?: FetchHandler) {
  const session = [] as URL[]
  // 261113 Red 全量请求顺序：验证恢复类请求先于阻塞阶段落地。
  const urls = [] as URL[]
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    urls.push(url)
    if (url.pathname === "/session") session.push(url)

    const overridden = await override?.(url)
    if (overridden) return overridden

    switch (url.pathname) {
      case "/agent":
      case "/command":
      case "/experimental/workspace":
      case "/experimental/workspace/status":
      case "/formatter":
      case "/lsp":
      case "/permission":
      case "/question":
      case "/provider/quota":
        return json([])
      case "/config":
      case "/experimental/resource":
      case "/mcp":
      case "/provider/auth":
      case "/session/status":
        return json({})
      case "/config/providers":
        return json({ providers: {}, default: {} })
      case "/experimental/console":
        return json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      case "/path":
        return json({ home: "", state: "", config: "", worktree, directory })
      case "/project/current":
        return json({ id: "proj_test" })
      case "/provider":
        return json({ all: [], default: {}, connected: [] })
      case "/session":
        return json([])
      case "/vcs":
        return json({ branch: "main" })
    }

    throw new Error(`unexpected request: ${url.pathname}`)
  }) as typeof globalThis.fetch

  return { fetch, session, urls }
}

type Ctx = { kv: ReturnType<typeof useKV>; project: ReturnType<typeof useProject>; sync: ReturnType<typeof useSync> }

export async function mount(override?: FetchHandler, options?: { waitFor?: "complete" | "partial" | "none" }) {
  // Keep cleanup local even if rendering or waiting for bootstrap fails.
  await using resources = new AsyncDisposableStack()
  const tmp = resources.use(await tmpdir())
  const previous = Global.Path.state
  resources.defer(() => {
    Global.Path.state = previous
  })
  Global.Path.state = tmp.path
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  const calls = createFetch(override)
  const events = createEventSource()
  let sdk!: ReturnType<typeof useSDK>
  let sync!: ReturnType<typeof useSync>
  let project!: ReturnType<typeof useProject>
  let kv!: ReturnType<typeof useKV>
  const ready = Promise.withResolvers<void>()

  function Probe() {
    sdk = useSDK()
    const ctx: Ctx = { kv: useKV(), project: useProject(), sync: useSync() }
    onMount(() => {
      sync = ctx.sync
      project = ctx.project
      kv = ctx.kv
      ready.resolve()
    })
    return <box />
  }

  const fastBoot = process.env.REDCODE_FAST_BOOT
  if (options?.waitFor === "none") process.env.REDCODE_FAST_BOOT = "1"
  try {
    const rendered = await testRender(() => (
      <ArgsProvider>
        <ExitProvider>
          <KVProvider>
            <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
              <ProjectProvider>
                <SyncProvider>
                  <Probe />
                </SyncProvider>
              </ProjectProvider>
            </SDKProvider>
          </KVProvider>
        </ExitProvider>
      </ArgsProvider>
    ))
    resources.defer(() => rendered.renderer.destroy())
    await withTimeout(ready.promise, 2000, "sync provider did not mount")
  } finally {
    if (fastBoot === undefined) delete process.env.REDCODE_FAST_BOOT
    else process.env.REDCODE_FAST_BOOT = fastBoot
  }

  const waitFor = options?.waitFor ?? "complete"
  if (waitFor !== "none")
    await wait(() => (waitFor === "complete" ? sync.status === "complete" : sync.status !== "loading"))

  // Events can be batched. Let tests observe a rejected event after the SDK dispatched it.
  async function emit(event: GlobalEvent) {
    const delivered = Promise.withResolvers<void>()
    using listener = {
      [Symbol.dispose]: sdk.event.on("event", (e) => {
        if (e === event) delivered.resolve()
      }),
    }
    events.emit(event)
    await withTimeout(delivered.promise, 2000, "SDK did not dispatch the event")
  }

  const cleanup = resources.move()
  return {
    emit,
    kv,
    project,
    sync,
    session: calls.session,
    urls: calls.urls,
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}
