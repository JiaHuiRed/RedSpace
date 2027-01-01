import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"
import type { DesktopSampler } from "./flight-runtime"
import { Icon } from "@redcode-ai/ui/icon"
import { ResizeHandle } from "@redcode-ai/ui/resize-handle"
import {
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
import type { SessionEventSource, SessionFeedRow } from "./session-feed"
import type { ProjectBrowser } from "@redcode-ai/core/project-browser"
import { createProjectBrowser, ProjectBrowserPane } from "./project-browser"
import { serviceHints, terminalServices } from "./project-services"
import type { HtmlPreviewTarget } from "./html-preview-path"
import { localImageTarget } from "./deliverable-preview-target"
import { workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import { guiV2Locale, t } from "./strings"
import { WorkspaceFilePreview } from "./workspace-file-view"
import { createWebQaLive } from "./webqa-live"
import { WebQaAnnotation, type WebQaNote } from "./webqa-annotation"
import "./visual-delivery.css"
import { WorkspaceInspector, type BackgroundView, type ChildTarget, type SourceLocation } from "./workspace-inspector"
import { ConstructionSite, constructionLabel } from "./construction-site"
import { navT } from "./source-navigation"
import "./workspace-split.css"

export { WorkspaceInspector } from "./workspace-inspector"

const HtmlPreview = lazy(() => import("./html-preview").then((m) => ({ default: m.HtmlPreviewPane })))
const ChildSession = lazy(() => import("./child-session").then((m) => ({ default: m.ChildSessionPane })))
const FlightRecorderPane = lazy(() =>
  import("./flight-recorder-pane").then((m) => ({ default: m.FlightRecorderPane })),
)
const GlobalBackgroundPane = lazy(() =>
  import("./global-background-pane").then((m) => ({ default: m.GlobalBackgroundPane })),
)

export type RailInspector = "browser" | "flight"

type Pane =
  | ({ kind: "child" } & ChildTarget)
  | { kind: "html"; directory: string; target?: HtmlPreviewTarget }
  | FilePane
  | { kind: "webqa" }
  | { kind: "project" }
  | { kind: "construction"; directory: string; sessionID: string }
  | { kind: "flight" }
  | { kind: "background" }
type FilePane = {
  kind: "file"
  directory: string
  path: string
  line?: number
  column?: number
  expectedLine?: string
  position?: { top: number; page: number }
  absolute?: string
}
type BackTarget = FilePane | { kind: "review"; restore: () => void; previous?: Pane }

const labels = {
  en: {
    browser: "HTML preview",
    file: "File preview",
    webqa: "Live browser",
    webqaActive: "WebQA working",
    backToProject: "Back to project page",
    webqaDone: "Last view",
    webqaWaiting: "Waiting for WebQA’s page…",
    child: "Subagent",
    flight: "Flight recorder",
    background: "Project tasks",
    close: "Close side pane",
    resize: "Side pane width",
  },
  zh: {
    browser: "网页预览",
    file: "文件预览",
    webqa: "实况浏览器",
    webqaActive: "WebQA 正在操作",
    backToProject: "返回项目页",
    webqaDone: "最后画面",
    webqaWaiting: "等待 WebQA 打开页面…",
    child: "子代理",
    flight: "飞行记录仪",
    background: "项目后台",
    close: "关闭右栏",
    resize: "右栏宽度",
  },
}[guiV2Locale]

export function WorkspaceSplit(props: {
  dailyDock?: JSX.Element
  children: JSX.Element
  desktopSampler?: DesktopSampler
  projectBrowser?: ProjectBrowser
  client?: OpencodeClient
  serverKey: string
  directory?: string
  workspace?: string
  projects?: readonly WorkspaceEntry[]
  revealPath?: (path: string) => Promise<void>
  openPath?: (path: string) => Promise<void>
  scope: string
  pathForSelectedFile?: (file: File) => string
  networkGeneration?: number
  eventSource?: SessionEventSource
  webQaTarget?: { directory: string; sessionID: string }
  // 飞行记录仪点记录后跳到真实目录里的会话；由外壳决定怎么导航。
  onOpenSession?: (directory: string, sessionID: string) => void
  onRailInspectorChange?: (kind?: RailInspector) => void
  preserve(change: () => void): void
}) {
  const backgroundJobs = createSignal<BackgroundView>()
  const [pane, setPane] = createSignal<Pane>()
  const [back, setBack] = createSignal<BackTarget[]>([])
  const [share, setShare] = createSignal(0.48)
  const [size, setSize] = createSignal({ width: 1000, height: 700 })
  const stacked = () => size().width <= 740
  const compact = () => !!pane() && stacked() && size().height < 840
  const [reading, setReading] = createSignal(false)
  const obscured = () => compact() && reading()
  function switchView() {
    setReading(!reading())
    if (reading()) frame.querySelector<HTMLTextAreaElement>(".gui-v2-main .session-reader-draft")?.focus({ preventScroll: true })
  }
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
  const activeFile = () => {
    const value = pane()
    return value?.kind === "file" ? value : undefined
  }
  const activeConstruction = () => {
    const value = pane()
    const target = props.webQaTarget
    if (value?.kind === "construction" && value.directory === target?.directory && value.sessionID === target.sessionID)
      return value
  }
  const activeWebQa = () => pane()?.kind === "webqa"
  const activeProject = () => pane()?.kind === "project"
  const [visualDraft, setVisualDraft] = createSignal<{
    directory: string; sessionID: string; add: (note: WebQaNote | { text: string }) => boolean
    rows?: () => readonly SessionFeedRow[]
  }>()
  const eligibleVisualDraft = () => {
    const draft = visualDraft()
    const scope = props.webQaTarget
    if (draft && scope?.sessionID === draft.sessionID && scope.directory === draft.directory) return draft
  }
  // Only the visible Code session can open its preview. A dismissal lasts for that turn.
  const dismissed = new Map<string, string>()
  const dismissalKey = () => JSON.stringify([props.serverKey, props.scope])
  const activeFlight = () => pane()?.kind === "flight"
  const activeBackground = () => pane()?.kind === "background"
  const show = (value: Pane | undefined, history: BackTarget[] = []) => {
    if (!props.client) return
    // Remember deliberate pane changes only. A session switch unbinds the view separately.
    if (activeProject() && value?.kind !== "project" && value?.kind !== "webqa") void project.send({ action: "hide" })
    const focused = document.activeElement
    if (focused instanceof HTMLElement && !aside?.contains(focused)) opener = focused
    props.preserve(() => {
      setBack(history)
      setReading(false)
      setPane(value?.kind === "file" && !value.position ? { ...value, position: { top: 0, page: 0 } } : value)
    })
  }
  const project = createProjectBrowser(
    () => props.projectBrowser,
    () => props.webQaTarget,
    () => {
      if (!pane() || activeWebQa() || (activePage() && !activePage()?.target)) show({ kind: "project" })
    },
    (text) => eligibleVisualDraft()?.add({ text }) ?? false,
  )
  const live = createWebQaLive(() => props.client, () => props.eventSource, () => props.webQaTarget, () => !!project.state())
  // Annotation callbacks also read these outside render. Keep JSX getters free of new computations.
  const currentFrame = () => activeWebQa() ? live.snapshot() : undefined
  const lastCapture = () => live.snapshot()?.jpeg ? () => show({ kind: "webqa" }) : undefined
  const addresses = () => {
    const client = props.client
    const target = props.webQaTarget
    if (!client || !target) return []
    const terminal = terminalServices(client, target.directory)
    const recent = serviceHints(eligibleVisualDraft()?.rows?.() ?? [])
    return [...new Set([...terminal, ...recent])].slice(0, 8)
  }
  function goBack() {
    const target = back().at(-1)
    if (!target) return
    if (target.kind === "review") {
      show(target.previous)
      target.restore()
      return
    }
    show(target, back().slice(0, -1))
  }
  const backLabel = () => navT(back().at(-1)?.kind === "review" ? "backReview" : "back")
  createEffect(on(live.snapshot, (next) => {
    if (!next || (!next.active && !next.jpeg) || dismissed.get(dismissalKey()) === next.run) return
    const tab = project.state()
    if (tab && !pane()) return
    // One-off screenshots have their own browser. Leave manual pages and unfinished annotations alone.
    const follow = activeProject() && tab?.shared && !tab.busy && !tab.detached &&
      next.freshCapture && next.jpeg && aside?.querySelector("[data-slot=project-page]")
    if (follow || !pane() || (activePage() && !activePage()?.target)) show({ kind: "webqa" })
  }))
  createEffect(on(() => project.state()?.busy, (busy) => {
    if (busy && activeWebQa()) show({ kind: "project" })
  }))
  const dismissCapture = () => {
    const capture = live.snapshot()
    if (!capture) return
    dismissed.set(dismissalKey(), capture.run)
    if (dismissed.size > 24) dismissed.delete(dismissed.keys().next().value!)
  }
  const close = () => {
    if (activeProject()) void project.send({ action: "destroy" })
    if (activeWebQa()) {
      if (project.state()) void project.send({ action: "hide" })
      dismissCapture()
    }
    setBack([])
    props.preserve(() => setPane(undefined))
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    opener = undefined
  }
  createEffect(() => {
    const kind = props.client ? pane()?.kind : undefined
    props.onRailInspectorChange?.(kind === "html" || kind === "webqa" || kind === "project" ? "browser" : kind === "flight" ? "flight" : undefined)
  })
  const sidebar = () => {
    if (activePage() || activeWebQa() || activeProject()) {
      if (compact() && reading()) return setReading(false)
      // Toggling the rail only hides the page. The pane's close button releases it.
      if (activeProject()) return show(undefined)
      return close()
    }
    if (project.connected() && (project.state() || !live.snapshot()?.active)) {
      show({ kind: "project" })
      return
    }
    if (live.snapshot()) {
      show({ kind: "webqa" })
      void live.refresh()
      return
    }
    show({ kind: "html", directory: props.directory ?? "" })
    void live.refresh()
  }
  onMount(() => {
    window.addEventListener("gui-v2:open-browser", sidebar)
    // 飞行记录仪与后台任务是项目/服务器级的，入口在外壳别处（侧栏按钮），经事件落到右栏。
    const flight = () => activeFlight() ? close() : show({ kind: "flight" })
    const background = () => show({ kind: "background" })
    window.addEventListener("gui-v2:open-flight-recorder", flight)
    window.addEventListener("gui-v2:open-global-background", background)
    onCleanup(() => {
      window.removeEventListener("gui-v2:open-browser", sidebar)
      window.removeEventListener("gui-v2:open-flight-recorder", flight)
      window.removeEventListener("gui-v2:open-global-background", background)
    })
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
  // Keep locations, never file bodies, old DOM nodes or callbacks into an unmounted review.
  const files = new Map<string, { file: FilePane; history: FilePane[] }>()
  createEffect(on(
    [() => props.scope, () => props.client, () => props.webQaTarget?.directory],
    ([scope, client, directory], previous) => {
      if (!previous) return
      const [key, oldClient, oldDirectory] = previous
      const file = activeFile()
      if (client !== oldClient) files.clear()
      else if (file && oldDirectory && pathKey(file.directory) === pathKey(oldDirectory)) {
        const history = back().filter((entry): entry is FilePane =>
          entry.kind === "file" && pathKey(entry.directory) === pathKey(oldDirectory))
        files.set(key, { file, history })
        if (files.size > 24) files.delete(files.keys().next().value!)
      }
      opener = undefined
      setBack([])
      if (activeFlight() || activeBackground()) return
      const saved = directory && client ? files.get(scope) : undefined
      files.delete(scope)
      if (saved && directory && pathKey(saved.file.directory) === pathKey(directory)) {
        setBack(saved.history)
        setPane(saved.file)
      } else setPane(undefined)
    },
  ))

  return (
    <WorkspaceInspector.Provider
      value={{
        backgroundJobs,
        sessionLink(directory, sessionID) {
          const key = pathKey(directory)
          const project = props.projects?.find((item) => pathKey(item.directory) === key) ??
            props.projects?.find((item) => item.sandboxes?.some((path) => pathKey(path) === key))
          if (project) return { title: project.title, href: workspaceHref("code", project.id, sessionID) }
        },
        get openPath() { return props.workspace ? undefined : props.openPath },
        get revealPath() { return props.workspace ? undefined : props.revealPath },
        html: (directory, target) => show({ kind: "html", directory, target }),
        visualHtml: (directory, target) => {
          if (!pane() || activeWebQa() || (activePage() && !activePage()?.target)) show({ kind: "html", directory, target })
        },
        registerVisualDraft: (scope, add, rows) => {
          const draft = { ...scope, add, rows }
          setVisualDraft(draft)
          return () => setVisualDraft((current) => current === draft ? undefined : current)
        },
        file: (directory, path, line) => show({ kind: "file", directory, path, line }),
        localImage: async (directory, href) => {
          const target = localImageTarget(directory, href, props.projects ?? [])
          if (!target) return false
          if (target.kind === "file") {
            show(target)
            return true
          }
          if (props.workspace || !props.revealPath) return false
          await props.revealPath(target.absolute)
          return true
        },
        openReviewSource: (directory, { path, line, lineText }, restore) =>
          show({ kind: "file", directory, path, line, expectedLine: lineText }, [{ kind: "review", restore, previous: pane() }]),
        navigate: (directory, target: SourceLocation, origin: SourceLocation) => {
          const current = activeFile()
          const from = { kind: "file" as const, directory, ...origin }
          const history = current?.directory === directory && current.path === origin.path ? back() : []
          show({ kind: "file", directory, ...target }, [...history.slice(-31), from])
        },
        construction: (directory, sessionID) => {
          const target = props.webQaTarget
          if (!props.eventSource || target?.directory !== directory || target.sessionID !== sessionID) return
          if (activeConstruction()) close()
          else show({ kind: "construction", directory, sessionID })
        },
        child: (target) => show({ kind: "child", ...target }),
        isOpen: () => !!pane(),
        flight: () => show({ kind: "flight" }),
      }}
    >
      <div
        class="gui-v2-split"
        data-pane={pane()?.kind}
        data-view={compact() ? reading() ? "reader" : "side" : undefined}
        data-stacked={(!!pane() && stacked()) || undefined}
        ref={frame}
      >
        <Show when={compact()}>
          <button type="button" class="gui-v2-button gui-v2-split-toggle" data-action="switch-split-view"
            onClick={switchView}>{t(reading() ? "compose.preview" : "compose.return")}</button>
        </Show>
        {props.children}
        <Show when={pane() && props.client}>
          <aside
            class="gui-v2-side"
            ref={aside}
            style={{ "flex-basis": `${share() * 100}%` }}
            aria-label={
              activeChild()
                ? labels.child
                : activeFlight()
                  ? labels.flight
                  : activeBackground()
                    ? labels.background
                    : activeWebQa() ? labels.webqa : activeConstruction() ? constructionLabel : activeFile() ? labels.file : labels.browser
            }
          >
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
                  data-v2-tooltip={labels.close}
                  onClick={close}
                >
                  <Icon name="close-small" />
                </button>
              </header>
            </Show>
            <Show when={activeFlight()}>
              <header class="gui-v2-side-title">
                <h2>{labels.flight}</h2>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="close-side-pane"
                  aria-label={labels.close}
                  data-v2-tooltip={labels.close}
                  onClick={close}
                >
                  <Icon name="close-small" />
                </button>
              </header>
            </Show>
            <Show when={activeFile()} keyed>
              {(target) => (
                <>
                  <header class="gui-v2-side-title">
                    <h2>{labels.file}</h2>
                    <Show when={target.column}>
                      <small class="gui-v2-source-coordinate">{target.line}:{target.column}</small>
                    </Show>
                    <Show when={!props.workspace && props.revealPath && target.absolute} keyed>
                      {(path) => {
                        const [failed, setFailed] = createSignal(false)
                        return (
                          <>
                            <Show when={failed()}><span role="alert">{t("catalog.openError")}</span></Show>
                            <button
                              type="button"
                              class="gui-v2-button"
                              data-action="reveal-image"
                              aria-label={t("companion.openFolder")}
                              data-v2-tooltip={`${t("companion.openFolder")} · ${path}`}
                              onClick={() => {
                                setFailed(false)
                                void props.revealPath?.(path).catch(() => setFailed(true))
                              }}
                            >
                              <Icon name="folder" />
                            </button>
                          </>
                        )
                      }}
                    </Show>
                    <Show when={back().length}>
                      <button type="button" class="gui-v2-button gui-v2-source-back" aria-label={backLabel()} data-v2-tooltip={backLabel()}
                        onClick={goBack}>←</button>
                    </Show>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="close-side-pane"
                      aria-label={labels.close}
                      data-v2-tooltip={labels.close}
                      onClick={close}
                    >
                      <Icon name="close-small" />
                    </button>
                  </header>
                  <WorkspaceFilePreview position={target.position} workspace={props.workspace} client={props.client!} directory={target.directory} path={target.path} line={target.line} expectedLine={target.expectedLine} />
                </>
              )}
            </Show>
            <Show when={props.eventSource} keyed>
              {(source) => (
                <Show when={activeConstruction()} keyed>
                  {(target) => <ConstructionSite source={source} target={target} client={props.client!} close={close} closeLabel={labels.close} />}
                </Show>
              )}
            </Show>
            <Show when={activeBackground()}>
              <header class="gui-v2-side-title">
                <h2>{labels.background}</h2>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="close-side-pane"
                  aria-label={labels.close}
                  data-v2-tooltip={labels.close}
                  onClick={close}
                >
                  <Icon name="close-small" />
                </button>
              </header>
            </Show>
            <Show when={activeProject() && project.connected()}>
              <ProjectBrowserPane
                controller={project}
                addresses={addresses()}
                obscured={obscured()}
                close={close}
                html={() => show({ kind: "html", directory: props.directory ?? "" })}
                snapshot={lastCapture()}
                add={eligibleVisualDraft()?.add}
              />
            </Show>
            <Show when={activeWebQa()}>
              <header class="gui-v2-side-title gui-v2-webqa-header">
                <h2>{labels.webqa}</h2>
                <Show when={project.state()}>
                  <button type="button" class="gui-v2-button" data-action="back-to-project" onClick={() => {
                    dismissCapture()
                    show({ kind: "project" })
                  }}>
                    {labels.backToProject}
                  </button>
                </Show>
                <span data-live={live.snapshot()?.active || undefined}>
                  {live.snapshot()?.active ? labels.webqaActive : labels.webqaDone}
                </span>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="close-side-pane"
                  aria-label={labels.close}
                  onClick={close}
                >
                  <Icon name="close-small" />
                </button>
              </header>
            </Show>
            <Show when={props.webQaTarget?.sessionID} keyed>
              <div hidden={!activeWebQa()} class="gui-v2-webqa-stage-host">
                <WebQaAnnotation frame={currentFrame()}
                  alt={labels.webqa} waiting={labels.webqaWaiting} add={eligibleVisualDraft()?.add} />
              </div>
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
                    workspace={props.workspace}
                    pathForSelectedFile={props.pathForSelectedFile}
                    client={props.client!}
                    directory={target().directory}
                    target={target().target}
                    onClose={close}
                  />
                )}
              </Show>
              <Show when={activeFlight()}>
                <FlightRecorderPane
                  desktopSampler={props.desktopSampler}
                  client={props.client!}
                  directory={props.directory ?? ""}
                  onOpenSession={(directory, sessionID) => {
                    close()
                    props.onOpenSession?.(directory, sessionID)
                  }}
                />
              </Show>
              <Show when={activeBackground()}>
                <GlobalBackgroundPane
                  client={props.client!}
                  directory={props.directory}
                  projects={props.projects}
                  onOpenSession={(session) => {
                    const chat = session.mode === "chat"
                    const owner = chat ? session.companionID : session.projectID
                    if (!owner) return
                    close()
                    location.hash = workspaceHref(chat ? "chat" : "code", owner, session.id)
                  }}
                />
              </Show>
            </Suspense>
          </aside>
        </Show>
      </div>
      {props.dailyDock}
    </WorkspaceInspector.Provider>
  )
}
