import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@redcode-ai/ui/icon"
import { isImeKey } from "@redcode-ai/ui/hooks"
import {
  localPage,
  pageKey,
  type BrowserCommand,
  type BrowserScope,
  type BrowserState,
  type ProjectBrowser,
} from "@redcode-ai/core/project-browser"
import { WebQaAnnotation, type WebQaNote } from "./webqa-annotation"
import { guiV2Locale } from "./strings"
import { matchesWorkspaceShortcut, paletteKey } from "./workspace-shortcuts"
import "./project-browser.css"

const zh = guiV2Locale === "zh"
const labels = zh
  ? {
      title: "网页预览",
      back: "后退",
      next: "前进",
      reload: "刷新",
      stop: "停止加载",
      pop: "独立窗口",
      dock: "放回右栏",
      address: "输入本机地址，如 localhost:5173",
      open: "打开",
      html: "单文件 HTML",
      close: "关闭并释放网页",
      services: "项目地址",
      empty: "打开本地项目",
      intro: "在项目终端启动开发服务，或粘贴本机地址。",
      help: "可直接操作网页，右键点选元素就能告诉伙伴要改哪里。",
      ready: "可直接操作",
      shared: "已允许 WebQA",
      busy: "WebQA 正在操作",
      share: "允许 WebQA",
      take: "我来接管",
      invalid: "只能打开本机开发服务，请检查地址和端口。",
      failed: "页面加载失败，请确认服务已启动。",
      retry: "重试",
      offline: "桌面预览连接失败，请重新打开。",
      note: "元素信息已加入草稿",
      pending: "暂时无法加入草稿，请稍后重试。",
      capture: "暂时无法定格，请等页面加载完成。",
      separate: "当前页面已在独立窗口打开",
      fit: "自适应",
      mobile: "手机",
      desktop: "桌面",
      allowHint: "允许本会话在后台读写这一页，包括登录后的内容。切换会话或收起预览后仍可操作。",
      takeHint: "接管后 WebQA 停止操作。只想收起预览，点侧栏的「网页预览」。",
    }
  : {
      title: "Web preview",
      back: "Back",
      next: "Forward",
      reload: "Reload",
      stop: "Stop loading",
      pop: "Pop out",
      dock: "Dock",
      address: "Local address, e.g. localhost:5173",
      open: "Open",
      html: "HTML file",
      close: "Close and discard page",
      services: "Project addresses",
      empty: "Open a local project",
      intro: "Start a development server in the terminal or enter its address.",
      help: "Interact with the page or right-click an element to describe it to your partner.",
      ready: "Manual",
      shared: "Shared with WebQA",
      busy: "WebQA in control",
      share: "Allow WebQA",
      take: "Take over",
      invalid: "Use the address of a local development server.",
      failed: "Could not load the page. Check the server.",
      retry: "Retry",
      offline: "Desktop preview is unavailable. Reopen the preview.",
      note: "Element added to draft",
      pending: "Could not add to draft yet.",
      capture: "Wait for the page to load before capturing.",
      separate: "This page is open in its own window.",
      fit: "Fit",
      mobile: "Mobile",
      desktop: "Desktop",
      allowHint:
        "Allow WebQA in this session to read and control this page, including signed-in content, even when you switch sessions or hide the preview.",
      takeHint: "Take over to stop WebQA. To hide the preview and keep WebQA running, toggle Web preview in the sidebar.",
    }

export function createProjectBrowser(
  api: () => ProjectBrowser | undefined,
  scope: () => BrowserScope | undefined,
  reveal: () => void,
  add: (text: string) => boolean,
) {
  const [state, setState] = createSignal<BrowserState>()
  const [notice, setNotice] = createSignal("")
  const [connected, setConnected] = createSignal(false)
  const key = createMemo(() => {
    const target = scope()
    return target && pageKey(target)
  })
  let channel: { bridge: ProjectBrowser; id: string } | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  function message(value: string) {
    clearTimeout(expiry)
    setNotice(value)
    expiry = setTimeout(() => setNotice(""), 4000)
  }
  async function send(command: BrowserCommand) {
    const current = channel
    if (!current) return
    try {
      const frame = await current.bridge.send(current.id, command)
      if (channel === current) return frame
    } catch {
      if (channel === current) message(command.action === "navigate" ? labels.failed : labels.offline)
    }
  }
  createEffect(() => {
    const bridge = api()
    const identity = key()
    setState(undefined)
    setNotice("")
    setConnected(false)
    if (!bridge || !identity) return
    const [directory, sessionID] = JSON.parse(identity) as [string, string]
    const id = crypto.randomUUID()
    channel = { bridge, id }
    const off = bridge.listen((event) => {
      if (event.binding !== id || channel?.id !== id) return
      setState(event.state)
      if (event.reveal) reveal()
      if (event.note) message(add(event.note) ? labels.note : labels.pending)
    })
    setConnected(true)
    void send({ action: "bind", scope: { directory, sessionID } })
    onCleanup(() => {
      off()
      clearTimeout(expiry)
      void bridge.send(id, { action: "unbind" }).catch(() => {})
      channel = undefined
    })
  })
  return { connected, state, send, notice, message }
}

type Controller = ReturnType<typeof createProjectBrowser>

function PageSurface(props: { controller: Controller; hidden: boolean }) {
  let surface!: HTMLDivElement
  const c = props.controller
  // Resolve JSX accessors under this component's owner, never in a native resize callback.
  const hidden = createMemo(() => props.hidden)
  onMount(() => {
    let last = ""
    let frame = 0
    // Native children paint above DOM dialogs. Only observe structure while a page is visible.
    const measure = () => {
      frame = 0
      const { x, y, width, height } = surface.getBoundingClientRect()
      const blocked =
        hidden() ||
        document.hidden ||
        !surface.isConnected ||
        document.querySelector('dialog[open], [aria-modal="true"]:not([hidden]), [role="dialog"]:not([hidden])')
      const bounds = blocked || !width || !height ? undefined : { x, y, width, height }
      const token = bounds ? [x, y, width, height].join("/") : "off"
      if (token === last) return
      last = token
      void c.send({ action: "bounds", bounds })
    }
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    const sizes = new ResizeObserver(queue)
    sizes.observe(surface)
    const dialogs = new MutationObserver((records) => {
      if (
        records.some(
          (r) =>
            r.type === "attributes" ||
            [...r.addedNodes, ...r.removedNodes].some(
              (n) =>
                n instanceof Element &&
                (n.matches("dialog,[role=dialog],[aria-modal]") ||
                  n.querySelector("dialog,[role=dialog],[aria-modal]")),
            ),
        )
      )
        queue()
    })
    dialogs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal"],
    })
    window.addEventListener("resize", queue)
    // Hidden documents may not get another animation frame until the window is restored.
    const visibility = () => {
      cancelAnimationFrame(frame)
      measure()
    }
    document.addEventListener("visibilitychange", visibility)
    createEffect(() => {
      void hidden()
      queue()
    })
    measure()
    onCleanup(() => {
      cancelAnimationFrame(frame)
      sizes.disconnect()
      dialogs.disconnect()
      window.removeEventListener("resize", queue)
      document.removeEventListener("visibilitychange", visibility)
      void c.send({ action: "bounds" })
    })
  })
  return (
    <div ref={surface} class="project-page-surface" data-slot="project-page">
      <Show when={c.state()?.detached}>
        <span>{labels.separate}</span>
        <button class="gui-v2-button" onClick={() => void c.send({ action: "popout" })}>
          {labels.dock}
        </button>
      </Show>
      <Show when={c.state()?.error && !c.state()?.detached}>
        <span>{labels.failed}</span>
        <button class="gui-v2-button" onClick={() => void c.send({ action: "reload" })}>
          {labels.retry}
        </button>
      </Show>
    </div>
  )
}

export function ProjectBrowserPane(props: {
  controller: Controller
  addresses: string[]
  obscured: boolean
  close: () => void
  html: () => void
  snapshot?: () => void
  add?: (note: WebQaNote) => boolean
}) {
  const c = props.controller
  const page = c.state
  const addresses = createMemo(() => props.addresses)
  const [ui, set] = createStore({ address: "", editing: false, services: false })
  createEffect(() => {
    const url = page()?.url
    if (url !== undefined && !ui.editing) set("address", url)
  })
  function open(raw: string) {
    const target = localPage(raw, true)
    if (!target) return c.message(labels.invalid)
    set({ services: false, editing: false })
    void c.send({ action: "navigate", url: target.href })
  }
  function button(
    label: string,
    icon: Parameters<typeof Icon>[0]["name"] | "refresh",
    action: () => void,
    disabled = false,
  ) {
    return (
      <button
        type="button"
        class="project-page-icon"
        aria-label={label}
        data-v2-tooltip={label}
        disabled={disabled}
        onClick={action}
      >
        {icon === "refresh" ? (
          <svg
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            aria-hidden="true"
          >
            <path d="M16 8a6.4 6.4 0 1 0 0 4M16 3v5h-5" />
          </svg>
        ) : (
          <Icon name={icon} size="small" />
        )}
      </button>
    )
  }
  async function capture() {
    const frame = await c.send({ action: "capture" })
    if (!frame) c.message(labels.capture)
    return frame
  }
  const native = {
    capture,
    surface: () => <PageSurface controller={c} hidden={props.obscured || !!page()?.error} />,
  }
  return (
    <section class="project-page" data-component="project-browser" onKeyDown={(e) => {
      // Keep navigation, submission and permission decisions local to their own controls.
      if (!matchesWorkspaceShortcut(paletteKey, e)) e.stopPropagation()
    }}>
      <header class="project-page-head">
        <strong>{labels.title}</strong>
        <Show
          when={page()}
          fallback={
            <button class="project-page-text" onClick={props.html}>
              {labels.html}
            </button>
          }
        >
          <span class="project-page-status" data-busy={page()?.busy || undefined}>
            {page()?.busy ? labels.busy : page()?.shared ? labels.shared : labels.ready}
          </span>
          <button
            class="project-page-share"
            data-active={page()?.shared || undefined}
            data-action="project-share"
            data-v2-tooltip={page()?.shared ? labels.takeHint : labels.allowHint}
            onClick={() => void c.send({ action: "share", enabled: !page()?.shared })}
          >
            {page()?.shared ? labels.take : labels.share}
          </button>
        </Show>
        <button
          type="button"
          class="project-page-icon"
          data-action="close-side-pane"
          aria-label={labels.close}
          data-v2-tooltip={labels.close}
          onClick={props.close}
        >
          <Icon name="close-small" />
        </button>
      </header>
      <form
        class="project-page-bar"
        onSubmit={(e) => {
          e.preventDefault()
          open(ui.address)
        }}
      >
        <Show when={page()}>
          {button(labels.back, "arrow-left", () => void c.send({ action: "back" }), !page()?.back)}
          {button(labels.next, "arrow-right", () => void c.send({ action: "forward" }), !page()?.forward)}
          {button(
            page()?.loading ? labels.stop : labels.reload,
            page()?.loading ? "stop" : "refresh",
            () => void c.send({ action: page()?.loading ? "stop" : "reload" }),
          )}
        </Show>
        <div class="project-page-address">
          <input
            type="text"
            value={ui.address}
            spellcheck={false}
            autocomplete="off"
            aria-label={labels.address}
            placeholder={labels.address}
            onInput={(e) => set({ editing: true, address: e.currentTarget.value })}
            onFocus={(e) => {
              set("editing", true)
              e.currentTarget.select()
            }}
            onKeyDown={(e) => {
              if (isImeKey(e)) {
                if (e.key === "Enter") e.preventDefault()
                return
              }
              if (e.key === "Escape") {
                set({ editing: false, services: false, address: page()?.url ?? "" })
                e.currentTarget.blur()
              }
            }}
          />
          <Show when={page() && addresses().length}>
            <button
              type="button"
              aria-label={labels.services}
              aria-expanded={ui.services}
              onClick={() => set("services", (v) => !v)}
            >
              <Icon name="chevron-down" size="small" />
            </button>
          </Show>
          <button type="submit" aria-label={labels.open}>
            <Icon name="arrow-right" size="small" />
          </button>
        </div>
        <Show when={page()}>
          {button(
            page()?.detached ? labels.dock : labels.pop,
            page()?.detached ? "collapse" : "square-arrow-top-right",
            () => void c.send({ action: "popout" }),
          )}
        </Show>
      </form>
      <Show when={props.snapshot}>
        <button type="button" class="project-page-text" onClick={() => props.snapshot?.()}>
          {zh ? "查看 WebQA 最后画面" : "Last WebQA capture"}
        </button>
      </Show>
      <Show when={c.notice()}>
        <div class="project-page-notice" role="status">
          {c.notice()}
        </div>
      </Show>
      <Show when={!page() || ui.services}>
        <div class="project-page-addresses" data-empty={!page() || undefined}>
          <Show when={!page()}>
            <Icon name="window-cursor" />
            <h3>{addresses().length ? labels.services : labels.empty}</h3>
          </Show>
          <For each={addresses()} fallback={<p>{labels.intro}</p>}>
            {(url) => (
              <button type="button" data-action="open-project-service" onClick={() => open(url)}>
                <Icon name="server" size="small" />
                <span dir="ltr">{url}</span>
                <Icon name="arrow-right" size="small" />
              </button>
            )}
          </For>
          <Show when={!page()}>
            <small>{labels.help}</small>
          </Show>
        </div>
      </Show>
      <Show when={page()}>
        <div class="project-page-tools">
          <div role="group" aria-label={zh ? "页面尺寸" : "Viewport"}>
            <For
              each={
                [
                  [labels.fit, 0, 0],
                  [labels.mobile, 390, 844],
                  [labels.desktop, 1280, 800],
                ] as const
              }
            >
              {([label, w, h]) => (
                <button
                  type="button"
                  aria-pressed={(page()?.viewport?.width ?? 0) === w}
                  onClick={() => void c.send({ action: "viewport", width: w || undefined, height: h || undefined })}
                >
                  {label}
                </button>
              )}
            </For>
          </div>
          <button class="project-page-text" onClick={props.html}>
            {labels.html}
          </button>
        </div>
        <WebQaAnnotation alt={labels.title} waiting={labels.capture} add={props.add} native={native} />
      </Show>
    </section>
  )
}
