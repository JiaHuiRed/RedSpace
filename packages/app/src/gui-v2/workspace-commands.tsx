import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useReaderActions } from "./reader-actions"
import { guiV2Locale, t } from "./strings"
import {
  bindShortcut, chooseModelKey, chooseModeKey, computerShortcut, findTextKey, focusDraftKey, focusRequestKey,
  isTypingKey, newDraftKey, paletteKey, queueOnceKey, quickFileKey, requestCardsFrom, runWorkspaceAction, searchShortcut,
  shortcutLabel, terminalShortcut, workspaceBinding, workspaceSendBinding, type Shortcut,
} from "./workspace-shortcuts"
import "./workspace-commands.css"

const zh = guiV2Locale === "zh"
type Command = { title: string; description?: string; scope: string; key?: string; available?: () => boolean; run: () => void }
const conversation = zh ? "当前会话" : "Conversation"
const project = zh ? "当前项目" : "Project"
const app = zh ? "窗口" : "Window"
const locate = zh ? "仅定位" : "Focus only"
const binding = (item: Shortcut) => shortcutLabel(workspaceBinding(item))
const button = (name: string) => document.querySelector<HTMLElement>('[data-action="' + name + '"]:not(:disabled)')
const control = (name: string, title: string, scope: string, key?: string): Command => ({
  title, scope, key,
  available: () => !!button(name),
  run: () => button(name)?.click(),
})
const locateButton = (name: string, title: string, key?: string): Command => ({
  title, scope: locate, key,
  available: () => !!button(name)?.getClientRects().length,
  run: () => button(name)?.focus(),
})
const navigation = (item: Shortcut, scope = conversation): Command =>
  ({ title: t(item.label), scope, key: binding(item), run: () => runWorkspaceAction(item) })

export function WorkspaceCommands() {
  const reader = useReaderActions()
  const [query, setQuery] = createSignal("")
  const [index, setIndex] = createSignal(0)
  const [visible, setVisible] = createSignal(false)
  let dialog!: HTMLDialogElement
  let search!: HTMLInputElement
  let previous: Element | null
  const commands = createMemo((): Command[] => {
    if (!visible()) return []
    const composer = () => document.querySelector<HTMLTextAreaElement>('main textarea[data-slot=draft]:enabled')
    const queueTarget = () => button("send-timing") ?? previous?.closest("textarea") ?? composer()
    const list: Command[] = [
      { title: zh ? "搜索会话标题" : "Search conversation titles", scope: app, key: binding(searchShortcut), run: () => reader?.titles()?.("") },
      navigation(findTextKey), navigation(quickFileKey, project), navigation(newDraftKey, project),
      navigation(chooseModelKey), navigation(chooseModeKey), navigation(focusDraftKey),
      control("daily-toggle", zh ? "侧聊" : "Side chat", conversation),
      control("rail-flight", zh ? "飞行记录仪" : "Flight recorder", app),
      control("rail-background", zh ? "项目后台任务" : "Background tasks", project),
      control("rail-terminal", zh ? "终端" : "Terminal", project, binding(terminalShortcut)),
      { title: zh ? "快捷键设置" : "Keyboard settings", scope: app,
        run: () => window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "keys" } })) },
      { title: zh ? "设置" : "Settings", scope: app, run: () => window.dispatchEvent(new CustomEvent("gui-v2:settings")) },
      // These commands may focus a control but must never synthesize its keystroke or confirm it.
      { title: zh ? "排队发送 · 仅本次" : "Queue once", scope: locate, key: binding(queueOnceKey),
        available: () => !!queueTarget()?.getClientRects().length, run: () => queueTarget()?.focus() },
      { title: zh ? "授权与提问" : "Permissions and questions", scope: locate, key: binding(focusRequestKey),
        available: () => requestCardsFrom(previous).length > 0, run: () => runWorkspaceAction(focusRequestKey) },
      { title: zh ? "发送消息" : "Send message", scope: locate, key: shortcutLabel(workspaceSendBinding()),
        available: () => !!composer()?.getClientRects().length, run: () => composer()?.focus() },
      locateButton("session-menu", zh ? "删除会话 · 会话菜单" : "Delete conversation · menu"),
      locateButton("computer-use", zh ? "接管屏幕 · 电脑控制" : "Computer control", binding(computerShortcut)),
    ]
    if (!previous?.closest("#daily-dock")) {
      for (const template of reader?.current()?.templates() ?? []) {
        list.push({ title: template.name, description: template.description,
          scope: zh ? "模板 · 填入草稿" : "Template · insert", run: template.insert })
      }
    }
    return list
  })
  const results = createMemo(() => {
    const words = query().toLowerCase().trim().split(/\s+/)
    return commands().filter((cmd) => {
      const text = [cmd.title, cmd.description, cmd.scope, cmd.key].join(" ").toLowerCase()
      return words.every((word) => text.includes(word)) && (!cmd.available || cmd.available())
    })
  })

  bindShortcut(paletteKey, () => {
    previous = document.activeElement
    setQuery("")
    setIndex(0)
    setVisible(true)
    dialog.showModal()
    search.focus()
  })
  const close = () => {
    if (dialog.open) dialog.close()
    setVisible(false)
  }
  window.addEventListener("hashchange", close)
  onCleanup(() => window.removeEventListener("hashchange", close))
  function execute(command?: Command) {
    if (!command || !dialog.open) return
    // A request may be settled in another window while this palette is open.
    if (command.available && !command.available()) {
      setQuery("")
      setIndex(0)
      search.focus()
      return
    }
    close()
    command.run()
  }
  return <dialog ref={dialog} class="gui-v2-commands" aria-label={t(paletteKey.label)} onClose={() => setVisible(dialog.open)}
    onClick={(event) => { if (event.target === dialog) close() }}>
    <div>
      <input ref={search} type="search" role="combobox" aria-expanded="true" aria-controls="v2-command-list"
        aria-activedescendant={results()[index()] ? "v2-command-" + index() : undefined}
        data-slot="command-query" aria-label={t(paletteKey.label)}
        placeholder={zh ? "搜索命令…" : "Find a command…"} value={query()}
        onInput={(event) => { setQuery(event.currentTarget.value); setIndex(0) }}
        onKeyDown={(event) => {
          if (isTypingKey(event) || event.defaultPrevented) return
          const n = results().length
          if (event.key === "Escape") { event.preventDefault(); close(); return }
          if (event.key === "Enter") { event.preventDefault(); if (!event.repeat) execute(results()[index()]); return }
          if (!n || !["ArrowDown", "ArrowUp"].includes(event.key)) return
          event.preventDefault()
          setIndex((index() + (event.key === "ArrowDown" ? 1 : -1) + n) % n)
          dialog.querySelector('[aria-selected=true]')?.scrollIntoView({ block: "nearest" })
        }} />
      <div id="v2-command-list" role="listbox">
        <For each={results()} fallback={<p>{zh ? "没有匹配的命令" : "No matching commands"}</p>}>
          {(cmd, i) => <button type="button" role="option" id={"v2-command-" + i()} aria-selected={i() === index()}
            tabindex="-1" onClick={() => execute(cmd)}>
            <span>{cmd.title}<Show when={cmd.description}>{(text) => <small>{text()}</small>}</Show></span><small>{cmd.scope}</small><Show when={cmd.key}><kbd>{cmd.key}</kbd></Show>
          </button>}
        </For>
      </div>
    </div>
  </dialog>
}
