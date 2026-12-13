import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { WordmarkV2 } from "@redcode-ai/ui/v2/components/wordmark-v2.jsx"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { pathKey } from "@/utils/path-key"
import type { RegisterHandoff } from "./session-draft"
import type { WorkspaceEventSource } from "./session-event-source"
import { guiV2Locale, t } from "./strings"
import { filterWorkspaceCatalog } from "./workspace-catalog"
import { isTypingKey } from "./workspace-shortcuts"
import { recentWorkspaceEntries, RECENT_PROJECTS, type WorkspaceHistory } from "./workspace-history"
import { WorkspaceSessions, workspaceHref, type AttachmentWriter, type WorkspaceEntry } from "./workspace-sessions"
import { WorkbenchHomeImages } from "./workbench-home-images"
import { WorkbenchUsage } from "./workbench-home-usage"
import {
  directoryName,
  greetingFor,
  readHomePlace,
  usableDirectory,
  workbenchLabels,
  writeHomePlace,
  type HomeDraftTarget,
} from "./workbench-home-data"
import "./workbench-home.css"

const copy = workbenchLabels(guiV2Locale)
const pickerCopy = {
  zh: { title: "选择工作区", current: "当前工作区", count: (n: number) => `${n} 个项目` },
  en: { title: "Choose a workspace", current: "Current workspace", count: (n: number) => `${n} ${n === 1 ? "project" : "projects"}` },
  ja: { title: "ワークスペースを選択", current: "現在のワークスペース", count: (n: number) => `${n} 件のプロジェクト` },
}[guiV2Locale]

export type WorkbenchSelection = { project: WorkspaceEntry; target?: HomeDraftTarget }

export function WorkbenchHome(props: {
  client: OpencodeClient
  onReady?: () => void
  serverKey: string
  workspaceHistory: WorkspaceHistory
  eventSource?: WorkspaceEventSource
  projectID?: string
  projects: WorkspaceEntry[]
  folderButton?: (label?: string) => JSX.Element
  openProjectDirectory?: (directory: string) => Promise<void>
  resumeAction?: () => JSX.Element
  onRefresh: () => void
  readFolder: (ownerID: string, handle: string) => string | undefined
  rememberFolder: (ownerID: string, directory: string) => Promise<string>
  writeAttachment?: AttachmentWriter
  registerHandoff: RegisterHandoff
  onSelection: (selection: WorkbenchSelection | undefined) => void
  onUnauthorized: () => void
}) {
  onMount(() => props.onReady?.())
  const [choice, setChoice] = createSignal(readHomePlace(props.serverKey))
  const [menu, setMenu] = createSignal<"projects" | "trees">()
  const [query, setQuery] = createSignal("")
  const [allProjects, setAllProjects] = createSignal(false)
  const [pickerRoom, setPickerRoom] = createSignal(440)
  const [branch, setBranch] = createSignal("")
  const [folderError, setFolderError] = createSignal(false)
  const [openingDirectory, setOpeningDirectory] = createSignal<string>()
  const [directoryOpenError, setDirectoryOpenError] = createSignal<string>()
  async function openLocalDirectory(project: WorkspaceEntry) {
    const open = props.openProjectDirectory
    if (!open || openingDirectory()) return
    setDirectoryOpenError(undefined)
    setOpeningDirectory(project.id)
    try {
      await open(project.directory)
    } catch {
      setDirectoryOpenError(project.title)
    } finally {
      setOpeningDirectory(undefined)
    }
  }
  const projectMenuID = createUniqueId()
  const treeMenuID = createUniqueId()
  const [greeting] = createSignal(greetingFor(guiV2Locale, new Date().getHours()))
  let picker: HTMLElement | undefined
  let region: HTMLDivElement | undefined
  let trigger: HTMLButtonElement | undefined
  let choiceGeneration = 0
  const project = createMemo(
    () =>
      props.projects.find((item) => item.id === (props.projectID ?? choice()?.projectID)) ??
      props.projects.find((item) => item.id !== "global" && usableDirectory(item.directory)) ??
      props.projects[0],
  )
  createEffect(on(() => props.projectID, (id) => {
    // A routed project is also the target when the user returns to the unscoped home.
    choiceGeneration++
    close()
    const owner = project()
    if (!id || owner?.id !== id || choice()?.projectID === id) return
    const next = { projectID: id, directory: owner.directory, sessionID: "new", createWorktree: false }
    writeHomePlace(props.serverKey, next)
    setChoice(next)
  }))
  const target = createMemo<HomeDraftTarget | undefined>(() => {
    const owner = project()
    if (!owner) return
    const saved = choice()
    if (saved?.projectID === owner.id && saved.sessionID?.startsWith("new:") && usableDirectory(saved.directory)) {
      const granted = props.readFolder(owner.id, saved.sessionID)
      if (granted === saved.directory && (props.folderButton || owner.sandboxes?.includes(granted)))
        return { ownerID: owner.id, directory: granted, sessionID: saved.sessionID }
    }
    if (owner.id !== "global" && usableDirectory(owner.directory))
      return {
        ownerID: owner.id,
        directory: owner.directory,
        sessionID: "new",
        // 「新建工作树」只对当时选中的项目有效；回落到别的项目时不带过去。
        ...(saved?.projectID === owner.id && saved.createWorktree ? { createWorktree: true } : {}),
      }
  })
  const projectLabel = () => project()?.title ?? copy.projects
  const treeLabel = () => target()?.createWorktree ? copy.createWorktree : branch() || directoryName(target()?.directory ?? "")
  const draftKey = createMemo(() => {
    const value = target()
    return value && JSON.stringify([value.ownerID, pathKey(value.directory)])
  })
  const searching = () => !!query().trim()
  const matches = createMemo(() =>
    searching()
      ? filterWorkspaceCatalog(props.projects, query())
      : allProjects()
        ? props.projects
        : recentWorkspaceEntries(props.projects, props.workspaceHistory.ids(), props.projectID),
  )
  const canDraft = () => props.projects.some((item) => item.id !== "global" && usableDirectory(item.directory))
  const trees = createMemo(() => {
    const owner = project()
    return owner
      ? [...new Set([owner.directory, ...(owner.sandboxes ?? []), target()?.directory].filter(usableDirectory))]
      : []
  })
  createEffect(() => {
    const selected = project()
    props.onSelection(selected && { project: selected, target: target() })
  })
  onCleanup(() => {
    choiceGeneration++
    props.onSelection(undefined)
  })
  createEffect(
    on(
      () => target()?.directory,
      (directory) => {
        setBranch("")
        if (!directory) return
        const abort = new AbortController()
        onCleanup(() => abort.abort())
        void props.client.vcs.get({ directory }, { signal: abort.signal }).then(
          ({ data }) => {
            if (!abort.signal.aborted) setBranch(data?.branch ?? "")
          },
          () => {},
        ) // The directory remains usable without Git metadata.
      },
    ),
  )
  function close(returnFocus = false) {
    setMenu(undefined)
    if (returnFocus) trigger?.focus({ preventScroll: true })
  }
  function toggle(next: "projects" | "trees", button: HTMLButtonElement) {
    trigger = button
    setQuery("")
    setAllProjects(false)
    setMenu(menu() === next ? undefined : next)
  }
  createEffect(() => {
    if (menu() !== "projects") return
    const pane = region?.closest<HTMLElement>(".gui-v2-main")
    if (!pane) return
    const previousScroll = pane.scrollTop
    let shifted = false
    let frame = 0
    const fit = () => {
      const bounds = pane.getBoundingClientRect()
      const anchor = region?.getBoundingClientRect()
      const bottom = Math.min(window.innerHeight, bounds.bottom)
      const available = bottom - Math.max(0, bounds.top)
      const preferred = window.innerWidth < 640 ? 326 : available < 730 ? 388 : 510
      // Keep the lower opening, but only scroll the page when the card's
      // header, search and a usable part of the list cannot fit underneath.
      const below = bottom - (anchor?.bottom ?? bottom) - 17
      setPickerRoom(Math.min(510, Math.max(preferred, below), Math.max(165, available - (anchor?.height ?? 32) - 24)))
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!picker?.isConnected) return
        const spill = picker.getBoundingClientRect().bottom - Math.min(window.innerHeight, bounds.bottom) + 8
        if (spill <= 0) return
        const previous = pane.scrollTop
        pane.scrollTop += spill
        shifted ||= pane.scrollTop !== previous
      })
    }
    fit()
    window.addEventListener("resize", fit)
    onCleanup(() => {
      window.removeEventListener("resize", fit)
      cancelAnimationFrame(frame)
      if (shifted) pane.scrollTop = previousScroll
    })
  })
  createEffect(() => {
    if (!menu()) return
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !region?.contains(e.target)) close()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !isTypingKey(e) && !region?.querySelector("dialog[open]")) close(true)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape)
    })
  })
  async function choose(owner: WorkspaceEntry, directory = owner.directory, createWorktree = false) {
    const id = ++choiceGeneration
    setFolderError(false)
    close()
    let sessionID = "new"
    if (createWorktree) {
      // 工作树到首发时才创建；这里只记意图，草稿仍按项目目录分桶。
      const next = { projectID: owner.id, directory: owner.directory, sessionID, createWorktree: true }
      writeHomePlace(props.serverKey, next)
      setChoice(next)
      return
    }
    if (directory !== owner.directory) {
      try {
        sessionID = await props.rememberFolder(owner.id, directory)
      } catch {
        if (id === choiceGeneration) setFolderError(true)
        return
      }
    }
    if (id !== choiceGeneration) return
    const next = { projectID: owner.id, directory, sessionID, createWorktree: false }
    writeHomePlace(props.serverKey, next)
    setChoice(next)
    props.workspaceHistory.record(owner.id)
    if (props.projectID && owner.id !== props.projectID) location.hash = workspaceHref("code", owner.id)
  }
  const projectControls = (starter = false) => (
    <div class="workbench-home-location" ref={region}>
      <button
        type="button"
        class="workbench-home-trigger"
        data-home-project=""
        aria-expanded={menu() === "projects"}
        aria-controls={menu() === "projects" ? projectMenuID : undefined}
        aria-label={starter ? t("sessions.new") : `${copy.project}: ${projectLabel()}`}
        data-v2-tooltip={project()?.directory || copy.project}
        onClick={(e) => toggle("projects", e.currentTarget)}
      >
        <Icon name="folder" />
        <span>{starter ? t("sessions.new") : projectLabel()}</span>
        <Icon name="chevron-down" />
      </button>
      <Show when={target()}>
        <button
          type="button"
          class="workbench-home-trigger"
          data-home-tree=""
          aria-expanded={menu() === "trees"}
          aria-controls={menu() === "trees" ? treeMenuID : undefined}
          aria-label={`${copy.worktree}: ${treeLabel()}`}
          data-v2-tooltip={target()?.directory || copy.worktree}
          onClick={(e) => toggle("trees", e.currentTarget)}
        >
          <Icon name="branch" />
          <span>{treeLabel()}</span>
          <Icon name="chevron-down" />
        </button>
      </Show>
      <Show when={menu() === "projects"}>
        <section
          id={projectMenuID}
          class="workbench-home-menu workbench-project-picker"
          ref={picker}
          style={{ "--project-picker-room": `${pickerRoom()}px` }}
          aria-label={pickerCopy.title}
        >
          <header class="workbench-project-picker-head">
            <h2>{pickerCopy.title}</h2>
            <span>{pickerCopy.count(props.projects.length)}</span>
          </header>
          <Show when={project()}>
            {(active) => (
              <div class="workbench-project-picker-current">
                <span>{pickerCopy.current}</span>
                <strong>{active().title}</strong>
                <div class="workbench-project-picker-emblem" aria-hidden="true">
                  <Icon name="folder" />
                </div>
              </div>
            )}
          </Show>
          <label class="workbench-project-picker-search">
            <Icon name="magnifying-glass" />
            <input
              type="search"
              data-slot="workspace-search"
              aria-label={t("catalog.search")}
              placeholder={t("catalog.search")}
              ref={(el) => queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }))}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isTypingKey(e) && searching() && matches().length === 1) void choose(matches()[0]!)
              }}
            />
          </label>
          <div class="workbench-home-options" id={`${projectMenuID}-options`}>
            <For each={matches()} fallback={<p data-state="no-matches">{t("catalog.noMatches")}</p>}>
              {(item) => (
                <div data-entry-id={item.id}>
                  <button
                    type="button"
                    data-home-project-id={item.id}
                    aria-pressed={item.id === project()?.id}
                    data-v2-tooltip={item.directory}
                    onClick={() => {
                      if (item.id === project()?.id) close(true)
                      else void choose(item)
                    }}
                  >
                    <span class="workbench-project-row-icon" aria-hidden="true"><Icon name="folder" /></span>
                    <span class="workbench-project-row-label">
                      <strong>{item.title}</strong>
                      <small>{item.directory}</small>
                    </span>
                  </button>
                  <Show when={props.openProjectDirectory && item.id !== "global" && usableDirectory(item.directory)}>
                    <button
                      type="button"
                      class="workbench-project-row-open"
                      data-action="open-project-directory"
                      data-v2-tooltip={copy.openProject}
                      aria-label={`${copy.openProject}: ${item.title}`}
                      disabled={!!openingDirectory()}
                      onClick={() => void openLocalDirectory(item)}
                    >
                      <Icon name="arrow-right" />
                    </button>
                  </Show>
                </div>
              )}
            </For>
          </div>
          <Show when={directoryOpenError()}>
            {(name) => <p class="workbench-project-open-error" role="alert">{copy.projectDirectoryError}: {name()}</p>}
          </Show>
          <Show when={props.folderButton || (!searching() && props.projects.length > RECENT_PROJECTS)}>
            <footer class="workbench-project-picker-foot">
              <Show when={!searching() && props.projects.length > RECENT_PROJECTS}>
                <button
                  type="button"
                  class="workbench-project-picker-more"
                  aria-controls={`${projectMenuID}-options`}
                  aria-expanded={allProjects()}
                  onClick={() => {
                    setAllProjects((value) => !value)
                    picker?.querySelector(".workbench-home-options")?.scrollTo(0, 0)
                  }}
                >
                  <Icon name="chevron-down" size="small" />
                  {t(allProjects() ? "rail.fewerProjects" : "rail.moreProjects")}
                </button>
              </Show>
              {props.folderButton?.()}
            </footer>
          </Show>
        </section>
      </Show>
      <Show when={menu() === "trees"}>
        <section
          id={treeMenuID}
          class="workbench-home-menu workbench-home-options"
          aria-label={copy.worktree}
          ref={(el) => queueMicrotask(() => {
            if (el.isConnected) el.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({ preventScroll: true })
          })}
        >
          <For each={trees()}>
            {(directory) => (
              <button
                type="button"
                aria-pressed={target()?.directory === directory && !target()?.createWorktree}
                data-home-worktree={directory}
                onClick={() => void choose(project()!, directory)}
              >
                <strong>
                  {directory === project()!.directory ? copy.mainWorktree : directoryName(directory)}
                  {target()?.directory === directory && !target()?.createWorktree && branch() ? ` · ${branch()}` : ""}
                </strong>
                <small>{directory}</small>
              </button>
            )}
          </For>
          {/* branch() 非空说明 vcs.get 返回了分支，即这是个 Git 项目；非 Git 目录建不了工作树。 */}
          <Show when={branch() && project()!.id !== "global"}>
            <button
              type="button"
              aria-pressed={!!target()?.createWorktree}
              data-home-worktree="create"
              onClick={() => void choose(project()!, project()!.directory, true)}
            >
              <strong>{copy.createWorktree}</strong>
              <small>{copy.createWorktreeHint}</small>
            </button>
          </Show>
        </section>
      </Show>
    </div>
  )
  return (
    <section class="workbench-home" data-component="workbench-home" aria-label={t("catalog.workbench")}>
      <section class="workbench-home-compose" aria-label={t("sessions.new")}>
        <header class="workbench-home-hero">
          <WordmarkV2 class="workbench-wordmark" />
          <h1 data-slot="mode-title">{greeting()}</h1>
        </header>
        <Show
          when={draftKey()}
          keyed
          fallback={
            <div class="workbench-home-empty" data-state="empty">
              <p>{copy.noProjectHint}</p>
              <div class="workbench-home-empty-actions">
                {props.folderButton?.(copy.openFolderAction)}
                <Show when={props.projects.length > 0}>{projectControls(canDraft())}</Show>
                <Show when={!props.folderButton && !canDraft()}>
                  <button type="button" class="gui-v2-button" data-action="refresh-workbench-projects" onClick={props.onRefresh}>{t("retry")}</button>
                </Show>
                {props.resumeAction?.()}
              </div>
            </div>
          }
        >
          {(scope) => {
            const draftOwner = project()!
            const initialTarget = target()!
            const activeTarget = () => (draftKey() === scope && target()) || initialTarget
            return (
              <WorkspaceSessions
                client={props.client}
                serverKey={props.serverKey}
                eventSource={props.eventSource}
                mode="code"
                owner={draftOwner}
                sessionID="new"
                draftDirectory={initialTarget.directory}
                createWorktree={activeTarget().createWorktree}
                homeContext={projectControls}
                writeAttachment={props.writeAttachment}
                registerHandoff={props.registerHandoff}
                onUnauthorized={props.onUnauthorized}
              />
            )
          }}
        </Show>
        <Show when={draftKey()}>{props.resumeAction?.()}</Show>
        <Show when={folderError()}>
          <p role="alert">{copy.folderError}</p>
        </Show>
        <Show when={project()}>
          {(owner) => (
            <Show when={owner().id !== "global" && usableDirectory(owner().directory)}>
              <WorkbenchHomeImages
                client={props.client}
                projectID={owner().id}
                directory={owner().directory}
                onUnauthorized={props.onUnauthorized}
              />
            </Show>
          )}
        </Show>
      </section>
      <Show when={project()}>
        <aside class="workbench-home-usage" aria-label={copy.usage}>
          <WorkbenchUsage
            client={props.client}
            directory={target()?.directory ?? project()!.directory}
            locale={guiV2Locale}
            onUnauthorized={props.onUnauthorized}
          />
        </aside>
      </Show>
    </section>
  )
}
