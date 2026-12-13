/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { onCleanup } from "solid-js"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { sessionListCommand } from "@tui/component/dialog-session-list"
import { context as KVContext } from "@tui/context/kv"
import { context as LocalContext } from "@tui/context/local"
import { context as SyncContext } from "@tui/context/sync"
import { context as ThemeContext } from "@tui/context/theme"
import { sdkContext } from "@tui/context/sdk"
import { projectContext } from "@tui/context/project"
import { RouteProvider, useRoute, type Route } from "@tui/context/route"
import { TuiConfigProvider } from "@tui/context/tui-config"
import { internalTuiPlugins } from "@tui/plugin/internal"
import { TuiPluginRuntime } from "@tui/plugin/runtime"
import { DialogProvider, useDialog } from "@tui/ui/dialog"
import { ToastProvider } from "@tui/ui/toast"
import {
  OpencodeKeymapProvider,
  registerOpencodeKeymap,
  useBindings,
  useCommandSlashes,
  useOpencodeKeymap,
} from "@tui/keymap"
import { createTuiPluginApi } from "../../fixture/tui-plugin"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

function row(id: string, updated: number, companionID?: string, parentID?: string) {
  return { id, title: id, mode: companionID ? "chat" : "code", companionID, parentID, time: { created: 1, updated } }
}
const plugin = "internal:session-switcher"
const mixed = [
  row("Code-X", 2),
  row("Chat-A", 4, "A"),
  row("Chat-B", 6, "B"),
  row("child", 10, "A", "Chat-A"),
  row("Code-Y", 1),
  row("Code-Z", 8),
]
async function picker(route: Route, rows: ReturnType<typeof row>[], enabled = true) {
  const [data, setData] = createStore({ session: rows, session_status: {}, message: {}, part: {}, session_diff: {} })
  const reads: string[] = []
  const deletes: string[] = []
  const pins: string[] = []
  const sdk = {
    client: {
      session: {
        async messages(input: { sessionID: string }) {
          reads.push(input.sessionID)
          return {
            data: [
              {
                info: { role: "user", time: { created: 1 } },
                parts: [{ type: "text", text: "BODY-" + input.sessionID }],
              },
            ],
          }
        },
        async delete(input: { sessionID: string }) {
          deletes.push(input.sessionID)
          return {}
        },
      },
    },
  }
  const local = {
    companion: { label: (id: string) => id },
    session: { pinned: () => ["Chat-B", "Code-Y"], slots: () => ["Code-Y"], togglePin: (id: string) => pins.push(id) },
  }
  const sync = {
    data,
    session: { query: () => ({ scope: "global" }), get: (id: string) => data.session.find((s) => s.id === id) },
  }
  let dispatch!: (command: string) => void
  let current!: () => Route
  let slashes!: ReturnType<typeof useCommandSlashes>
  let init!: ReturnType<typeof TuiPluginRuntime.init>
  const config = createTuiResolvedConfig({
    plugin_enabled: Object.fromEntries(
      internalTuiPlugins({ diffViewer: true }).map((item) => [item.id, enabled && item.id === plugin]),
    ),
  })

  function Commands() {
    const dialog = useDialog()
    const router = useRoute()
    current = () => router.data
    slashes = useCommandSlashes()
    const keymap = useOpencodeKeymap()
    dispatch = (cmd) => keymap.dispatchCommand(cmd)
    const api = createTuiPluginApi({ keymap, renderer: useRenderer() })
    init = TuiPluginRuntime.init({ api, config })
    useBindings(() => ({
      commands: [{ namespace: "palette", ...sessionListCommand(dialog, data.session.length > 0) }],
    }))
    return <box />
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <TuiConfigProvider config={config}>
          <ThemeContext.Provider value={{ theme: createTuiPluginApi().theme.current } as never}>
            <ToastProvider>
              <sdkContext.Provider value={sdk as never}>
                <SyncContext.Provider value={sync as never}>
                  <RouteProvider initialRoute={route}>
                    <projectContext.Provider value={{} as never}>
                      <LocalContext.Provider value={local as never}>
                        <KVContext.Provider value={{ get: () => false } as never}>
                          <DialogProvider>
                            <Commands />
                          </DialogProvider>
                        </KVContext.Provider>
                      </LocalContext.Provider>
                    </projectContext.Provider>
                  </RouteProvider>
                </SyncContext.Provider>
              </sdkContext.Provider>
            </ToastProvider>
          </ThemeContext.Provider>
        </TuiConfigProvider>
      </OpencodeKeymapProvider>
    )
  }
  const app = await testRender(() => <Harness />, { width: 140, height: 40, kittyKeyboard: true })
  await init
  const paint = async () => {
    await app.renderOnce()
    return app.captureCharFrame()
  }
  dispatch("session.list")
  await paint()
  return {
    app,
    paint,
    reads,
    dispatch,
    current,
    setData,
    pins,
    deletes,
    slashes,
    async [Symbol.asyncDispose]() {
      await TuiPluginRuntime.dispose()
      app.renderer.destroy()
    },
  }
}

for (const enabled of [false, true]) {
  test(`session.list with preview ${enabled} filters global sync by the current companion`, async () => {
    await using p = await picker({ type: "session", sessionID: "Chat-A" }, mixed, enabled)
    const frame = await p.paint()
    expect(
      p
        .slashes()
        .filter((item) => item.display === "/sessions")
        .map((item) => item.aliases),
    ).toEqual([["/resume", "/continue"]])
    expect(frame).toContain("Chat-A")
    expect(frame).not.toContain("Chat-B")
    expect(frame).not.toContain("Code-X")
    expect(frame).not.toContain("child")
    expect(p.reads).toEqual(enabled ? ["Chat-A"] : [])
    p.dispatch("dialog.select.submit")
    expect(p.current()).toMatchObject({ type: "session", sessionID: "Chat-A" })
  })

  test(`session.list with preview ${enabled} accepts late arrivals and preserves focus, pins and delete confirmation`, async () => {
    await using p = await picker({ type: "home" }, [], enabled)
    p.setData("session", mixed)
    const frame = await p.paint()
    expect(frame).not.toContain("Chat-")
    expect(frame.indexOf("Code-Y")).toBeLessThan(frame.indexOf("Code-Z"))
    expect(frame.indexOf("Code-Z")).toBeLessThan(frame.indexOf("Code-X"))
    p.dispatch("dialog.select.next")
    p.dispatch("session.pin.toggle")
    expect(p.pins).toEqual(["Code-Z"])
    p.setData("session", [row("Code-X", 12), row("Code-Z", 8), row("Code-N", 21)])
    const later = await p.paint()
    expect(later).toContain("Code-N")
    expect(later.indexOf("Code-Z")).toBeLessThan(later.indexOf("Code-X"))
    p.dispatch("session.delete")
    expect(p.deletes).toEqual([])
    expect(await p.paint()).toContain("确认删除")
    p.dispatch("session.delete")
    expect(p.deletes).toEqual(["Code-Z"])
  })
}

test("preview follows the selected row, never reads while ownership is unresolved, and forgets on close", async () => {
  await using p = await picker({ type: "session", sessionID: "Chat-B" }, [row("Code-X", 12)])
  expect(p.reads).toEqual([])
  p.setData("session", mixed)
  await p.paint()
  expect(await p.paint()).toContain("BODY-Chat-B")
  expect(p.reads).toEqual(["Chat-B"])
  p.app.mockInput.pressEscape()
  await p.paint()
  await TuiPluginRuntime.deactivatePlugin(plugin)
  p.dispatch("session.list")
  expect(await p.paint()).not.toContain("BODY-")
  expect(p.reads).toEqual(["Chat-B"])
  p.app.mockInput.pressEscape()
  await p.paint()
  await TuiPluginRuntime.activatePlugin(plugin)
  p.dispatch("session.list")
  await p.paint()
  expect(await p.paint()).toContain("BODY-Chat-B")
  expect(p.reads).toEqual(["Chat-B", "Chat-B"])
})
