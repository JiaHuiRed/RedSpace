import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { CompanionAvatar } from "./companion-actions"
import { DailyConversation } from "./daily-conversation"
import { DailyGreeting } from "./daily-controls"
import type { DesktopLifecycle } from "./desktop-lifecycle"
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
  readHomePlace,
  usableDirectory,
  workbenchLabels,
  writeHomePlace,
  type HomeDraftTarget,
} from "./workbench-home-data"
import "./workbench-home.css"

const copy = workbenchLabels(guiV2Locale)
const zh = guiV2Locale === "zh"
const manage = zh ? "管理伙伴" : "Manage companions"
const pickerCopy = {
  zh: { title: "选择工作区", current: "当前工作区", count: (n: number) => `${n} 个项目` },
  en: { title: "Choose a workspace", current: "Current workspace", count: (n: number) => `${n} ${n === 1 ? "project" : "projects"}` },
}[guiV2Locale]

export type WorkbenchSelection = { project: WorkspaceEntry; target?: HomeDraftTarget }

export function WorkbenchHome(props: {
  client: OpencodeClient
  onReady?: () => void
  serverKey: string
  serverUrl?: string
  desktop: DesktopLifecycle
  workspaceHistory: WorkspaceHistory
  eventSource?: WorkspaceEventSource
  mode: ProductMode
  companions: WorkspaceEntry[]
  companion?: WorkspaceEntry
  onManageCompanions: () => void
  initialSegment?: string
  onDailyChange: (segment: { companion: WorkspaceEntry; id: string }) => void
  projectID?: string
  draftID?: string
  draftDirectory?: string
  projects: WorkspaceEntry[]
  projectsStatus: "loading" | "error" | "ready"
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
  const [menu, setMenu] = createSignal<"companions" | "projects" | "trees">()
  const [query, setQuery] = createSignal("")
  const [allProjects, setAllProjects] = createSignal(false)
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
  const companionMenuID = createUniqueId()
  let picker: HTMLElement | undefined
  let trigger: HTMLButtonElement | undefined
  let choiceGeneration = 0
  const chatting = () => props.mode === "chat"
  const project = createMemo(
    () => chatting() ? undefined :
      props.projects.find((item) => item.id === (props.projectID ?? choice()?.projectID)) ??
      props.projects.find((item) => item.id !== "global" && usableDirectory(item.directory)) ??
      props.projects[0],
  )
  createEffect(on([() => props.mode, () => props.projectID, () => props.draftID], ([, id, draft]) => {
    // A routed project is also the target when the user returns to the unscoped home.
    choiceGeneration++
    close()
    const owner = project()
    if (!id || owner?.id !== id || (!draft && choice()?.projectID === id)) return
    const next = { projectID: id, directory: props.draftDirectory ?? owner.directory, sessionID: draft ?? "new", createWorktree: false }
    writeHomePlace(props.serverKey, next)
    setChoice(next)
  }))
  const target = createMemo<HomeDraftTarget | undefined>(() => {
    const owner = project()
    if (!owner) return
    if (props.draftID) {
      const directory = props.draftDirectory ?? owner.directory
      if (usableDirectory(directory)) return { ownerID: owner.id, directory, sessionID: props.draftID }
      return
    }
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
  const projectLabel = () => project()?.title ?? (zh ? pickerCopy.title : "Workspace")
  const companionLabel = () => {
    if (!chatting()) return zh ? "日常" : "Chat"
    return props.companion?.title ?? t("catalog.people")
  }
  const canPickCompanion = () => props.companions.length > 0 && (chatting() || !props.companion)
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
  function toggle(next: "companions" | "projects" | "trees", button: HTMLButtonElement) {
    trigger = button
    setQuery("")
    setAllProjects(false)
    setMenu(menu() === next ? undefined : next)
  }
  createEffect(() => {
    const anchor = trigger?.parentElement
    if (!menu() || !anchor) return
    const pane = anchor.closest<HTMLElement>(".gui-v2-main")
    if (!pane) return
    // The same picker opens inside the centered welcome and above a live conversation's footer.
    const fit = () => {
      const bounds = pane.getBoundingClientRect()
      const box = anchor.getBoundingClientRect()
      const above = box.top - bounds.top
      const below = bounds.bottom - box.bottom
      anchor.toggleAttribute("data-above", above >= below)
      anchor.style.setProperty("--project-picker-room", `${Math.max(160, Math.max(above, below) - 20)}px`)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(pane)
    observer.observe(anchor)
    pane.addEventListener("scroll", fit)
    window.addEventListener("resize", fit)
    onCleanup(() => {
      observer.disconnect()
      pane.removeEventListener("scroll", fit)
      window.removeEventListener("resize", fit)
    })
  })
  createEffect(() => {
    if (!menu()) return
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !trigger?.parentElement?.contains(e.target)) close()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isTypingKey(e) || document.querySelector("dialog[open]")) return
      e.preventDefault()
      close(true)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape, true)
    })
  })
  async function choose(owner: WorkspaceEntry, directory = owner.directory, createWorktree = false) {
    const id = ++choiceGeneration
    setFolderError(false)
    close()
    if (chatting() || (props.projectID && owner.id !== props.projectID)) {
      location.hash = workspaceHref("code", owner.id)
      return
    }
    let sessionID = "new"
    if (directory !== owner.directory) {
      try {
        sessionID = await props.rememberFolder(owner.id, directory)
      } catch {
        if (id === choiceGeneration) setFolderError(true)
        return
      }
    }
    if (id !== choiceGeneration) return
    // 选择新工作树只记意图，首发时才创建目录。
    const next = { projectID: owner.id, directory, sessionID, createWorktree }
    writeHomePlace(props.serverKey, next)
    setChoice(next)
    props.workspaceHistory.record(owner.id)
    if (props.draftID) location.hash = workspaceHref("code", owner.id)
  }
  const locationPicker = () => (
    <div class="workbench-home-location">
      <button
        type="button"
        class="daily-target"
        data-action="choose-companion"
        data-selected={chatting() && props.companion ? "true" : undefined}
        aria-label={props.companion ? `${t("catalog.people")}: ${props.companion.title}` : props.companions.length ? t("catalog.people") : manage}
        aria-expanded={canPickCompanion() ? menu() === "companions" : undefined}
        aria-haspopup={!props.companions.length ? "dialog" : undefined}
        aria-controls={menu() === "companions" ? companionMenuID : undefined}
        onClick={(event) => {
          if (!props.companions.length) return props.onManageCompanions()
          if (!chatting() && props.companion) {
            location.hash = `#home/${encodeURIComponent(props.companion.id)}`
            return
          }
          toggle("companions", event.currentTarget)
        }}
      >
        <Show when={props.companion} fallback={<Icon name="speech-bubble" size="small" />}>
          {(person) => <CompanionAvatar client={props.client} companionID={person().id} soulID={person().detail} name={person().title} />}
        </Show>
        <span>{companionLabel()}</span>
        <Show when={canPickCompanion()}><Icon name="chevron-down" size="small" /></Show>
      </button>
      <Show when={menu() === "companions"}>
        <section class="workbench-home-menu workbench-home-options home-companions" id={companionMenuID}
          aria-label={t("catalog.companions")}
          ref={(el) => queueMicrotask(() => {
            if (el.isConnected) (el.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? el.querySelector("button"))?.focus({ preventScroll: true })
          })}>
          <For each={props.companions}>
            {(person) => (
              <button type="button" data-home-companion-id={person.id} aria-pressed={chatting() && person.id === props.companion?.id}
                onClick={() => {
                  close(true)
                  if (!chatting() || person.id !== props.companion?.id) location.hash = `#home/${encodeURIComponent(person.id)}`
                }}>
                <CompanionAvatar client={props.client} companionID={person.id} soulID={person.detail} name={person.title} />
                <span><strong>{person.title}</strong><small>{person.id}</small></span>
                <Show when={chatting() && person.id === props.companion?.id}><Icon name="check" /></Show>
              </button>
            )}
          </For>
          <button type="button" data-action="manage-companions" aria-haspopup="dialog" onClick={() => {
            close(true)
            props.onManageCompanions()
          }}><Icon name="settings-gear" />{manage}</button>
        </section>
      </Show>
      <button
        type="button"
        class="daily-workspace"
        data-action="choose-workspace"
        data-selected={!!target() || undefined}
        data-home-project=""
        aria-expanded={menu() === "projects"}
        aria-controls={menu() === "projects" ? projectMenuID : undefined}
        aria-label={project() ? `${copy.project}: ${projectLabel()}` : pickerCopy.title}
        data-v2-tooltip={project()?.directory || pickerCopy.title}
        onClick={(e) => toggle("projects", e.currentTarget)}
      >
        <Icon name="folder" />
        <span>{projectLabel()}</span>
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
            <For each={matches()} fallback={
              <Show when={props.projectsStatus !== "error"} fallback={
                <button type="button" onClick={props.onRefresh}>{t("error.list")} · {t("retry")}</button>
              }>
                <p data-state="no-matches">{props.projectsStatus === "loading" ? t("loading") : t(searching() ? "catalog.noMatches" : "empty.code")}</p>
              </Show>
            }>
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
  const homeControls = () => (
    <div class="workbench-home-context">
      {locationPicker()}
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
    </div>
  )
  const welcome = () => (
    <section class="daily-conversation" data-welcome data-new aria-label={t("sessions.new")}>
      <div class="gui-v2-title-row">
        <div class="daily-actions">
          {props.resumeAction?.()}
          <Show when={project()}>
            {(owner) => (
              <aside class="workbench-home-usage" aria-label={copy.usage}>
                <WorkbenchUsage
                  serverKey={props.serverKey}
                  projectID={owner().id}
                  client={props.client}
                  directory={target()?.directory ?? owner().directory}
                  locale={guiV2Locale}
                  onUnauthorized={props.onUnauthorized}
                />
              </aside>
            )}
          </Show>
        </div>
      </div>
      <Show when={folderError()}><p role="alert">{copy.folderError}</p></Show>
      <Show when={draftKey()} keyed fallback={
        <div class="workbench-home-empty" data-state="empty">
          <DailyGreeting />
          <Show when={!chatting()}><p>{copy.noProjectHint}</p></Show>
          {locationPicker()}
          <Show when={!chatting()}>
            {props.folderButton?.(copy.openFolderAction)}
            <Show when={!props.folderButton && !props.projects.length}>
              <button type="button" class="gui-v2-button" data-action="refresh-workbench-projects" onClick={props.onRefresh}>{t("retry")}</button>
            </Show>
          </Show>
        </div>
      }>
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
              homeContext={homeControls}
              writeAttachment={props.writeAttachment}
              registerHandoff={props.registerHandoff}
              onUnauthorized={props.onUnauthorized}
            />
          )
        }}
      </Show>
    </section>
  )
  return (
    <section class="workbench-home" data-component="workbench-home" aria-label={t("nav.home")}>
      <Show when={chatting() && props.companion} keyed fallback={welcome()}>
        {(person) => (
          <DailyConversation
            client={props.client}
            serverKey={props.serverKey}
            serverUrl={props.serverUrl}
            desktop={props.desktop}
            eventSource={props.eventSource}
            owner={person}
            resume={props.resumeAction?.()}
            homeContext={homeControls}
            writeAttachment={props.writeAttachment}
            initialSegment={props.initialSegment}
            onChange={(id) => props.onDailyChange({ companion: person, id })}
            onUnauthorized={props.onUnauthorized}
          />
        )}
      </Show>
    </section>
  )
}
