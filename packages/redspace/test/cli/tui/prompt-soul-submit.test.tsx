/** @jsxImportSource @opentui/solid */
import { RGBA, SyntaxStyle } from "@opentui/core"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createRoot, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Prompt, type PromptRef } from "../../../src/cli/cmd/tui/component/prompt"
import { PromptHistoryProvider } from "../../../src/cli/cmd/tui/component/prompt/history"
import { PromptStashProvider } from "../../../src/cli/cmd/tui/component/prompt/stash"
import { FrecencyProvider } from "../../../src/cli/cmd/tui/component/prompt/frecency"
import { context as LocalContext, primaryAgents } from "../../../src/cli/cmd/tui/context/local"
import { ArgsProvider } from "../../../src/cli/cmd/tui/context/args"
import { SDKProvider } from "../../../src/cli/cmd/tui/context/sdk"
import { EditorContextProvider } from "../../../src/cli/cmd/tui/context/editor"
import { RouteProvider } from "../../../src/cli/cmd/tui/context/route"
import { ProjectProvider } from "../../../src/cli/cmd/tui/context/project"
import { context as SyncContext } from "../../../src/cli/cmd/tui/context/sync"
import { context as KVContext } from "../../../src/cli/cmd/tui/context/kv"
import { ExitProvider } from "../../../src/cli/cmd/tui/context/exit"
import { context as ThemeContext } from "../../../src/cli/cmd/tui/context/theme"
import { TuiConfigProvider } from "../../../src/cli/cmd/tui/context/tui-config"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/cli/cmd/tui/keymap"
import { DialogProvider } from "../../../src/cli/cmd/tui/ui/dialog"
import { ToastProvider } from "../../../src/cli/cmd/tui/ui/toast"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const background = RGBA.fromHex("#16161e")
const theme = {
  text: RGBA.fromHex("#e6e6e6"), textMuted: RGBA.fromHex("#8a8a8a"), primary: RGBA.fromHex("#7aa2f7"),
  secondary: RGBA.fromHex("#bb9af7"), accent: RGBA.fromHex("#7aa2f7"), success: RGBA.fromHex("#9ece6a"),
  warning: RGBA.fromHex("#e0af68"), error: RGBA.fromHex("#f7768e"), info: RGBA.fromHex("#7dcfff"), background,
  backgroundPanel: RGBA.fromHex("#1a1b26"), backgroundElement: RGBA.fromHex("#1a1b26"),
  border: RGBA.fromHex("#8a8a8a"), _hasSelectedListItemText: true, selectedListItemText: background,
}

const agents = [
  ...["plan", "auto", "redmind", "custom"].map((name) => ({ name, mode: "primary" as const })),
  { name: "explore", mode: "subagent" as const },
]

test("only companion roots limit primary selection and keyboard cycling, preserving Code picks", () => {
  createRoot((dispose) => {
    const [route, update] = createStore({ type: "session" as const, sessionID: "code" })
    const selection = primaryAgents(
      () => agents,
      route,
      (id) => ({
        mode: id === "code" ? "code" : "chat",
        companionID: id === "legacy" ? undefined : "mira",
        parentID: id === "child" ? "root" : undefined,
      }),
      (name) => { throw new Error(name) },
    )
    selection.set("auto")
    update("sessionID", "root")
    expect(selection.current()?.name).toBe("redmind")
    update("sessionID", "code")
    selection.set("custom")
    update("sessionID", "root")
    expect(selection.list().map((x) => x.name)).toEqual(["auto", "redmind"])
    expect(selection.current()?.name).toBe("redmind")
    selection.move(1)
    expect(selection.current()?.name).toBe("auto")
    selection.move(-1)
    expect(selection.current()?.name).toBe("redmind")
    for (const id of ["child", "legacy", "code"]) {
      update("sessionID", id)
      expect(selection.list().map((x) => x.name)).toEqual(["plan", "auto", "redmind", "custom"])
      expect(selection.current()?.name).toBe("custom")
    }
    dispose()
  })
})

async function mountPrompt(companionID?: string, previous?: string) {
  const requests: { pathname: string; body: Record<string, unknown> }[] = []
  const saved: { key: string; value: unknown }[] = []
  let ref: PromptRef | undefined
  const sessionID = previous ? "ses_previous" : undefined
  const route = sessionID ? { type: "session" as const, sessionID } : { type: "home" as const, companionID }
  const local = {
    model: {
      current: () => ({ providerID: "test", modelID: "model" }),
      parsed: () => ({ provider: "Test", model: "Model", reasoning: false }),
      variant: { current: () => undefined, list: () => [] },
    },
    displayName: { user: "User", agent: "RedMind" },
  }
  const sync = {
    path: { directory: process.cwd(), worktree: process.cwd() },
    data: {
      provider: [], provider_default: {},
      agent: [{ name: "redmind", displayName: "RedMind", mode: "primary" }], command: [], session: [],
      session_status: {}, mcp_resource: {}, config: { username: "User", experimental: {} },
      message: { ses_previous: [{ id: "msg_previous", role: "user", agent: previous }] },
      part: { msg_previous: [{ type: "text", text: "previous" }] },
    },
    session: { get: () => sessionID ? { mode: "chat" as const, companionID } : undefined },
  }
  const kv = {
    get: (_key: string, fallback?: unknown) => fallback,
    set: (key: string, value: unknown) => saved.push({ key, value }),
  }
  const config = createTuiResolvedConfig()
  const fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const pathname = new URL(request.url).pathname
      if (request.method === "POST") requests.push({ pathname, body: await request.json() })
      if (pathname === "/session")
        return Response.json({
          id: "ses_companion_prompt", soul: companionID, mode: companionID ? "chat" : "code", companionID,
        })
      return Response.json({})
    },
    { preconnect: () => {} },
  )

  function OpenPrompt() {
    return <Prompt sessionID={sessionID} ref={(value) => (ref = value)} />
  }

  function Harness() {
    const selection = primaryAgents(() => agents, route, sync.session.get, (name) => { throw new Error(name) })
    selection.set(previous ? "auto" : companionID ? "plan" : "redmind")
    const agent = { ...selection, label: (name: string) => name, color: () => theme.primary }
    const renderer = useRenderer()
    const syntax = SyntaxStyle.fromTheme([], renderer.nativeScene)
    const keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <TuiConfigProvider config={config}>
          <SDKProvider url="http://127.0.0.1" fetch={fetch} events={{ subscribe: async () => () => {} }}>
            <ArgsProvider>
              <RouteProvider initialRoute={route}>
                <ProjectProvider>
                  <EditorContextProvider>
                    <SyncContext.Provider value={sync as never}>
                      <LocalContext.Provider value={{ ...local, agent } as never}>
                        <KVContext.Provider value={kv as never}>
                          <ThemeContext.Provider value={{ theme, syntax: () => syntax } as never}>
                            <ExitProvider>
                              <PromptHistoryProvider>
                                <PromptStashProvider>
                                  <ToastProvider>
                                    <DialogProvider>
                                      <FrecencyProvider>
                                        <OpenPrompt />
                                      </FrecencyProvider>
                                    </DialogProvider>
                                  </ToastProvider>
                                </PromptStashProvider>
                              </PromptHistoryProvider>
                            </ExitProvider>
                          </ThemeContext.Provider>
                        </KVContext.Provider>
                      </LocalContext.Provider>
                    </SyncContext.Provider>
                  </EditorContextProvider>
                </ProjectProvider>
              </RouteProvider>
            </ArgsProvider>
          </SDKProvider>
        </TuiConfigProvider>
      </OpencodeKeymapProvider>
    )
  }
  const app = await testRender(() => <Harness />, { width: 100, height: 30, kittyKeyboard: true })
  const paint = async () => {
    await app.renderOnce()
    return app.captureCharFrame()
  }
  await paint()
  if (!ref) throw new Error("Prompt ref was not mounted")
  return { app, ref, requests, saved }
}

test("Code sends the chosen model and lets the workspace supply the identity", async () => {
  const prompt = await mountPrompt()
  try {
    prompt.ref.set({ input: "Hello", parts: [] })
    expect(await prompt.ref.submit()).toBe(true)
    expect(prompt.requests[0]?.body).toEqual({ agent: "redmind", model: { providerID: "test", id: "model" } })
    expect(prompt.requests[1]?.pathname).toContain("/prompt_async")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("Chat creates an explicitly bound session before sending its first message", async () => {
  const prompt = await mountPrompt("mira")
  try {
    prompt.ref.set({ input: "Hello again", parts: [] })
    expect(await prompt.ref.submit()).toBe(true)
    expect(prompt.requests[0]).toEqual({
      pathname: "/session",
      body: { agent: "redmind", mode: "chat", companionID: "mira", model: { providerID: "test", id: "model" } },
    })
    expect(prompt.requests[1]?.pathname).toBe("/session/ses_companion_prompt/prompt_async")
    expect(prompt.saved.some((item) => item.key === "tui.lastSoul")).toBe(false)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("restoring a Plan Chat overrides stale Auto for the next request", async () => {
  const prompt = await mountPrompt("mira", "plan")
  try {
    prompt.ref.set({ input: "Continue", parts: [] })
    expect(await prompt.ref.submit()).toBe(true)
    expect(prompt.requests[0]?.pathname).toBe("/session/ses_previous/prompt_async")
    expect(prompt.requests[0]?.body.agent).toBe("redmind")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("an introduction explicitly returns a shell composer to a normal Chat message", async () => {
  const prompt = await mountPrompt("mira")
  try {
    prompt.ref.set({ input: "echo unfinished", parts: [], mode: "shell" })
    prompt.ref.set({ input: "我们先认识一下吧。", parts: [], mode: "normal" })
    expect(await prompt.ref.submit()).toBe(true)
    expect(prompt.requests[1]?.pathname).toBe("/session/ses_companion_prompt/prompt_async")
    expect(prompt.requests.some((request) => request.pathname.endsWith("/shell"))).toBe(false)
  } finally {
    prompt.app.renderer.destroy()
  }
})
