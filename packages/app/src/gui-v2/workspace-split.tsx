import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ResizeHandle } from "@redcode-ai/ui/resize-handle"
import {
  createContext,
  createEffect,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  type JSX,
} from "solid-js"
import type { SessionEventSource } from "./session-feed"
import type { HtmlPreviewTarget } from "./html-preview-path"
import { guiV2Locale, t } from "./strings"
import "./workspace-split.css"

const HtmlPreview = lazy(() => import("./html-preview").then((m) => ({ default: m.HtmlPreviewPane })))
const ChildSession = lazy(() => import("./child-session").then((m) => ({ default: m.ChildSessionPane })))

type ChildTarget = { directory: string; parentID: string; childID: string; source: SessionEventSource; title?: string }
type Pane = ({ kind: "child" } & ChildTarget) | { kind: "html"; directory: string; target?: HtmlPreviewTarget }
export const WorkspaceInspector = createContext<{
  html(directory: string, target: HtmlPreviewTarget): void
  child(target: ChildTarget): void
  isOpen?: () => boolean
}>()

const labels = {
  en: { browser: "HTML preview", child: "Subagent", close: "Close side pane", resize: "Side pane width" },
  zh: { browser: "网页预览", child: "子代理", close: "关闭右栏", resize: "右栏宽度" },
  ja: {
    browser: "HTML プレビュー",
    child: "サブエージェント",
    close: "サイドパネルを閉じる",
    resize: "サイドパネルの幅",
  },
}[guiV2Locale]

export function WorkspaceSplit(props: {
  children: JSX.Element
  client?: OpencodeClient
  serverKey: string
  directory?: string
  scope: string
  networkGeneration?: number
  preserve(change: () => void): void
}) {
  const [pane, setPane] = createSignal<Pane>()
  const [share, setShare] = createSignal(0.48)
  const [size, setSize] = createSignal({ width: 1000, height: 700 })
  const stacked = () => size().width <= 740
  const length = () => (stacked() ? size().height : size().width)
  let opener: HTMLElement | undefined
  let frame!: HTMLDivElement
  let aside!: HTMLElement
  const activeChild = () => {
    const value = pane()
    return value?.kind === "child" ? value : undefined
  }
  const activePage = () => {
    const value = pane()
    return value?.kind === "html" ? value : undefined
  }
  const show = (value: Pane) => {
    if (!props.client) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && !aside?.contains(focused)) opener = focused
    props.preserve(() => setPane(value))
  }
  const close = () => {
    props.preserve(() => setPane(undefined))
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    opener = undefined
  }
  const sidebar = () => {
    if (activePage()) return
    show({ kind: "html", directory: props.directory ?? "" })
  }
  onMount(() => {
    window.addEventListener("gui-v2:open-browser", sidebar)
    onCleanup(() => window.removeEventListener("gui-v2:open-browser", sidebar))
  })
  createEffect(
    on(
      () => !!pane(),
      (open) => {
        if (!open) return
        const measure = () => setSize({ width: frame.clientWidth, height: frame.clientHeight })
        measure()
        if (typeof ResizeObserver === "undefined") return
        const observer = new ResizeObserver(measure)
        observer.observe(frame)
        onCleanup(() => observer.disconnect())
      },
    ),
  )
  createEffect(
    on(
      [() => props.scope, () => props.client],
      () => {
        opener = undefined
        setPane(undefined)
      },
      { defer: true },
    ),
  )

  return (
    <WorkspaceInspector.Provider
      value={{
        html: (directory, target) => show({ kind: "html", directory, target }),
        child: (target) => show({ kind: "child", ...target }),
        isOpen: () => !!pane(),
      }}
    >
      <div
        class="gui-v2-split"
        data-pane={pane()?.kind}
        data-stacked={(!!pane() && stacked()) || undefined}
        ref={frame}
        style={{ "--side-share": `${share() * 100}%` }}
      >
        {props.children}
        <Show when={pane() && props.client}>
          <aside class="gui-v2-side" ref={aside} aria-label={activeChild() ? labels.child : labels.browser}>
            <ResizeHandle
              direction={stacked() ? "vertical" : "horizontal"}
              edge="start"
              aria-label={labels.resize}
              size={length() * share()}
              min={Math.round(length() * 0.4)}
              max={Math.round(length() * 0.6)}
              onResize={(next) => length() && props.preserve(() => setShare(next / length()))}
              onDblClick={() => props.preserve(() => setShare(0.5))}
            />
            <Show when={activeChild()}>
              <header class="gui-v2-side-title">
                <b>{labels.child}</b>
                <span>{activeChild()?.title}</span>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="close-side-pane"
                  aria-label={labels.close}
                  title={labels.close}
                  onClick={close}
                >
                  <Icon name="close-small" />
                </button>
              </header>
            </Show>
            <Suspense fallback={<p role="status">{t("loading")}</p>}>
              <Show when={activeChild()} keyed>
                {(target) => (
                  <ChildSession
                    client={props.client!}
                    serverKey={props.serverKey}
                    {...target}
                    networkGeneration={props.networkGeneration}
                  />
                )}
              </Show>
              <Show when={activePage()}>
                {(target) => (
                  <HtmlPreview
                    client={props.client!}
                    directory={target().directory}
                    target={target().target}
                    onClose={close}
                  />
                )}
              </Show>
            </Suspense>
          </aside>
        </Show>
      </div>
    </WorkspaceInspector.Provider>
  )
}
