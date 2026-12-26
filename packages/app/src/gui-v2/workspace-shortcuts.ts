import { isImeKey } from "@redcode-ai/ui/hooks"
import { formatKeybind, matchKeybind, parseKeybind, type Keybind } from "@/context/command"
import type { useSettings } from "@/context/settings"
import { createSignal, onCleanup } from "solid-js"

const mac = typeof navigator === "object" && /(Mac|iPod|iPhone|iPad)/.test(navigator.platform)

export const searchShortcut = {
  id: "v2.session.search",
  label: "settings.keys.search",
  defaultKey: mac ? "mod+k,ctrl+k" : "mod+k,meta+k",
} as const
export const terminalShortcut = {
  id: "terminal.toggle",
  label: "settings.keys.terminal",
  defaultKey: "ctrl+`",
} as const
export const attachShortcut = { id: "file.attach", label: "settings.keys.attach", defaultKey: "mod+u" } as const
export const computerShortcut = { id: "v2.computer.open", label: "settings.keys.computer", defaultKey: "mod+shift+u" } as const
export const voiceShortcut = { id: "v2.voice.toggle", label: "settings.keys.voice", defaultKey: "mod+shift+m" } as const
export const workspaceShortcuts = [searchShortcut, terminalShortcut, attachShortcut, computerShortcut, voiceShortcut] as const

export const sendShortcutID = "v2.prompt.send"

type Shortcut = (typeof workspaceShortcuts)[number]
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
    "alt+space,ctrl+space",
    "mod+shift+i,mod+shift+j,mod+shift+c",
  ].join(","),
)

function sameKey(a: Keybind, b: Keybind) {
  return a.key === b.key && a.ctrl === b.ctrl && a.meta === b.meta && a.shift === b.shift && a.alt === b.alt
}

export function isWorkspaceBinding(value: string) {
  if (value === "none") return true
  return (
    !!value &&
    parseKeybind(value).every(
      (key) =>
        (key.ctrl || key.meta || key.alt) &&
        (key.key.length === 1 || ["comma", "plus", "space"].includes(key.key)) &&
        !reserved.some((item) => sameKey(key, item)),
    )
  )
}

function override(id: string) {
  const store = keybinds()
  return store && store !== "loading" ? store.get(id) : undefined
}

export function workspaceBinding(shortcut: Shortcut) {
  const value = override(shortcut.id)
  if (typeof value === "string" && isWorkspaceBinding(value)) return value
  // A previously customized key must not start the microphone or open a new panel on upgrade.
  if (shortcut === voiceShortcut || shortcut === computerShortcut) {
    const [key] = parseKeybind(shortcut.defaultKey)
    if (key && workspaceShortcuts.some((item) => parseKeybind(override(item.id) ?? "").some((k) => sameKey(k, key))))
      return "none"
  }
  return shortcut.defaultKey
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

function canDispatch(event: KeyboardEvent) {
  return keybinds() !== "loading" && !event.defaultPrevented && !event.repeat && !isTypingKey(event)
}

export function matchesSendShortcut(event: KeyboardEvent) {
  return event.key === "Enter" && canDispatch(event) && matchKeybind(parseKeybind(workspaceSendBinding()), event)
}

export function matchesWorkspaceShortcut(shortcut: Shortcut, event: KeyboardEvent) {
  if (!(event.ctrlKey || event.altKey || event.metaKey) || !canDispatch(event)) return false
  if (!matchKeybind(parseKeybind(workspaceBinding(shortcut)), event)) return false
  if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"]')) return false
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
