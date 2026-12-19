import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js"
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
      older: "加载更早消息",
      latest: "回到最新",
      you: "你",
      assistant: "RedSpace",
      retry: "重连",
      forget: "解除配对",
      send: "发送",
      stop: "中止",
      input: "继续这段会话…",
      hint: "未委托的审批仍在电脑处理。",
      approval: "待审批",
      approvalTitle: "允许读取源码片段？",
      workspace: "工作区",
      file: "文件",
      lines: "起始行 / 最多行数",
      impact: "仅将这段源码交给当前会话的模型。不会执行命令、修改文件或更改策略。",
      once: "仅允许这一次",
      reject: "拒绝",
      dismiss: "稍后",
      approvalFailed: "未能确认处理结果，请在电脑查看。不会自动重试。",
      approvalGone: "原审批已失效或已处理。文件或权限可能已变化，请在电脑核对。",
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
      older: "Load earlier messages",
      latest: "Back to latest",
      you: "You",
      assistant: "RedSpace",
      retry: "Reconnect",
      forget: "Forget pairing",
      send: "Send",
      stop: "Stop",
      input: "Continue this session…",
      hint: "Approvals not delegated here remain on the computer.",
      approval: "Approval",
      approvalTitle: "Allow a source excerpt read?",
      workspace: "Workspace",
      file: "File",
      lines: "Start / maximum lines",
      impact: "Only this excerpt goes to the current model. No command, file change or policy change.",
      once: "Allow once",
      reject: "Reject",
      dismiss: "Later",
      approvalFailed: "Result could not be confirmed. Check the computer. No automatic retry.",
      approvalGone: "This request expired or was handled. Check the computer for file or permission changes.",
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

type Approval = {
  id: string
  directory: string
  sessionID: string
  path: string
  line: number
  lines: number
  expiresAt: number
}

function parseApproval(input: unknown, directory: string, sessionID: string): Approval | undefined {
  if (!input || typeof input !== "object") return
  const item = input as Partial<Approval>
  if (
    item.directory !== directory ||
    item.sessionID !== sessionID ||
    typeof item.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(item.id) ||
    typeof item.path !== "string" ||
    item.path.length > 512 ||
    !Number.isSafeInteger(item.line) ||
    item.line! < 1 ||
    !Number.isSafeInteger(item.lines) ||
    item.lines! < 1 ||
    item.lines! > 200 ||
    !Number.isSafeInteger(item.expiresAt) ||
    item.expiresAt! <= Date.now()
  )
    return
  return item as Approval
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
  const [approval, setApproval] = createSignal<Approval>()
  const [approvalOpen, openApproval] = createSignal(false)
  const [approvalWriting, approvalBusy] = createSignal(false)
  const [approvalIssue, setApprovalIssue] = createSignal<string>()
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
  let statusRevision = 0
  const refresh = async () => {
    const revision = ++statusRevision
    try {
      const [session, statuses] = await Promise.all([
        client.session.get({ sessionID: id }, { signal: life.signal }),
        client.session.status({}, { signal: life.signal }),
      ])
      if (life.signal.aborted) return
      if (session.data?.title) setTitle(session.data.title)
      // A newer event, write or connection owns the session state now.
      if (!statuses.data || revision !== statusRevision) return
      const status = statuses.data[id]?.type
      setBusy(!!status && status !== "idle")
    } catch {}
  }
  const unsubscribe = source.listenGlobal(
    (event, directory) => {
      if (directory !== props.directory) return
      if (event.type !== "session.status" && event.type !== "session.idle" && event.type !== "session.error") return
      if (event.properties.sessionID !== id) return
      statusRevision++
      if (event.type === "session.error") setError(true)
      setBusy(event.type === "session.status" && event.properties.status.type !== "idle")
    },
    () => {
      setConnection("paired")
      void refresh()
    },
    () => {
      statusRevision++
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
    if (!following() || feed.newer) return
    const frame = requestAnimationFrame(() => {
      if (history) history.scrollTop = history.scrollHeight
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const [jumping, setJumping] = createSignal(false)
  async function older() {
    if (feed.loadingOlder || jumping()) return
    follow(false)
    const anchor = history.querySelector("article")
    const top = anchor?.getBoundingClientRect().top
    await feed.loadOlder()
    if (life.signal.aborted || jumping() || !anchor?.isConnected || top === undefined) return
    history.scrollTop += anchor.getBoundingClientRect().top - top
  }
  async function latest() {
    if (jumping()) return
    setJumping(true)
    try {
      if (feed.newer || feed.loadingOlder) await feed.loadLatest()
      if (life.signal.aborted) return
      follow(true)
      history.scrollTop = history.scrollHeight
    } catch {
      if (!life.signal.aborted) setError(true)
    } finally {
      setJumping(false)
    }
  }
  let approveJob: AbortController | undefined
  let approvalRevision = 0
  createEffect(() => {
    if (connection() !== "paired") {
      setApproval(undefined)
      openApproval(false)
      return
    }
    const check = new AbortController()
    approveJob = check
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      const revision = approvalRevision
      try {
        if (untrack(approvalWriting)) return
        const response = await fetch("/__mobile/approval", {
          signal: AbortSignal.any([check.signal, AbortSignal.timeout(5000)]),
        })
        if (check.signal.aborted) return
        if (response.status === 401) setConnection("revoked")
        if (!response.ok) throw new Error("Approval unavailable")
        const current = await response.json()
        if (check.signal.aborted || revision !== approvalRevision) return
        const next = parseApproval(current?.request, props.directory, id)
        const previous = approval()
        if (
          previous?.id === next?.id &&
          previous?.path === next?.path &&
          previous?.line === next?.line &&
          previous?.lines === next?.lines &&
          previous?.expiresAt === next?.expiresAt
        )
          return
        setApprovalIssue(previous ? copy.approvalGone : undefined)
        openApproval(false)
        setApproval(next)
      } catch {
        if (!check.signal.aborted && revision === approvalRevision) {
          setApproval(undefined)
          openApproval(false)
        }
      } finally {
        if (!check.signal.aborted) timer = setTimeout(tick, 2200)
      }
    }
    void tick()
    onCleanup(() => {
      check.abort()
      clearTimeout(timer)
      if (approveJob === check) approveJob = undefined
    })
  })
  async function decide(decision: "once" | "reject") {
    const current = approval()
    const signal = approveJob?.signal
    if (!current || approvalWriting() || connection() !== "paired" || !signal || Date.now() >= current.expiresAt) return
    // A poll started before this decision cannot put its card back afterwards.
    approvalRevision++
    approvalBusy(true)
    setApprovalIssue(undefined)
    try {
      const response = await fetch("/__mobile/approval", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: current.id, decision }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      if (response.status === 401) setConnection("revoked")
      if (!response.ok || (await response.json())?.ok !== true) throw new Error("Not confirmed")
    } catch {
      setApprovalIssue(copy.approvalFailed)
    } finally {
      setApproval(undefined)
      openApproval(false)
      approvalBusy(false)
    }
  }
  const indicator = () => (connection() === "paired" && busy() ? "generating" : connection())
  async function write(action: "prompt_async" | "abort", text?: string) {
    if (writing() || connection() !== "paired") return
    const revision = ++statusRevision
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
        void latest()
      }
      if (revision === statusRevision) {
        setBusy(action === "prompt_async")
        if (action === "prompt_async") void refresh()
      }
    } catch {
      if (!life.signal.aborted) {
        setError(true)
        if (revision === statusRevision) void refresh()
      }
    } finally {
      setWriting(false)
    }
  }
  return (
    <div class="mobile-shell" ref={host}>
      <header class="mobile-header">
        <div class="mobile-title">
          <h1 title={title() || copy.title}>{title() || copy.title}</h1>
          <span class="mobile-status" data-state={indicator()} role="status">
            <span class="mobile-island-dot" aria-hidden="true" />
            {copy[indicator()]}
          </span>
          <Show when={connection() === "offline" || connection() === "revoked"}>
            <button
              class="mobile-retry"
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
          <a href="/__mobile/forget">{copy.forget}</a>
        </div>
        <Show when={approval()}>
          <button class="mobile-approval-notice" type="button" onClick={() => openApproval(true)}>
            {copy.approval}
          </button>
        </Show>
      </header>
      <Show when={approvalOpen() && approval()} keyed>
        {(request) => (
          <ApprovalDialog
            request={request}
            busy={approvalWriting()}
            onClose={() => openApproval(false)}
            onDecision={(choice) => void decide(choice)}
          />
        )}
      </Show>
      <main
        class="mobile-thread"
        ref={history}
        onScroll={(event) => {
          const el = event.currentTarget
          follow(!feed.newer && el.scrollHeight - el.scrollTop - el.clientHeight < 64)
        }}
      >
        <Show when={feed.more}>
          <button
            type="button"
            class="mobile-history"
            data-action="older"
            disabled={feed.loadingOlder || jumping() || connection() !== "paired"}
            onClick={() => void older()}
          >
            {copy.older}
          </button>
        </Show>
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
        <Show when={feed.newer || !following()}>
          <button
            type="button"
            class="mobile-history"
            data-action="latest"
            disabled={jumping() || (feed.newer && connection() !== "paired")}
            onClick={() => void latest()}
          >
            {copy.latest}
          </button>
        </Show>
        <p class="mobile-note" role={approvalIssue() || error() || feed.lastError ? "alert" : "note"}>
          {approvalIssue() ?? (error() || feed.lastError ? copy.fail : copy.hint)}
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

function ApprovalDialog(props: {
  request: Approval
  busy: boolean
  onClose: () => void
  onDecision: (choice: "once" | "reject") => void
}) {
  let dialog!: HTMLDialogElement
  const [clock, setClock] = createSignal(Date.now())
  const remaining = () => Math.max(0, Math.ceil((props.request.expiresAt - clock()) / 1000))
  onMount(() => {
    dialog.showModal()
    const timer = setInterval(() => setClock(Date.now()), 500)
    onCleanup(() => clearInterval(timer))
  })
  return (
    <dialog
      ref={dialog}
      class="mobile-approval-sheet"
      aria-labelledby="approval-title"
      onCancel={(event) => {
        event.preventDefault()
        props.onClose()
      }}
    >
      <h2 id="approval-title">{copy.approvalTitle}</h2>
      <dl>
        <dt>{copy.workspace}</dt>
        <dd>
          <bdi>{props.request.directory}</bdi>
        </dd>
        <dt>{copy.file}</dt>
        <dd>
          <code>
            <bdi>{props.request.path}</bdi>
          </code>
        </dd>
        <dt>{copy.lines}</dt>
        <dd>
          {props.request.line} / {props.request.lines}
        </dd>
      </dl>
      <p>{copy.impact}</p>
      <div class="mobile-approval-actions">
        <button type="button" onClick={props.onClose}>
          {copy.dismiss}
        </button>
        <button type="button" disabled={props.busy || !remaining()} onClick={() => props.onDecision("reject")}>
          {copy.reject}
        </button>
        <button type="button" disabled={props.busy || !remaining()} onClick={() => props.onDecision("once")}>
          {copy.once}
        </button>
      </div>
      <small>{remaining()}s</small>
    </dialog>
  )
}

const root = document.getElementById("mobile")
const route = parseMobileRelayRoute(location.pathname)
if (root) render(() => (route ? <MobileRelay {...route} /> : <p class="mobile-note">{copy.invalid}</p>), root)
