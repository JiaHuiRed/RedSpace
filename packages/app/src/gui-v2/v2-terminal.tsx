// V2 的工程终端：一个 pty 会话 + ghostty-web 渲染，resize 走 HTTP，输入输出走 WebSocket。
// 不复用 V1 的 Terminal 组件，因为它绑在 V1 的 context 树上；这里只保留必要协议。
import { Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { FitAddon, Terminal as Term } from "ghostty-web"
import { terminalFontFamily } from "@/context/settings"
import { terminalWebSocketURL } from "@/utils/terminal-websocket-url"
import { workspaceAppearance } from "./workspace-settings-state"
import { watchTerminal } from "./project-services"
import { t } from "./strings"
import "./v2-terminal.css"

// Terminal text follows the same appearance settings as the rest of the shell:
// 13px is the V2 base, scaled by fontSize/14, and the family goes through the
// same terminalFontFamily() helper as the V1 terminal.
const TERMINAL_BASE_FONT_SIZE = 13
const terminalFontSize = () => Math.round(TERMINAL_BASE_FONT_SIZE * (workspaceAppearance().fontSize / 14) * 10) / 10
const terminalFont = () => terminalFontFamily(workspaceAppearance().terminalFont)

let ghostty:
  | Promise<{
      mod: typeof import("ghostty-web")
      runtime: Awaited<ReturnType<typeof import("ghostty-web").Ghostty.load>>
    }>
  | undefined
function loadGhostty() {
  if (ghostty) return ghostty
  ghostty = import("ghostty-web")
    .then(async (mod) => ({ mod, runtime: await mod.Ghostty.load() }))
    .catch((error) => {
      ghostty = undefined
      throw error
    })
  return ghostty
}

export function V2Terminal(props: {
  client: OpencodeClient
  directory: string
  serverUrl?: string
  hidden?: boolean
  focusOnOpen: boolean
  onHide?: () => void
  onClose: () => void
}) {
  const { client, directory } = props
  const services = watchTerminal(client, directory)
  onCleanup(services.dispose)
  const [ending, setEnding] = createSignal(false)
  createEffect(() => {
    if (props.hidden) setEnding(false)
  })
  const removePty = (ptyID: string) => client.pty.remove({ ptyID, directory }).catch(() => undefined)
  let container!: HTMLDivElement
  let term: Term | undefined
  let fit: FitAddon | undefined
  let socket: WebSocket | undefined
  let disposed = false
  let ptyID: string | undefined
  let cursor = 0
  let lastSize: { cols: number; rows: number } | undefined
  let sizeTimer: ReturnType<typeof setTimeout> | undefined

  const [phase, setPhase] = createSignal<"loading" | "ready" | "exited" | "error">("loading")
  const [error, setError] = createSignal<string>()

  function title() {
    if (phase() === "error") return t("terminal.failed")
    if (phase() === "exited") return t("terminal.exited")
    return t("terminal.title")
  }

  // 尺寸变化只在停下来 100 ms 后同步一次，避免拖动窗口时刷爆 pty 更新。
  function pushSize(cols: number, rows: number) {
    if (!ptyID || props.hidden || phase() !== "ready") return
    if (lastSize?.cols === cols && lastSize?.rows === rows) return
    lastSize = { cols, rows }
    void client.pty.update({ ptyID, directory: directory, size: { cols, rows } }).catch(() => {
      // 尺寸同步失败不影响继续输入；下一次 resize 会重试。
    })
  }

  function scheduleSize(cols: number, rows: number) {
    if (disposed || !ptyID || props.hidden || phase() !== "ready") return
    if (lastSize?.cols === cols && lastSize?.rows === rows) return
    if (!lastSize) return pushSize(cols, rows)
    if (sizeTimer !== undefined) return
    sizeTimer = setTimeout(() => {
      sizeTimer = undefined
      if (disposed || !term) return
      pushSize(term.cols, term.rows)
    }, 100)
  }

  async function connect(id: string) {
    const token = await client.pty
      .connectToken({ ptyID: id, directory: directory }, { throwOnError: false, headers: { "x-redcode-ticket": "1" } })
      .catch(() => undefined)
    if (disposed) return
    const url = terminalWebSocketURL({
      url: props.serverUrl || location.origin,
      id,
      directory,
      cursor,
      ticket: token?.data?.ticket,
    })
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"
    socket = ws
    ws.addEventListener("open", () => {
      if (disposed || !term) return
      setPhase("ready")
      pushSize(term.cols, term.rows)
    })
    ws.addEventListener("message", (event: MessageEvent) => {
      if (disposed || !term) return
      if (event.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(event.data)
        // 0 号字首是控制帧（光标位置），不是终端输出。
        if (bytes[0] === 0) {
          try {
            const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as { cursor?: unknown }
            if (typeof meta.cursor === "number" && Number.isSafeInteger(meta.cursor)) cursor = meta.cursor
          } catch {
            // 控制帧解析失败直接忽略，不影响输出。
          }
        }
        return
      }
      const data = typeof event.data === "string" ? event.data : ""
      if (!data) return
      cursor += data.length
      services.read(data)
      term.write(data)
    })
    ws.addEventListener("close", (event) => {
      if (disposed) return
      socket = undefined
      if (event.code === 1000 && event.reason === "pty exited") {
        setPhase("exited")
        return
      }
      setPhase("error")
      setError(t("terminal.disconnected"))
    })
  }

  async function start() {
    try {
      const { mod, runtime } = await loadGhostty()
      if (disposed) return
      const created = await client.pty.create(
        { directory: directory, cwd: directory, title: "V2" },
        { throwOnError: true },
      )
      const id = created.data?.id
      if (!id) throw new Error(t("terminal.failed"))
      if (disposed) {
        await removePty(id)
        return
      }
      ptyID = id

      const next = new mod.Terminal({
        cursorBlink: true,
        cursorStyle: "bar",
        fontSize: terminalFontSize(),
        fontFamily: terminalFont(),
        allowTransparency: false,
        convertEol: false,
        scrollback: 10_000,
        ghostty: runtime,
      })
      term = next
      const addon = new mod.FitAddon()
      fit = addon
      next.loadAddon(addon)
      next.open(container)
      addon.fit()
      if (!props.hidden) next.focus()

      next.onData((data) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(data)
      })
      next.onResize((size) => scheduleSize(size.cols, size.rows))
      addon.observeResize()

      await connect(id)
    } catch (cause) {
      if (disposed) return
      setPhase("error")
      setError(cause instanceof Error ? cause.message : t("terminal.failed"))
    }
  }

  createEffect(() => {
    if (props.hidden) return
    const frame = requestAnimationFrame(() => fit?.fit())
    onCleanup(() => cancelAnimationFrame(frame))
  })
  // Appearance changes arrive from the always-mounted settings rail, so apply
  // them to the live terminal instead of waiting for a reopen.
  createEffect(
    on(
      () => [workspaceAppearance().fontSize, workspaceAppearance().terminalFont] as const,
      () => {
        if (!term) return
        term.setOption("fontSize", terminalFontSize())
        term.setOption("fontFamily", terminalFont())
        const frame = requestAnimationFrame(() => fit?.fit())
        onCleanup(() => cancelAnimationFrame(frame))
      },
      { defer: true },
    ),
  )
  // Explicit reopening returns the PTY to keyboard use. Returning to Code
  // after navigation only reveals it; it should not take the new view's focus.
  createEffect(
    on(() => props.focusOnOpen, (opened) => {
      if (opened && !props.hidden) term?.focus()
    }),
  )

  onMount(() => {
    void start()
  })

  onCleanup(() => {
    disposed = true
    if (sizeTimer !== undefined) clearTimeout(sizeTimer)
    socket?.close(1000)
    socket = undefined
    fit?.dispose?.()
    term?.dispose()
    if (ptyID) void removePty(ptyID)
  })

  return (
    <section class="gui-v2-terminal" data-slot="terminal" hidden={props.hidden} aria-label={t("terminal.title")}>
      <header class="gui-v2-terminal-head">
        <span data-slot="terminal-state" data-phase={phase()}>
          {title()}
        </span>
        <span data-slot="terminal-directory" data-v2-tooltip={directory}>
          {directory}
        </span>
        <Show when={props.onHide && !ending()}>
          <button type="button" data-action="hide-terminal" onClick={props.onHide}>{t("compose.hide")}</button>
        </Show>
        <Show when={ending()}>
          <strong role="alert">{t("compose.endConfirm")}</strong>
          <button type="button" data-action="cancel-terminal-end" onClick={() => setEnding(false)}>{t("compose.cancel")}</button>
        </Show>
        <button type="button" data-action="close-terminal" data-confirm={ending() || undefined}
          onClick={() => ending() ? props.onClose() : setEnding(true)}>
          {t("compose.end")}
        </button>
      </header>
      <div class="gui-v2-terminal-body" ref={container} data-slot="terminal-screen" />
      <p class="gui-v2-terminal-error" data-slot="terminal-error" hidden={phase() !== "error"}>
        {error()}
      </p>
    </section>
  )
}
