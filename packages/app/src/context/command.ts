import { dict as en } from "@/i18n/en"

export const IS_MAC = typeof navigator === "object" && /(Mac|iPod|iPhone|iPad)/.test(navigator.platform)

type KeyLabel = Extract<keyof typeof en, `common.key.${string}`>
const namedKeys: Record<string, KeyLabel> = {
  backspace: "common.key.backspace",
  delete: "common.key.delete",
  end: "common.key.end",
  enter: "common.key.enter",
  esc: "common.key.esc",
  escape: "common.key.esc",
  home: "common.key.home",
  insert: "common.key.insert",
  pagedown: "common.key.pageDown",
  pageup: "common.key.pageUp",
  space: "common.key.space",
  tab: "common.key.tab",
}

const symbols: Record<string, string> = {
  arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→", comma: ",", plus: "+",
}

// 录制和匹配必须用同一套键名，尤其是组合键的两个分隔符。
function normalizeKey(key: string) {
  if (key === ",") return "comma"
  if (key === "+") return "plus"
  if (key === " ") return "space"
  return key.toLowerCase()
}

export function recordKeybind(event: KeyboardEvent) {
  if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return
  const key = normalizeKey(event.key)
  if (!key) return
  return [
    (IS_MAC ? event.metaKey : event.ctrlKey) && "mod",
    IS_MAC && event.ctrlKey && "ctrl",
    !IS_MAC && event.metaKey && "meta",
    event.altKey && "alt",
    event.shiftKey && "shift",
    key,
  ].filter(Boolean).join("+")
}

interface Keybind {
  key: string
  ctrl: boolean
  meta: boolean
  shift: boolean
  alt: boolean
}

export function parseKeybind(config: string): Keybind[] {
  if (!config || config === "none") return []
  return config.split(",").map((combo) => {
    const kb = { key: "", ctrl: false, meta: false, shift: false, alt: false }
    for (const part of combo.trim().toLowerCase().split("+")) {
      if (part === "mod") kb[IS_MAC ? "meta" : "ctrl"] = true
      else if (part === "ctrl" || part === "control") kb.ctrl = true
      else if (part === "meta" || part === "cmd" || part === "command") kb.meta = true
      else if (part === "alt" || part === "option") kb.alt = true
      else if (part === "shift") kb.shift = true
      else kb.key = part
    }
    return kb
  })
}

export function sameKey(a: Keybind, b: Keybind) {
  return a.key === b.key && a.ctrl === b.ctrl && a.meta === b.meta && a.shift === b.shift && a.alt === b.alt
}

export function matchKeybind(keybinds: Keybind[], event: KeyboardEvent): boolean {
  const key = {
    key: normalizeKey(event.key),
    ctrl: !!event.ctrlKey,
    meta: !!event.metaKey,
    shift: !!event.shiftKey,
    alt: !!event.altKey,
  }
  return keybinds.some((kb) => sameKey(kb, key))
}

export function formatKeybind(config: string, t: (key: KeyLabel) => string = (key) => en[key]): string {
  const [kb] = parseKeybind(config)
  if (!kb) return ""
  const parts: string[] = []
  if (kb.ctrl) parts.push(IS_MAC ? "⌃" : t("common.key.ctrl"))
  if (kb.alt) parts.push(IS_MAC ? "⌥" : t("common.key.alt"))
  if (kb.shift) parts.push(IS_MAC ? "⇧" : t("common.key.shift"))
  if (kb.meta) parts.push(IS_MAC ? "⌘" : t("common.key.meta"))
  const key = kb.key
  if (key) {
    const named = namedKeys[key]
    parts.push(symbols[key] ?? (named ? t(named) : key.charAt(0).toUpperCase() + key.slice(1)))
  }
  return parts.join(IS_MAC ? "" : "+")
}
