import { Icon } from "@redcode-ai/ui/icon"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { createV2Tooltip } from "./v2-tooltip"
import { skillDeckT } from "./skill-deck.strings"
import "./skill-deck.css"

// 键与 V1 的 Persist.global("skill-deck") 分开：桌面写独立的 .dat，网页端前缀也不同，
// 两边各留各的最近/收藏，不互相迁移。
const STORAGE_NAME = "RedCode.gui-v2.skill-deck.dat"
const STORAGE_KEY = "skill-deck"
// 网页端沿用 Persist 的「storage 名:键」形状；桌面端同名 storage 由平台桥落盘。
export const SKILL_DECK_WEB_KEY = `${STORAGE_NAME}:${STORAGE_KEY}`
export const SKILL_DECK_LIMIT = 32

export type SkillCommand = {
  id: string
  source?: string
  trigger: string
  title: string
  description?: string
}

export type SkillDeckSaved = {
  recent: string[]
  favorites: string[]
}

const filters = ["all", "recent", "favorites", "command", "skill"] as const
type SkillFilter = (typeof filters)[number]

const EMPTY: SkillDeckSaved = { recent: [], favorites: [] }

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || !item || seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length === SKILL_DECK_LIMIT) break
  }
  return result
}

export function normalizeSkillDeckSaved(value: unknown): SkillDeckSaved {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...EMPTY }
  const entry = value as { recent?: unknown; favorites?: unknown }
  return { recent: stringList(entry.recent), favorites: stringList(entry.favorites) }
}

export function pushSkillRecent(recent: readonly string[], id: string) {
  return [id, ...recent.filter((item) => item !== id)].slice(0, SKILL_DECK_LIMIT)
}

export function toggleSkillFavorite(favorites: readonly string[], id: string) {
  return favorites.includes(id)
    ? favorites.filter((item) => item !== id)
    : [id, ...favorites].slice(0, SKILL_DECK_LIMIT)
}

/** 插入只补命令本身和末尾空格，光标停在参数前；服务端调用仍由用户显式发送触发。 */
export function insertSkillText(trigger: string) {
  const text = `/${trigger} `
  return { text, caret: text.length }
}

function storage() {
  return workspaceSettingsPlatform().storage?.(STORAGE_NAME)
}

export async function readSkillDeckSaved(): Promise<SkillDeckSaved> {
  let raw: string | null = null
  try {
    const store = storage()
    if (store) raw = await store.getItem(STORAGE_KEY)
    else if (typeof localStorage !== "undefined") raw = localStorage.getItem(SKILL_DECK_WEB_KEY)
  } catch {
    return { ...EMPTY }
  }
  if (!raw) return { ...EMPTY }
  try {
    return normalizeSkillDeckSaved(JSON.parse(raw))
  } catch {
    return { ...EMPTY }
  }
}

export async function writeSkillDeckSaved(value: SkillDeckSaved) {
  const raw = JSON.stringify(normalizeSkillDeckSaved(value))
  try {
    const store = storage()
    if (store) {
      await store.setItem(STORAGE_KEY, raw)
      return
    }
    if (typeof localStorage !== "undefined") localStorage.setItem(SKILL_DECK_WEB_KEY, raw)
  } catch {
    // 最近/收藏只是便利数据；写入失败不影响本次会话里的选择。
  }
}

/** 与斜杠补全共享目录命令表。选择只编辑草稿，保留显式发送。 */
export function SkillDeck(props: {
  commands: readonly SkillCommand[]
  loaded: readonly string[]
  canInsert: boolean
  starters?: readonly { label: string; prompt: string }[]
  onStarter?: (text: string) => void
  files?: { label: string; render: (close: () => void) => JSX.Element }
  withDraft?: boolean
  showLabel?: boolean
  onFile?: () => void
  onRetry?: () => void
  onInsert: (command: SkillCommand) => void
}) {
  const [panel, setPanel] = createStore({ open: false, files: false, query: "", filter: "all" as SkillFilter })
  const [saved, setSaved] = createStore<SkillDeckSaved>({ recent: [], favorites: [] })
  const [search, setSearch] = createSignal<HTMLInputElement>()
  const triggerTip = createV2Tooltip({ label: () => skillDeckT(panel.open ? "close" : "hint") })
  const [placement, setPlacement] = createSignal<{ below: boolean; height: number }>()
  let root: HTMLDivElement | undefined
  let trigger: HTMLButtonElement | undefined
  let disposed = false
  let touched = false
  let writeChain: Promise<void> = Promise.resolve()

  onMount(() => {
    void readSkillDeckSaved().then((next) => {
      // 读盘返回前用户已经操作过：以内存里的新选择为准，迟到的旧快照不能盖回去。
      if (disposed || touched) return
      setSaved(next)
    })
    const pointer = (event: PointerEvent) => {
      if (!panel.open || !root || !(event.target instanceof Node)) return
      if (!root.contains(event.target)) setPanel("open", false)
    }
    const key = (event: KeyboardEvent) => {
      if (!panel.open || event.key !== "Escape" || event.defaultPrevented || isImeKey(event)) return
      const restore = root?.contains(document.activeElement)
      setPanel("open", false)
      if (restore) {
        event.preventDefault()
        trigger?.focus({ preventScroll: true })
      }
    }
    document.addEventListener("pointerdown", pointer)
    document.addEventListener("keydown", key)
    onCleanup(() => {
      disposed = true
      document.removeEventListener("pointerdown", pointer)
      document.removeEventListener("keydown", key)
    })
  })

  createEffect(
    on(
      () => panel.open,
      (open) => {
        if (!open) return
        const fit = () => {
          const area = root?.closest(".session-reader-compose-shell")?.getBoundingClientRect() ?? trigger?.getBoundingClientRect()
          if (!area) return
          const top = document.querySelector(".gui-v2-header")?.getBoundingClientRect().bottom ?? 0
          const above = area.top - top - 16
          const below = window.innerHeight - (trigger?.getBoundingClientRect().bottom ?? area.bottom) - 16
          setPlacement({ below: below > above && above < 300, height: Math.max(96, above < 300 ? Math.max(above, below) : above) })
        }
        fit()
        window.addEventListener("resize", fit)
        onCleanup(() => window.removeEventListener("resize", fit))
        queueMicrotask(() => search()?.focus({ preventScroll: true }))
      },
    ),
  )

  // 关闭时不订阅会话窗口；打开后仍即时反映已完成的 skill。
  const loaded = createMemo(() => (panel.open ? props.loaded : []))
  const skills = createMemo(() => props.commands)
  const visible = createMemo(() => {
    const query = panel.query.trim().toLocaleLowerCase()
    const filter = panel.filter
    const byId = new Map(skills().map((item) => [item.id, item]))
    const ordered = filter === "all" ? new Set([...saved.favorites, ...saved.recent, ...byId.keys()])
      : filter === "skill" || filter === "command" ? byId.keys() : saved[filter]
    const list: SkillCommand[] = []
    for (const id of ordered) {
      const item = byId.get(id)
      if (!item || (filter === "skill" && item.source !== "skill") || (filter === "command" && item.source === "skill")) continue
      if (`/${item.title} ${item.description ?? ""}`.toLocaleLowerCase().includes(query)) list.push(item)
    }
    return list
  })

  function persist(next: SkillDeckSaved) {
    writeChain = writeChain.then(() => writeSkillDeckSaved(next)).catch(() => undefined)
  }

  function toggleFavorite(command: SkillCommand) {
    touched = true
    const favorites = toggleSkillFavorite(saved.favorites, command.id)
    setSaved("favorites", favorites)
    persist({ recent: saved.recent.slice(), favorites })
  }

  function insert(command: SkillCommand) {
    if (!props.canInsert) return
    touched = true
    const recent = pushSkillRecent(saved.recent, command.id)
    setSaved("recent", recent)
    persist({ recent, favorites: saved.favorites.slice() })
    setPanel("open", false)
    // 与 V1 一致：面板收起后交回输入框，由用户检查参数再发送。
    queueMicrotask(() => props.onInsert(command))
  }

  function toggle() {
    setPanel({ open: !panel.open, files: false })
    if (!panel.open) setPanel({ query: "", filter: "all" })
  }

  return (
    <div class="gui-v2-skill-deck" ref={root}>
      <button
        type="button"
        class="reader-accessory-button"
        aria-label={skillDeckT("title")}
        ref={trigger}
        data-action="prompt-skills"
        data-labelled={props.showLabel || undefined}
        aria-expanded={panel.open}
        aria-haspopup="dialog"
        {...triggerTip.trigger}
        onClick={toggle}
      >
        <Icon name="bullet-list" size="small" />
        <Show when={props.showLabel}><span>{skillDeckT("title")}</span></Show>
      </button>
      {triggerTip.tooltip()}
      <Show when={panel.open}>
        <div class="gui-v2-skill-deck-panel" role="dialog" aria-label={skillDeckT("title")}
          data-below={placement()?.below || undefined} style={{ "--available": placement() ? `${placement()!.height}px` : undefined }}>
          <input
            ref={setSearch}
            type="search"
            class="gui-v2-skill-deck-search"
            data-action="prompt-skills-search"
            aria-label={skillDeckT("search")}
            placeholder={skillDeckT("search")}
            value={panel.query}
            onInput={(event) => setPanel("query", event.currentTarget.value)}
          />
          <div class="gui-v2-skill-deck-filters">
            <For each={filters}>
              {(filter) => (
                <button
                  type="button"
                  class="gui-v2-skill-deck-filter"
                  data-action="prompt-skills-filter"
                  data-filter={filter}
                  aria-pressed={panel.filter === filter}
                  onClick={() => setPanel("filter", filter)}
                >
                  {skillDeckT(filter)}
                </button>
              )}
            </For>
            <Show when={props.files}>
              {(files) => (
                <button type="button" class="gui-v2-skill-deck-filter" aria-pressed={panel.files}
                  onClick={() => setPanel("files", !panel.files)}>{files().label}</button>
              )}
            </Show>
            <Show when={props.onFile}>
              <button type="button" class="gui-v2-skill-deck-filter" data-action="quick-file"
                onClick={() => { setPanel("open", false); props.onFile?.() }}>{skillDeckT("file")}</button>
            </Show>
          </div>
          <Show when={panel.files && props.files}>
            {(files) => files().render(() => setPanel("open", false))}
          </Show>
          <Show when={!panel.files && panel.filter === "all" && !panel.query && props.starters?.length}>
            <div class="gui-v2-skill-deck-filters">
              <For each={props.starters}>
                {(item) => (
                  <button type="button" class="gui-v2-skill-deck-filter" data-action="seed-session-starter"
                    onClick={() => { setPanel("open", false); props.onStarter?.(item.prompt) }}>{item.label}</button>
                )}
              </For>
            </div>
          </Show>
          <Show when={props.onRetry}>
            <button type="button" class="gui-v2-skill-deck-filter" onClick={() => props.onRetry?.()}>{skillDeckT("retry")}</button>
          </Show>
          <Show when={loaded().length > 0}>
            <p class="gui-v2-skill-deck-loaded" data-slot="skill-deck-loaded">
              {skillDeckT("loaded")}: {loaded().join(" · ")}
            </p>
          </Show>
          <div class="gui-v2-skill-deck-list">
            <For each={visible()} fallback={<p class="gui-v2-skill-deck-empty">{skillDeckT("empty")}</p>}>
              {(command) => {
                const descriptionTip = createV2Tooltip({ label: () => command.description })
                const favoriteTip = createV2Tooltip({
                  label: () => skillDeckT(saved.favorites.includes(command.id) ? "favorited" : "favorite"),
                })
                return (
                  <div class="gui-v2-skill-deck-item" data-skill={command.id}>
                    <div class="gui-v2-skill-deck-copy">
                      <strong>/{command.title}</strong>
                      <small>{command.source === "mcp" ? "MCP" : skillDeckT(command.source === "skill" ? "skill" : "command")}</small>
                      <Show when={command.description}>
                        {(description) => <p {...descriptionTip.trigger}>{description()}</p>}
                      </Show>
                      {descriptionTip.tooltip()}
                    </div>
                    <div class="gui-v2-skill-deck-actions">
                      <button
                        type="button"
                        class="gui-v2-skill-deck-star"
                        data-action="prompt-skills-favorite"
                        aria-pressed={saved.favorites.includes(command.id)}
                        aria-label={`${skillDeckT("favorite")}: ${command.title}`}
                        {...favoriteTip.trigger}
                        onClick={() => toggleFavorite(command)}
                      >
                        {saved.favorites.includes(command.id) ? "★" : "☆"}
                      </button>
                      {favoriteTip.tooltip()}
                      <button
                        type="button"
                        class="gui-v2-skill-deck-insert"
                        data-action="prompt-skills-insert"
                        disabled={!props.canInsert}
                        onClick={() => insert(command)}
                      >
                        {skillDeckT(props.withDraft ? "args" : "insert")}
                      </button>
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
          <p class="gui-v2-skill-deck-hint" data-slot="skill-deck-hint">
            {skillDeckT(props.canInsert ? props.withDraft ? "preview" : "hint" : "draft")}
          </p>
        </div>
      </Show>
    </div>
  )
}
