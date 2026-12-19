import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { createSessionFeed } from "./gui-v2/session-feed"
import { createEventSource } from "./gui-v2/session-event-source"
import "./mobile-relay.css"

const zh = navigator.language.startsWith("zh")
const copy = zh
  ? {
      paired: "已配对",
      offline: "已断线",
      waiting: "正在连接",
      generating: "生成中",
      revoked: "已撤销",
      title: "接力会话",
      local: "局域网 · 仅当前会话",
      empty: "这里还没有消息。",
      you: "你",
      assistant: "RedSpace",
      retry: "重连",
      forget: "解除配对",
      send: "发送",
      stop: "中止",
      input: "继续这段会话…",
      hint: "权限审批请到电脑处理。",
      fail: "请求未完成，请检查连接或回到电脑。",
      invalid: "请从 Android 配对页打开会话。",
    }
  : {
      paired: "Paired",
      offline: "Disconnected",
      waiting: "Connecting",
      generating: "Generating",
      revoked: "Revoked",
      title: "Relay session",
      local: "LAN · this session only",
      empty: "No messages yet.",
      you: "You",
      assistant: "RedSpace",
      retry: "Reconnect",
      forget: "Forget pairing",
      send: "Send",
      stop: "Stop",
      input: "Continue this session…",
      hint: "Review approvals on the computer.",
      fail: "Request failed. Check the connection or return to the computer.",
      invalid: "Open a session from Android pairing.",
    }

export function parseMobileRelayRoute(path: string) {
  const match = /^\/([A-Za-z0-9_-]{1,10923})\/session\/(ses_[A-Za-z0-9_-]{1,128})$/.exec(path)
  if (!match) return
  try {
    const bytes = Uint8Array.from(atob(match[1]!.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0))
    if (bytes.length > 8192) return
    const directory = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (!directory.trim() || directory.includes("\0")) return
    return { directory, sessionID: match[2]! }
  } catch {
    return undefined
  }
}

export function MobileRelay(props: { directory: string; sessionID: string }) {
  const [connection, setConnection] = createSignal<"waiting" | "paired" | "offline" | "revoked">("waiting")
  const [generation, reconnect] = createSignal(0)
  const [draft, setDraft] = createSignal("")
  const [title, setTitle] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [writing, setWriting] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [following, follow] = createSignal(true)
  let host!: HTMLDivElement
  let history!: HTMLElement
  onMount(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    let resizeFrame: number | undefined
    const resize = () => {
      // Android gives the WebView an already-inset size; a browser that overlays
      // its keyboard can instead shrink only the visual viewport.
      const pinTail = following()
      if (Math.abs(viewport.scale - 1) < 0.02)
        host.style.setProperty("--relay-height", Math.min(window.innerHeight, viewport.height) + "px")
      else host.style.removeProperty("--relay-height")
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      if (pinTail)
        resizeFrame = requestAnimationFrame(() => {
          if (history) history.scrollTop = history.scrollHeight
        })
    }
    viewport.addEventListener("resize", resize)
    window.addEventListener("resize", resize)
    resize()
    onCleanup(() => {
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      viewport.removeEventListener("resize", resize)
      window.removeEventListener("resize", resize)
    })
  })
  const life = new AbortController()
  const id = props.sessionID
  const client = createOpencodeClient({
    baseUrl: location.origin,
    fetch: Object.assign(async (request: Parameters<typeof fetch>[0]) => {
      const response = await fetch(request)
      if (response.status === 401) setConnection("revoked")
      return response
    }, globalThis.fetch),
  })
  const source = createEventSource(client, generation)
  const feed = createSessionFeed(client, props.directory, id, { source, following })
  const refresh = async () => {
    try {
      const [session, statuses] = await Promise.all([
        client.session.get({ sessionID: id }, { signal: life.signal }),
        client.session.status({}, { signal: life.signal }),
      ])
      if (life.signal.aborted) return
      if (session.data?.title) setTitle(session.data.title)
      const status = statuses.data?.[id]?.type
      setBusy(!!status && status !== "idle")
    } catch {}
  }
  const unsubscribe = source.listenGlobal(
    (event, directory) => {
      if (directory !== props.directory) return
      if (event.type === "session.status" && event.properties.sessionID === id)
        setBusy(event.properties.status.type !== "idle")
      if (event.type === "session.idle" && event.properties.sessionID === id) setBusy(false)
      if (event.type === "session.error" && event.properties.sessionID === id) {
        setError(true)
        setBusy(false)
      }
    },
    () => {
      setConnection("paired")
      void refresh()
    },
    () => {
      if (connection() !== "revoked") setConnection("offline")
    },
  )
  onCleanup(() => {
    life.abort()
    unsubscribe()
  })
  createEffect(() => {
    const rows = feed.rows
    rows.at(-1)?.parts.forEach((part) => {
      if (part.type === "text") void part.text.length
    })
    if (!following()) return
    const frame = requestAnimationFrame(() => {
      if (history) history.scrollTop = history.scrollHeight
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const indicator = () => (connection() === "paired" && busy() ? "generating" : connection())
  async function write(action: "prompt_async" | "abort", text?: string) {
    if (writing() || connection() !== "paired") return
    setWriting(true)
    setError(false)
    try {
      const response = await fetch("/session/" + id + "/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(text === undefined ? {} : { parts: [{ type: "text", text }] }),
        signal: life.signal,
      })
      if (response.status === 401) setConnection("revoked")
      if (!response.ok) throw new Error("Request rejected")
      if (action === "prompt_async") {
        if (draft().trim() === text) setDraft("")
        follow(true)
        if (history) history.scrollTop = history.scrollHeight
        setBusy(true)
        void refresh()
      } else {
        setBusy(false)
      }
    } catch {
      if (!life.signal.aborted) setError(true)
    } finally {
      setWriting(false)
    }
  }
  return (
    <div class="mobile-shell" ref={host}>
      <header class="mobile-header">
        <div class="mobile-island" data-state={indicator()} role="status">
          <span class="mobile-island-dot" aria-hidden="true" />
          <strong>RedSpace</strong>
          <span>{copy[indicator()]}</span>
          <Show when={connection() === "offline" || connection() === "revoked"}>
            <button
              type="button"
              onClick={() => {
                setConnection("waiting")
                reconnect((n) => n + 1)
                feed.retry()
              }}
            >
              {copy.retry}
            </button>
          </Show>
        </div>
        <div class="mobile-title">
          <div>
            <p>{copy.local}</p>
            <h1>{title() || copy.title}</h1>
          </div>
          <a href="/__mobile/forget">{copy.forget}</a>
        </div>
      </header>
      <main
        class="mobile-thread"
        ref={history}
        onScroll={(event) => {
          const el = event.currentTarget
          follow(el.scrollHeight - el.scrollTop - el.clientHeight < 64)
        }}
      >
        <Show
          when={feed.rows.length}
          fallback={<p class="mobile-note">{connection() === "waiting" ? copy.waiting : copy.empty}</p>}
        >
          <For each={feed.rows}>
            {(row) => {
              const text = () =>
                row.parts.flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []))
              return (
                <Show when={text().length}>
                  <article class="mobile-message" data-role={row.info.role}>
                    <span>{row.info.role === "user" ? copy.you : copy.assistant}</span>
                    <For each={text()}>{(body) => <p>{body}</p>}</For>
                  </article>
                </Show>
              )
            }}
          </For>
        </Show>
      </main>
      <footer class="mobile-footer">
        <p class="mobile-note" role={error() || feed.lastError ? "alert" : "note"}>
          {error() || feed.lastError ? copy.fail : copy.hint}
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const text = draft().trim()
            if (text && !busy()) void write("prompt_async", text)
          }}
        >
          <textarea
            rows={2}
            maxlength={16_000}
            aria-label={copy.input}
            placeholder={copy.input}
            value={draft()}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
          <Show
            when={busy()}
            fallback={
              <button
                data-action="send"
                type="submit"
                disabled={writing() || !draft().trim() || connection() !== "paired"}
              >
                {copy.send}
              </button>
            }
          >
            <button
              data-action="abort"
              type="button"
              disabled={writing() || connection() !== "paired"}
              onClick={() => void write("abort")}
            >
              {copy.stop}
            </button>
          </Show>
        </form>
      </footer>
    </div>
  )
}

const root = document.getElementById("mobile")
const route = parseMobileRelayRoute(location.pathname)
if (root) render(() => (route ? <MobileRelay {...route} /> : <p class="mobile-note">{copy.invalid}</p>), root)
