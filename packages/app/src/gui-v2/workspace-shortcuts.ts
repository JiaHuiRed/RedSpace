import { isImeKey } from "@redcode-ai/ui/hooks"
import { formatKeybind, IS_MAC, matchKeybind, parseKeybind, sameKey } from "@/context/command"
import type { useSettings } from "@/context/settings"
import { createMemo, createSignal, onCleanup } from "solid-js"

export const searchShortcut = {
  id: "v2.session.search",
  label: "settings.keys.search",
  defaultKey: IS_MAC ? "mod+k,ctrl+k" : "mod+k,meta+k",
} as const
export const terminalShortcut = {
  id: "terminal.toggle",
  label: "settings.keys.terminal",
  defaultKey: "ctrl+`",
} as const
export const attachShortcut = { id: "file.attach", label: "settings.keys.attach", defaultKey: "mod+u" } as const
export const computerShortcut = { id: "v2.computer.open", label: "settings.keys.computer", defaultKey: "mod+shift+u" } as const
export const voiceShortcut = { id: "v2.voice.toggle", label: "settings.keys.voice", defaultKey: "mod+shift+m" } as const
export const approveKey = { id: "v2.approve", label: "settings.keys.approve", defaultKey: "mod+enter" } as const
export const focusRequestKey = { id: "v2.focusRequest", label: "settings.keys.focusRequest", defaultKey: "mod+shift+y" } as const
export const cycleEffortKey = { id: "v2.cycleEffort", label: "settings.keys.cycleEffort", defaultKey: "mod+shift+d" } as const
export const lastEffortKey = { id: "v2.lastEffort", label: "settings.keys.lastEffort", defaultKey: "mod+alt+d" } as const
export const switchTabKey = { id: "v2.switchTab", label: "settings.keys.switchTab", defaultKey: "mod+alt+j" } as const
export const queueOnceKey = { id: "v2.queueOnce", label: "settings.keys.queueOnce", defaultKey: "mod+shift+e" } as const
export const findTextKey = { id: "v2.findText", label: "settings.keys.findText", defaultKey: "mod+shift+k" } as const
export const nextMatchKey = { id: "v2.nextMatch", label: "settings.keys.nextMatch", defaultKey: "mod+g" } as const
export const previousMatchKey = { id: "v2.previousMatch", label: "settings.keys.previousMatch", defaultKey: "mod+shift+g" } as const
export const previousTurnKey = { id: "v2.previousTurn", label: "settings.keys.previousTurn", defaultKey: "mod+alt+[" } as const
export const nextTurnKey = { id: "v2.nextTurn", label: "settings.keys.nextTurn", defaultKey: "mod+alt+]" } as const
export const focusDraftKey = { id: "v2.focusDraft", label: "settings.keys.focusDraft", defaultKey: "mod+alt+m" } as const
export const chooseModelKey = { id: "v2.chooseModel", label: "settings.keys.chooseModel", defaultKey: "mod+'" } as const
export const chooseModeKey = { id: "v2.chooseMode", label: "settings.keys.chooseMode", defaultKey: "mod+." } as const
export const newDraftKey = { id: "v2.newDraft", label: "settings.keys.newDraft", defaultKey: "mod+alt+n" } as const
export const prevSessionKey = { id: "v2.prevSession", label: "settings.keys.prevSession", defaultKey: "alt+arrowup" } as const
export const nextSessionKey = { id: "v2.nextSession", label: "settings.keys.nextSession", defaultKey: "alt+arrowdown" } as const
export const prevUnreadKey = { id: "v2.prevUnread", label: "settings.keys.prevUnread", defaultKey: "shift+alt+arrowup" } as const
export const nextUnreadKey = { id: "v2.nextUnread", label: "settings.keys.nextUnread", defaultKey: "shift+alt+arrowdown" } as const
export const prevProjectKey = { id: "v2.prevProject", label: "settings.keys.prevProject", defaultKey: "mod+alt+arrowup" } as const
export const nextProjectKey = { id: "v2.nextProject", label: "settings.keys.nextProject", defaultKey: "mod+alt+arrowdown" } as const
export const quickFileKey = { id: "v2.quickFile", label: "settings.keys.quickFile", defaultKey: "mod+alt+p" } as const
export const paletteKey = { id: "v2.palette", label: "settings.keys.palette", defaultKey: "mod+shift+p" } as const
export const previousImageKey = { id: "v2.previousImage", label: "settings.keys.previousImage", defaultKey: "mod+alt+arrowleft" } as const
export const nextImageKey = { id: "v2.nextImage", label: "settings.keys.nextImage", defaultKey: "mod+alt+arrowright" } as const
export const musicToggleKey = { id: "v2.musicToggle", label: "settings.keys.musicToggle", defaultKey: "none" } as const
export const musicPrevKey = { id: "v2.musicPrev", label: "settings.keys.musicPrev", defaultKey: "none" } as const
export const musicNextKey = { id: "v2.musicNext", label: "settings.keys.musicNext", defaultKey: "none" } as const
export const workspaceShortcuts = [
  searchShortcut, terminalShortcut, attachShortcut, computerShortcut,
  approveKey,
  focusRequestKey,
  cycleEffortKey,
  lastEffortKey,
  switchTabKey,
  queueOnceKey,
  findTextKey,
  nextMatchKey,
  previousMatchKey,
  previousTurnKey,
  nextTurnKey,
  focusDraftKey,
  chooseModelKey,
  chooseModeKey,
  newDraftKey,
  prevSessionKey,
  nextSessionKey,
  prevUnreadKey,
  nextUnreadKey,
  prevProjectKey,
  nextProjectKey,
  quickFileKey,
  paletteKey,
  previousImageKey,
  nextImageKey,
  musicToggleKey,
  musicPrevKey,
  musicNextKey,
  voiceShortcut,
] as const

export const sendShortcutID = "v2.prompt.send"

export type Shortcut = (typeof workspaceShortcuts)[number]
type Keybinds = ReturnType<typeof useSettings>["keybinds"]

// The rail's settings island owns the existing settings.v3 store. Before its
// desktop read finishes, do not interpret Enter using a possibly wrong default.
const [keybinds, setWorkspaceKeybinds] = createSignal<Keybinds | "loading">()
export { setWorkspaceKeybinds }

// Leave text editing and native application/window controls to the host.
const reserved = parseKeybind(
  [
    "mod+a,mod+c,mod+v,mod+x,mod+z,mod+shift+z,mod+y",
    "mod+w,mod+q,mod+n,mod+shift+n,mod+r,mod+shift+r,mod+l,mod+f,mod+p,mod+s,mod+t,mod+shift+t",
    "mod+0,mod+plus,mod+shift+plus,mod+=,mod+-",
    "alt+space,ctrl+space,mod+enter,mod+shift+enter",
    "mod+shift+i,mod+shift+j,mod+shift+c",
  ].join(","),
)

export function isWorkspaceBinding(value: string) {
  if (value === "none" || value === "mod+alt+enter") return true
  return (
    !!value &&
    parseKeybind(value).every(
      (key) =>
        (key.ctrl || key.meta || key.alt) &&
        (key.key.length === 1 || ["comma", "plus", "space", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key.key)) &&
        !reserved.some((item) => sameKey(key, item)),
    )
  )
}

function override(id: string) {
  const store = keybinds()
  return store && store !== "loading" ? store.get(id) : undefined
}

export function defaultBinding(shortcut: Shortcut, send = workspaceSendBinding()) {
  return shortcut === approveKey && send === "mod+enter" ? "mod+alt+enter" : shortcut.defaultKey
}

export function workspaceBinding(shortcut: Shortcut) {
  const value = override(shortcut.id)
  if (typeof value === "string" && isWorkspaceBinding(value)) return value
  // An existing custom binding always wins over a newly introduced default.
  const fallback = defaultBinding(shortcut)
  if (shortcut !== searchShortcut && shortcut !== terminalShortcut && shortcut !== attachShortcut) {
    const [key] = parseKeybind(fallback)
    if (key && workspaceShortcuts.some((item) => parseKeybind(override(item.id) ?? "").some((k) => sameKey(k, key))))
      return "none"
  }
  return fallback
}

export function workspaceBindingConflict(shortcut: Shortcut, value: string) {
  const keys = parseKeybind(value)
  return workspaceShortcuts.find(
    (other) =>
      other.id !== shortcut.id &&
      parseKeybind(workspaceBinding(other)).some((claimed) => keys.some((key) => sameKey(claimed, key))),
  )
}

export function workspaceSendBinding() {
  return override(sendShortcutID) === "mod+enter" ? "mod+enter" : "enter"
}

export function isTypingKey(event: KeyboardEvent) {
  return isImeKey(event) || event.getModifierState("AltGraph")
}

export function canDispatch(event: KeyboardEvent) {
  return keybinds() !== "loading" && document.hasFocus() && !event.defaultPrevented && !event.repeat && !isTypingKey(event)
}

export function matchesSendShortcut(event: KeyboardEvent) {
  return event.key === "Enter" && canDispatch(event) && matchKeybind(parseKeybind(workspaceSendBinding()), event)
}

export function overlayOpen() {
  return !!document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"], [role="menu"]:not([hidden]), .gui-v2-choice-popover')
}

// A non-modal search or reply menu can outlive focus in its own controls.
// Consume one Escape at document level, before the window's permission handler.
const draftLayers: (() => boolean)[] = []
function dismissFromDraft(event: KeyboardEvent) {
  if (event.key !== "Escape" || !canDispatch(event) || overlayOpen()) return
  const target = document.activeElement
  if (target !== document.body && !target?.matches('textarea[data-slot="draft"]:not([data-composing])')) return
  for (let i = draftLayers.length - 1; i >= 0; i--) {
    if (!draftLayers[i]!()) continue
    event.preventDefault()
    break
  }
}

export function bindDraftEscape(element: () => HTMLElement | undefined, close: () => void) {
  const dismiss = () => {
    const node = element()
    if (!node?.getClientRects().length) return false
    const reader = node.closest('[data-component="session-reader"]')
    if (reader && document.activeElement !== document.body && !reader.contains(document.activeElement)) return false
    close()
    return true
  }
  if (!draftLayers.length) document.addEventListener("keydown", dismissFromDraft)
  draftLayers.push(dismiss)
  onCleanup(() => {
    draftLayers.splice(draftLayers.indexOf(dismiss), 1)
    if (!draftLayers.length) document.removeEventListener("keydown", dismissFromDraft)
  })
}

// Locating a card is safe from the title and navigation. Deciding still requires reader focus.
export function requestCardsFrom(origin: Element | null) {
  if (origin?.closest('[data-slot="terminal"], [data-composing], [data-slot="queue-editor"], #dock-temporary')) return []
  const reader = origin?.closest('[data-component="session-reader"]') ??
    document.querySelector(origin?.closest("#daily-dock") ? "#dock-daily [data-component=session-reader]" : "main [data-component=session-reader]")
  if (!reader || reader.querySelector('[data-slot="composer-completion"]')) return []
  return Array.from(reader.querySelectorAll<HTMLElement>(".session-controls-card")).filter((card) => card.getClientRects().length)
}

type Action = (event?: KeyboardEvent) => boolean | void
const active = new Map<Shortcut, Set<Action>>()

export function runWorkspaceAction(shortcut: Shortcut) {
  for (const run of active.get(shortcut) ?? []) if (run() !== false) return true
  return false
}

export function bindShortcut(shortcut: Shortcut, run: Action) {
  const actions = active.get(shortcut) ?? new Set<Action>()
  actions.add(run)
  active.set(shortcut, actions)
  const keys = createMemo(() => parseKeybind(workspaceBinding(shortcut)))
  const keydown = (event: KeyboardEvent) => {
    if (!matchesWorkspaceShortcut(shortcut, event, keys())) return
    if (run(event) !== false) event.preventDefault()
  }
  window.addEventListener("keydown", keydown)
  onCleanup(() => {
    actions.delete(run)
    if (!actions.size) active.delete(shortcut)
    window.removeEventListener("keydown", keydown)
  })
}

const navigationKeys = new Set<Shortcut>([
  prevSessionKey, nextSessionKey, prevUnreadKey, nextUnreadKey, prevProjectKey, nextProjectKey, newDraftKey, switchTabKey,
])

export function completionBlocksNavigation() {
  return !!document.querySelector('[data-slot="composer-completion"]:not([data-passive])')
}

function localNavigation(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  if (target.closest('#daily-dock, .side-chat, [data-composing], [data-component="session-search"], [data-slot="terminal"]')) return true
  if (target.closest('input, select, textarea, [contenteditable="true"], [role="combobox"]') &&
      !target.matches('textarea[data-slot="draft"]')) return true
  return completionBlocksNavigation()
}

export function matchesWorkspaceShortcut(shortcut: Shortcut, event: KeyboardEvent, keys?: ReturnType<typeof parseKeybind>) {
  if (!(event.ctrlKey || event.altKey || event.metaKey) || !canDispatch(event)) return false
  if (!matchKeybind(keys ?? parseKeybind(workspaceBinding(shortcut)), event)) return false
  if (overlayOpen() || (navigationKeys.has(shortcut) && localNavigation(event.target))) return false
  return (
    shortcut.id === terminalShortcut.id ||
    !(event.target instanceof Element && event.target.closest('[data-slot="terminal"]'))
  )
}

export { formatKeybind as shortcutLabel }

export function bindAccessoryShortcut(button: HTMLButtonElement, shortcut: Shortcut) {
  const keydown = (event: KeyboardEvent) => {
    if (button.disabled || !button.isConnected || !matchesWorkspaceShortcut(shortcut, event)) return
    if (button.closest("[inert], [hidden]") || !button.getClientRects().length) return
    event.preventDefault()
    button.click()
  }
  window.addEventListener("keydown", keydown)
  onCleanup(() => window.removeEventListener("keydown", keydown))
}

export function shortcutTooltip(label: string, shortcut: Shortcut) {
  const key = formatKeybind(workspaceBinding(shortcut))
  return key ? `${label} · ${key}` : label
}

export function shortcutAria(value: string) {
  const names: Record<string, string> = { comma: ",", space: "Space", plus: "Plus", enter: "Enter" }
  return (
    parseKeybind(value)
      .map(({ ctrl, alt, shift, meta, key }) =>
        [ctrl && "Control", alt && "Alt", shift && "Shift", meta && "Meta", names[key] ?? key.toUpperCase()]
          .filter(Boolean)
          .join("+"),
      )
      .join(" ") || undefined
  )
}
