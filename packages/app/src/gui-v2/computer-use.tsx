import {
  computerMode,
  restrictComputerMode,
  type ComputerBridge,
  type ComputerCommand,
  type ComputerMode,
  type ComputerGuide,
  type ComputerPrompt,
  type ComputerPreview,
  type ComputerReply,
  type ComputerState,
} from "@redcode-ai/core/computer-use"
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  useContext,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { matchKeybind, parseKeybind } from "@/context/command"
import { guiV2Locale } from "./strings"
import {
  approveKey, bindAccessoryShortcut, canDispatch, computerShortcut,
  shortcutAria, shortcutLabel, shortcutTooltip, workspaceBinding,
} from "./workspace-shortcuts"
import "./computer-use.css"

const copy = {
  zh: {
    title: "电脑操作",
    experimental: "实验功能",
    approval: "需要授权",
    privacy: "仅授权当前会话访问所选窗口。截图和可见控件的名称可能发送给所选模型并保存在会话历史中。请先隐藏敏感内容。",
    app: "运行中的应用",
    window: "目标窗口",
    choose: "请先选择应用",
    empty: "没有可选窗口。请打开或还原窗口后刷新，或检查应用策略。",
    refresh: "刷新应用和窗口",
    filter: "筛选",
    noMatch: "没有匹配项",
    preview: "实时预览",
    local: "仅本机显示，不发送给模型",
    point: "最近落点",
    guide: "本页匹配位置",
    guideFind: "在窗口里找控件",
    guideName: "控件名称，例如「导出」",
    guideSearch: "查找",
    guideClear: "撤下标记",
    guideMarked: "已发出桌面标记，点击由你完成。",
    guideAbsent: "未找到可用控件。试试其他名称。",
    guidePartial: "只查到了部分控件；结果不代表全部。",
    guideLocal: "仅查本机可见控件，不截图，不发给模型。",
    proposed: "计划落点",
    pending: "等待下一帧…",
    policy: "应用上限",
    more: "查看操作限制",
    other: "授权来自另一会话，请回到原会话查看预览或恢复。",
    loading: "正在读取…",
    mode: "会话模式",
    limit: "授权上限",
    editForTurn:
      "可选择在本轮允许对同一个已识别的 Edit 输入框进行普通单击、输入普通文本和左右移动光标（含 Home / End）。暂停、切换模式或开始新的用户轮次后，此许可失效。一次可连续单击、输入和按 Enter，每步单独计数。",
    confirmActions: "敏感操作、Enter、选择文本、双击和右键单击仍需逐次确认，调用控件和整栏替换也一样。",
    budget: "RedMind 和 Auto 最多操作 10 分钟或 50 次，先到即停。单轮或本次授权的截图额度可能提前用完。",
    scope: {
      plan: "仅可查看窗口截图和可见控件，不能操作。",
      redmind: "可自动滚动和单击明确的导航目标。输入、按键和更改设置需要确认。",
      auto: "可自动导航、滚动、在明确识别的普通输入框中输入、按受限单键和更改明确的局部设置。高风险或目标不明的操作仍需逐次确认。",
    },
    limited: "当前仍按原上限执行。切换会话模式不会自动提权。",
    elevate: "申请提升至",
    start: "授权此窗口",
    cancel: "取消",
    dismiss: "收起",
    manage: "管理电脑操作",
    active: "已授权",
    pause: "暂停",
    paused: "已暂停",
    resume: "恢复操作",
    end: "结束授权",
    confirm: "确认结束",
    revoke: "结束后需要重新授权。会话和模型任务会保留，已经发出的操作无法撤回。",
    shortcut: "随时暂停",
    fallback: "暂停快捷键不可用，请用输入框旁的暂停按钮或系统托盘。",
    failure: "无法连接桌面服务，请重试。如需暂停，请使用系统托盘。",
  },
  en: {
    title: "Computer use",
    experimental: "Experimental",
    approval: "Approval required",
    privacy:
      "Only this session can access the selected window. Screenshots and the names of visible controls may be sent to the selected model and saved in chat history. Hide sensitive content first.",
    app: "Running app",
    window: "Target window",
    choose: "Choose an app first",
    empty: "No eligible window. Open or restore a window and refresh, or check the app policy.",
    refresh: "Refresh apps and windows",
    filter: "Filter",
    noMatch: "No matches",
    preview: "Live preview",
    local: "Local only, not sent to the model",
    point: "Last pointer",
    guide: "Match on this page",
    guideFind: "Find a control in the window",
    guideName: "Control name, for example Export",
    guideSearch: "Find",
    guideClear: "Clear mark",
    guideMarked: "Desktop mark requested. You click.",
    guideAbsent: "No available controls. Try another name.",
    guidePartial: "Only part of the control list was available.",
    guideLocal: "Local visible controls only. No screenshots or model calls.",
    proposed: "Proposed target",
    pending: "Waiting for a frame…",
    policy: "App ceiling",
    more: "Action limits",
    other: "Return to the authorizing session to view the preview or resume.",
    loading: "Loading…",
    mode: "Session mode",
    limit: "Access limit",
    editForTurn:
      "You can allow single clicks, ordinary text entry and left/right caret movement (including Home and End) in the same identified Edit field for this turn. This permission ends when you pause, switch modes or start a new turn. A click, text entry and Enter can share one call. Each counts separately.",
    confirmActions:
      "Sensitive actions, Enter, text selection, double-clicks and right-clicks still need individual approval, as do invoking controls and replacing field contents.",
    budget:
      "RedMind and Auto stop after 10 minutes or 50 actions, whichever comes first. Screenshot limits per turn or grant may apply sooner.",
    scope: {
      plan: "View window screenshots and visible controls only. No actions.",
      redmind:
        "Scroll and single-click clear navigation targets automatically. Text entry, keys and settings changes need approval.",
      auto: "Automatically navigate, scroll, type in clearly identified ordinary input fields, press limited single keys and change clear local settings. High-risk or unclear actions still need individual approval.",
    },
    limited: "The previous limit still applies. Switching session mode cannot raise it automatically.",
    elevate: "Request access for",
    start: "Allow access",
    cancel: "Cancel",
    dismiss: "Dismiss",
    manage: "Manage computer use",
    active: "Active",
    pause: "Pause",
    paused: "Paused",
    resume: "Resume access",
    end: "End access",
    confirm: "Confirm end",
    revoke:
      "You will need to grant access again. The chat and model task remain. Actions already sent cannot be undone.",
    shortcut: "Pause anytime",
    fallback: "Pause shortcut unavailable. Use Pause by the composer or in the system tray.",
    failure: "Could not reach the desktop service. Try again. Use the system tray to pause.",
  },
}[guiV2Locale]

const names = { plan: "Plan", redmind: "RedMind", auto: "Auto" }
type Choices = NonNullable<ComputerReply["choices"]>

export function createComputerUse(bridge: ComputerBridge) {
  const [state, publish] = createSignal<ComputerState>({ phase: "off" })
  const [current, setCurrent] = createSignal<string>()
  const [ui, setUI] = createStore<{
    panel?: string
    setupMode?: ComputerMode
    pending?: ComputerCommand["type"]
    error?: string
  }>({})
  const [prompt, setPrompt] = createSignal<ComputerPrompt>()
  const granted = () => state().phase === "active" || state().phase === "paused"
  function higherMode() {
    const { mode, requested, cap } = state()
    const permitted = requested && restrictComputerMode(cap ?? "auto", requested)
    return permitted && mode && restrictComputerMode(mode, permitted) !== permitted ? permitted : undefined
  }
  // A reader remounts when switching tabs. The session row only records the
  // last sent role, so keep the unsent choice for this grant and this row only.
  let role: { sessionID: string; original?: string; agent?: string } | undefined
  function restoredAgent(sessionID: string, original?: string) {
    if (role?.sessionID === sessionID && role.original === original) return role.agent
  }
  function setState(value: ComputerState) {
    if (value.phase === "off" || value.phase === "setup" || value.sessionID !== role?.sessionID) role = undefined
    publish(value)
  }

  let serial = 0
  let updates = 0
  let guideOwner: string | undefined
  createEffect(
    on(current, (sessionID) => {
      if (guideOwner && guideOwner !== sessionID) {
        const old = guideOwner
        guideOwner = undefined
        void bridge.command({ type: "guide-clear", sessionID: old }).catch(() => {})
      }
    }),
  )
  const unsubscribe = bridge.subscribe((value) => {
    updates++
    setState(value)
  })
  const unsubscribePrompt = bridge.subscribePrompt?.((value) => setPrompt(value))
  onCleanup(() => {
    serial++
    unsubscribe()
    unsubscribePrompt?.()
  })

  async function request(command: ComputerCommand) {
    const guide = command.type === "guide-find" || command.type === "guide-show"
    if (guide && current() !== command.sessionID) return
    if (guide) guideOwner = command.sessionID
    const id = ++serial
    const revision = updates
    setUI({ pending: command.type, error: undefined })
    try {
      const reply = await bridge.command(command)
      if (id !== serial || (guide && current() !== command.sessionID)) return
      // A tray or hotkey event may already have superseded this reply.
      if (revision === updates) setState(reply.state)
      setUI("error", reply.error)
      if (!reply.error) return reply
    } catch {
      if (id === serial) setUI("error", copy.failure)
    } finally {
      if (id === serial) setUI("pending", undefined)
    }
  }

  function open(sessionID: string, setupMode?: ComputerMode) {
    setUI({ error: undefined, panel: sessionID, setupMode })
  }

  async function syncMode(sessionID: string, agent?: string, original?: string) {
    const mode = computerMode(agent ?? "")
    if (ui.panel === sessionID && !granted()) setUI("setupMode", mode)
    if (!granted() || state().sessionID !== sessionID) return
    role = { sessionID, agent, original }
    // A custom role can only lower an existing grant. Send fast reversals too,
    // even if the first switch has not returned yet.
    const next = mode ?? "plan"
    if (ui.pending !== "mode" && next === (state().requested ?? state().mode)) return
    await request({ type: "mode", sessionID, mode: next })
    if (!ui.error || state().sessionID !== sessionID) return
    const error = ui.error
    if (state().phase === "active") await pause()
    if (state().sessionID === sessionID) setUI({ panel: sessionID, error })
  }

  async function resume(sessionID: string) {
    const requested = () => state().requested ?? state().mode
    const desired = computerMode(role?.agent ?? "") ?? "plan"
    if (role?.sessionID === sessionID && desired !== requested()) {
      // A failed downgrade paused the grant. Retry before resuming at any level.
      await syncMode(sessionID, role.agent, role.original)
      if (ui.error || ui.pending || desired !== requested()) return
    }
    if (state().phase !== "paused" || state().sessionID !== sessionID) return
    const reply = await request({ type: "resume", sessionID })
    if (reply && state().phase === "active") dismiss()
  }

  function dismiss() {
    const sessionID = ui.panel
    if (sessionID && !granted() && (state().phase === "setup" || ui.pending)) {
      void request({ type: "close", sessionID })
    }
    setUI("panel", undefined)
  }

  function answerPrompt(id: number, answer?: number) {
    if (prompt()?.id !== id) return
    setPrompt(undefined)
    bridge.answerPrompt?.(id, answer)
  }
  async function pause() {
    const sessionID = state().sessionID
    if (!sessionID || state().phase !== "active" || ui.pending === "pause") return
    await request({ type: "pause", sessionID })
    if (ui.error) setUI("panel", sessionID)
    // Keep a second click from landing on Resume in the same dialog.
    else if (state().phase === "paused" && ui.panel === sessionID) setUI("panel", undefined)
  }

  return {
    state,
    ui,
    prompt,
    answerPrompt,
    current,
    setCurrent,
    preview: (sessionID: string) => bridge.command({ type: "preview", sessionID }),
    granted,
    higherMode,
    syncMode,
    restoredAgent,
    request,
    open,
    dismiss,
    pause,
    resume,
  }
}

type Computer = ReturnType<typeof createComputerUse>
export const ComputerContext = createContext<Computer>()

function Monitor() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="1.7"
      fill="none"
      aria-hidden="true"
    >
      <rect x="2.5" y="4" width="19" height="13" rx="2" />
      <path d="M12 17v4m-5 0h10" stroke-linecap="round" />
    </svg>
  )
}

export function ComputerAccessory(props: { sessionID: string; agent?: string; originalAgent?: string }) {
  const computer = useContext(ComputerContext)
  if (!computer) return null
  const mode = () => computerMode(props.agent ?? "")
  const owner = createMemo(() => computer.granted() && computer.state().sessionID === props.sessionID)
  // Observe only this reader's role and ownership. Tray updates must not trigger mode commands.
  createEffect(
    on([() => props.agent, owner], () => void computer.syncMode(props.sessionID, props.agent, props.originalAgent)),
  )
  return (
    <Show when={computer.current() === props.sessionID}>
      <Show when={!computer.granted()} fallback={<ActiveAccessory computer={computer} />}>
        <Show when={mode() && (!computer.state().sessionID || computer.state().sessionID === props.sessionID)}>
          <button
            type="button"
            class="reader-accessory-button"
            data-action="computer-use"
            ref={(button) => bindAccessoryShortcut(button, computerShortcut)}
            aria-keyshortcuts={shortcutAria(workspaceBinding(computerShortcut))}
            data-v2-tooltip={shortcutTooltip(copy.title, computerShortcut)}
            aria-label={copy.title}
            aria-haspopup="dialog"
            aria-expanded={computer.ui.panel === props.sessionID}
            disabled={computer.ui.pending === "close"}
            onClick={() => computer.open(props.sessionID, mode())}
          >
            <Monitor />
          </button>
        </Show>
      </Show>
    </Show>
  )
}

function ComputerTitle() {
  return (
    <h2>
      <Monitor />
      {copy.title}
      <small>{copy.experimental} · 1.3</small>
    </h2>
  )
}

function ActiveAccessory(props: { computer: Computer }) {
  const c = props.computer
  const active = () => c.state().phase === "active"
  return (
    <>
      <Show when={c.granted() && c.state().sessionID}>
        {(sessionID) => (
          <div class="computer-controls" data-phase={c.state().phase}>
            <button
              type="button"
              data-action="computer-manage"
              ref={(button) => bindAccessoryShortcut(button, computerShortcut)}
              aria-keyshortcuts={shortcutAria(workspaceBinding(computerShortcut))}
              aria-label={[copy.manage, active() ? names[c.state().mode ?? "plan"] : copy.paused, c.state().label].join(
                " · ",
              )}
              aria-expanded={c.ui.panel === sessionID()}
              aria-haspopup="dialog"
              data-v2-tooltip={[
                shortcutTooltip(copy.manage, computerShortcut),
                active() ? names[c.state().mode ?? "plan"] : copy.paused,
                c.state().label,
                c.higherMode() && copy.limited,
                c.state().shortcut || copy.fallback,
              ]
                .filter(Boolean)
                .join(" · ")}
              onClick={() => c.open(sessionID())}
            >
              <Monitor />
              <span>{active() ? names[c.state().mode ?? "plan"] : copy.paused}</span>
              <Show when={c.higherMode()}>
                <b aria-label={copy.limited}>!</b>
              </Show>
            </button>
            <Show when={active()}>
              <button
                type="button"
                data-action="computer-pause"
                aria-label={copy.pause}
                data-v2-tooltip={c.state().shortcut ? copy.pause + " · " + c.state().shortcut : copy.fallback}
                disabled={c.ui.pending === "pause"}
                onClick={c.pause}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="currentColor">
                  <rect x="2" y="1" width="4" height="12" rx="1" />
                  <rect x="8" y="1" width="4" height="12" rx="1" />
                </svg>
                <span>{copy.pause}</span>
              </button>
            </Show>
          </div>
        )}
      </Show>
    </>
  )
}

// The single composer accessory owns the visible controls. Keep dialogs mounted
// at workbench level so a pending approval can always be denied across tabs.
export function ComputerDialogs(props: { computer: Computer; currentSessionID?: string }) {
  const c = props.computer
  createEffect(() => c.setCurrent(props.currentSessionID))
  onCleanup(() => c.setCurrent(undefined))
  return (
    <>
      <Show when={c.ui.panel} keyed>
        {(sessionID) => (
          <Portal>
            <ComputerDialog computer={c} sessionID={sessionID} current={props.currentSessionID === sessionID} />
          </Portal>
        )}
      </Show>
      <Show when={c.prompt()} keyed>
        {(active) => (
          <Portal>
            <ComputerPromptDialog computer={c} prompt={active} answer={(index) => c.answerPrompt(active.id, index)} />
          </Portal>
        )}
      </Show>
    </>
  )
}

function LocalPreview(props: { computer: Computer }) {
  const [opened, setOpened] = createSignal(false)
  const [frame, setFrame] = createSignal<ComputerPreview>()
  const [error, setError] = createSignal(false)
  const [visible, setVisible] = createSignal(!document.hidden)
  const visibility = () => setVisible(!document.hidden)
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))
  const c = props.computer
  const guiding = createMemo(() => !!c.ui.pending?.startsWith("guide-"))
  // Deliberately bypass the command queue: a slow thumbnail must never delay
  // Pause, confirmation or closing. A late frame cannot restore a stale grant.
  createEffect(() => {
    const sessionID = c.current()
    const state = c.state()
    if (!opened() || !visible() || guiding() || !sessionID || sessionID !== state.sessionID || state.phase !== "active")
      return
    let timer: ReturnType<typeof setTimeout>
    let closed = false
    let previous = ""
    let interval = 650
    async function sample() {
      clearTimeout(timer)
      if (closed || document.hidden) return
      try {
        const reply = await c.preview(sessionID!)
        if (closed || document.hidden) return
        if (reply.error || reply.state.sessionID !== sessionID || reply.state.phase !== "active") throw new Error()
        if (reply.preview) {
          const next = reply.preview
          interval = next.data === previous ? Math.min(2200, interval + 400) : 650
          previous = next.data
          setFrame(next)
        }
        timer = setTimeout(sample, interval)
      } catch {
        if (!closed) {
          setFrame(undefined)
          setError(true)
        }
      }
    }
    setError(false)
    void sample()
    onCleanup(() => {
      closed = true
      clearTimeout(timer)
      setFrame(undefined)
    })
  })
  return (
    <div class="computer-preview">
      <button
        class="gui-v2-button"
        type="button"
        data-action="computer-preview"
        aria-expanded={opened()}
        onClick={() => setOpened(!opened())}
      >
        <Monitor />
        {copy.preview}
      </button>
      <Show when={opened()}>
        <span>{copy.local}</span>
        <Show when={frame()} fallback={<p role="status">{error() ? copy.failure : copy.pending}</p>}>
          {(image) => (
            <figure>
              <div class="computer-screen" style={{ "--screen-ratio": String(image().width / image().height) }}>
                <img
                  src={"data:image/png;base64," + image().data}
                  width={image().width}
                  height={image().height}
                  draggable={false}
                  alt={c.state().label ?? copy.preview}
                />
                <Show when={image().point && String(image().point!.sequence)} keyed>
                  {(_sequence) => (
                    <i
                      class="computer-pointer"
                      aria-hidden="true"
                      data-pending={image().point?.pending}
                      style={{ left: (image().point?.x ?? 0) * 100 + "%", top: (image().point?.y ?? 0) * 100 + "%" }}
                    />
                  )}
                </Show>
              </div>
              <figcaption>
                <bdi>{c.state().label}</bdi>
                <Show when={image().point}>
                  {(point) => <span>{point().guide ? copy.guide : point().pending ? copy.proposed : copy.point}</span>}
                </Show>
                <Show when={image().capture}>{(kind) => <span>{kind() === "wgc" ? "WGC" : "PrintWindow"}</span>}</Show>
              </figcaption>
            </figure>
          )}
        </Show>
      </Show>
    </div>
  )
}

function WindowChoices(props: {
  field: "app" | "window"
  items: Choices
  selected: string
  disabled: boolean
  placeholder: string
  refresh?: () => void
  pick: (id: string) => void
}) {
  const [filter, setFilter] = createSignal("")
  createEffect(
    on(
      () => props.items,
      () => setFilter(""),
    ),
  )
  const items = createMemo(() =>
    props.items.filter((item) => item.label.toLowerCase().includes(filter().trim().toLowerCase())),
  )
  return (
    <fieldset data-field={props.field} disabled={props.disabled}>
      <legend>
        {copy[props.field]}
        <Show when={props.items.length > 0}>
          <span>{props.items.length}</span>
        </Show>
        <Show when={props.refresh}>
          <button
            type="button"
            data-action="computer-refresh"
            disabled={props.disabled}
            onClick={props.refresh}
            aria-label={copy.refresh}
            data-v2-tooltip={copy.refresh}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M20 11a8 8 0 1 0-2 6.4M20 5v6h-6" />
            </svg>
          </button>
        </Show>
      </legend>
      <Show when={props.items.length > 6}>
        <input
          class="computer-filter"
          type="text"
          autocomplete="off"
          spellcheck={false}
          value={filter()}
          placeholder={copy.filter + " · " + copy[props.field]}
          aria-label={copy.filter + " · " + copy[props.field]}
          onInput={(event) => {
            setFilter(event.currentTarget.value)
            if (props.selected && !items().some((item) => item.id === props.selected)) props.pick("")
          }}
        />
      </Show>
      <div class="computer-options">
        <For each={items()} fallback={<span role="status">{filter() ? copy.noMatch : props.placeholder}</span>}>
          {(item) => (
            <label>
              <input
                type="radio"
                name={"computer-" + props.field}
                value={item.id}
                checked={props.selected === item.id}
                onChange={() => props.pick(item.id)}
              />
              <bdi>{item.label}</bdi>
            </label>
          )}
        </For>
      </div>
    </fieldset>
  )
}

function ComputerDialog(props: { computer: Computer; sessionID: string; current: boolean }) {
  const c = props.computer
  const sessionID = props.sessionID
  const [selection, setSelection] = createStore({
    apps: [] as Choices,
    appID: "",
    windows: [] as Choices,
    windowID: "",
    confirm: false,
  })
  const selected = () => selection.windows.find((item) => item.id === selection.windowID)
  const effective = () => c.ui.setupMode && restrictComputerMode(selected()?.cap ?? "auto", c.ui.setupMode)
  const showActionLimits = () =>
    c.granted()
      ? c.state().mode !== "plan" || (props.current && c.state().phase === "active" && c.higherMode())
      : effective() && effective() !== "plan"
  let dialog!: HTMLDialogElement
  onMount(() => {
    dialog.showModal()
    if (c.granted() || c.ui.error || !c.ui.setupMode) return
    void refresh()
  })

  async function refresh() {
    setSelection({ apps: [], appID: "", windows: [], windowID: "" })
    const reply = await c.request({ type: "apps", sessionID })
    setSelection("apps", reply?.choices ?? [])
  }

  async function selectApp(appID: string) {
    setSelection({ appID, windows: [], windowID: "" })
    if (!appID) return
    const reply = await c.request({ type: "windows", appID, sessionID })
    const windows = reply?.choices ?? []
    if (appID === selection.appID) setSelection({ windows, windowID: windows.length === 1 ? windows[0]!.id : "" })
  }

  async function commit(command: ComputerCommand) {
    const reply = await c.request(command)
    if (reply && c.state().phase !== "paused") c.dismiss()
  }

  return (
    <dialog
      class="computer-dialog"
      ref={dialog}
      aria-label={copy.title}
      onCancel={(event) => {
        event.preventDefault()
        c.dismiss()
      }}
    >
      <ComputerTitle />
      <Show
        when={c.granted()}
        fallback={
          <>
            <p>{copy.privacy}</p>
            <div class="computer-picker">
              <WindowChoices
                field="app"
                refresh={props.current ? refresh : undefined}
                items={selection.apps}
                selected={selection.appID}
                disabled={!!c.ui.pending}
                placeholder={c.ui.pending === "apps" ? copy.loading : copy.empty}
                pick={(id) => void selectApp(id)}
              />
              <WindowChoices
                field="window"
                items={selection.windows}
                selected={selection.windowID}
                disabled={!!c.ui.pending}
                placeholder={c.ui.pending === "windows" ? copy.loading : selection.appID ? copy.empty : copy.choose}
                pick={(id) => setSelection("windowID", id)}
              />
            </div>
            <Show when={effective()}>
              {(mode) => (
                <div class="computer-scope">
                  <strong>
                    {selected()?.cap && mode() !== c.ui.setupMode ? copy.policy : copy.mode} · {names[mode()]}
                  </strong>
                  <p>{copy.scope[mode()]}</p>
                </div>
              )}
            </Show>
          </>
        }
      >
        <strong>{c.state().label}</strong>
        <p>
          {c.state().phase === "paused" ? copy.paused : copy.active} · {copy.limit} {names[c.state().mode ?? "plan"]}
        </p>
        <p>{copy.scope[c.state().mode ?? "plan"]}</p>
        <Show when={c.state().cap}>
          {(cap) => (
            <p>
              {copy.policy} · {names[cap()]}
            </p>
          )}
        </Show>
        <Show when={!props.current}>
          <p>{copy.other}</p>
        </Show>
        <Show when={!selection.confirm && props.current && c.state().phase === "active" && !c.prompt()}>
          <Show when={c.state().mode === "plan"}>
            <LocalGuide computer={c} sessionID={sessionID} />
          </Show>
          <LocalPreview computer={c} />
        </Show>
        <Show when={!selection.confirm && c.higherMode()}>
          {(mode) => (
            <div class="computer-scope" role="status">
              <strong>
                {copy.mode} · {names[mode()]}
              </strong>
              <p>{copy.limited}</p>
              <Show when={props.current && c.state().phase === "active"}>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="computer-elevate"
                  disabled={!!c.ui.pending}
                  onClick={() => void c.request({ type: "elevate", sessionID, mode: mode() })}
                >
                  {copy.elevate} {names[mode()]}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={c.state().reason}>
          <p>{c.state().reason}</p>
        </Show>
      </Show>
      <Show when={showActionLimits() && !selection.confirm}>
        <p>{copy.confirmActions}</p>
        <details class="computer-limits">
          <summary>{copy.more}</summary>
          <p>{copy.editForTurn}</p>
          <p>{copy.budget}</p>
        </details>
      </Show>
      <Show when={c.state().phase !== "off"}>
        <p class="computer-shortcut">
          {c.state().shortcut ? copy.shortcut + " · " + c.state().shortcut : copy.fallback}
        </p>
      </Show>
      <Show when={c.ui.error || (c.state().phase === "off" && c.state().reason)}>
        {(reason) => <p role="alert">{reason()}</p>}
      </Show>
      <Show when={c.granted() && selection.confirm}>
        <p>{copy.revoke}</p>
      </Show>
      <footer>
        <Show
          when={c.granted()}
          fallback={
            <>
              <Show when={selected()}>
                {(target) => (
                  <span class="computer-target" role="status">
                    <Monitor />
                    <bdi>{target().label}</bdi>
                  </span>
                )}
              </Show>
              <button class="gui-v2-button" type="button" data-action="computer-dismiss" onClick={c.dismiss}>
                {copy.cancel}
              </button>
              <button
                class="gui-v2-button"
                type="button"
                data-action="computer-start"
                disabled={
                  !props.current || !c.ui.setupMode || !selected() || !!c.ui.pending || c.state().phase !== "setup"
                }
                onClick={() =>
                  c.ui.setupMode &&
                  void commit({ type: "start", sessionID, windowID: selection.windowID, mode: c.ui.setupMode })
                }
              >
                {copy.start}
              </button>
            </>
          }
        >
          <Show
            when={selection.confirm}
            fallback={
              <button
                class="gui-v2-button"
                type="button"
                data-action="computer-end"
                disabled={!!c.ui.pending}
                onClick={() => setSelection("confirm", true)}
              >
                {copy.end}
              </button>
            }
          >
            <button
              class="gui-v2-button"
              type="button"
              data-action="computer-cancel"
              onClick={() => setSelection("confirm", false)}
            >
              {copy.cancel}
            </button>
          </Show>
          <Show when={c.state().phase === "active"}>
            <button
              class="gui-v2-button"
              type="button"
              data-action="computer-pause"
              disabled={c.ui.pending === "pause"}
              onClick={c.pause}
            >
              {copy.pause}
            </button>
          </Show>
          <Show
            when={selection.confirm}
            fallback={
              <>
                <button class="gui-v2-button" type="button" data-action="computer-dismiss" onClick={c.dismiss}>
                  {copy.dismiss}
                </button>
                <Show when={props.current && c.state().phase === "paused"}>
                  <button
                    class="gui-v2-button"
                    type="button"
                    data-action="computer-resume"
                    disabled={!!c.ui.pending}
                    onClick={() => void c.resume(sessionID)}
                  >
                    {copy.resume}
                  </button>
                </Show>
              </>
            }
          >
            <button
              class="gui-v2-button"
              type="button"
              data-action="computer-close"
              disabled={!!c.ui.pending}
              onClick={() => void commit({ type: "close", sessionID })}
            >
              {copy.confirm}
            </button>
          </Show>
        </Show>
      </footer>
    </dialog>
  )
}
function LocalGuide(props: { computer: Computer; sessionID: string }) {
  const [name, setName] = createSignal("")
  const [guide, setGuide] = createSignal<ComputerGuide>()
  const c = props.computer
  const requested = createMemo(() => c.state().requested)
  createEffect(on(requested, () => setGuide(undefined), { defer: true }))
  async function find(event: SubmitEvent) {
    event.preventDefault()
    if (!name().trim() || c.ui.pending) return
    setGuide(undefined)
    const reply = await c.request({ type: "guide-find", sessionID: props.sessionID, name: name() })
    if (reply?.guide) setGuide(reply.guide)
  }
  async function show(candidate: string) {
    setGuide((previous) => previous && { ...previous, marked: undefined })
    const reply = await c.request({ type: "guide-show", sessionID: props.sessionID, candidate })
    if (reply?.guide?.marked) setGuide((previous) => ({ ...previous, marked: true }))
    else setGuide(undefined)
  }
  async function clear() {
    setGuide(undefined)
    await c.request({ type: "guide-clear", sessionID: props.sessionID })
  }
  return (
    <details class="computer-guide">
      <summary>{copy.guideFind}</summary>
      <p>{copy.guideLocal}</p>
      <form onSubmit={(event) => void find(event)}>
        <input
          class="computer-filter"
          aria-label={copy.guideName}
          placeholder={copy.guideName}
          maxLength={80}
          value={name()}
          onInput={(event) => setName(event.currentTarget.value)}
          data-action="computer-guide-name"
        />
        <button class="gui-v2-button" type="submit" disabled={!name().trim() || !!c.ui.pending}>
          {copy.guideSearch}
        </button>
      </form>
      <Show when={guide()}>
        {(result) => (
          <>
            <Show when={result().partial}>
              <p>{copy.guidePartial}</p>
            </Show>
            <Show when={result().candidates?.length} fallback={<p role="status">{copy.guideAbsent}</p>}>
              <ul class="computer-guide-options">
                <For each={result().candidates}>
                  {(item) => (
                    <li>
                      <button
                        class="gui-v2-button"
                        type="button"
                        disabled={!!c.ui.pending}
                        data-action="computer-guide-candidate"
                        onClick={() => void show(item.id)}
                      >
                        <bdi>{item.label}</bdi>
                        <small>
                          {item.role} · {Math.round(item.x / 9.99)}%, {Math.round(item.y / 9.99)}%
                        </small>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={result().marked}>
              <p role="status">{copy.guideMarked}</p>
              <button
                class="gui-v2-button"
                type="button"
                data-action="computer-guide-clear"
                disabled={!!c.ui.pending}
                onClick={() => void clear()}
              >
                {copy.guideClear}
              </button>
            </Show>
          </>
        )}
      </Show>
    </details>
  )
}

function ComputerPromptDialog(props: { computer: Computer; prompt: ComputerPrompt; answer: (index?: number) => void }) {
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  const parts = createMemo(() => {
    const [question = "", ...details] = props.prompt.message.split("\n")
    return { question, details: details.join("\n") }
  })
  // The host owns which actions are eligible and what each answer permits.
  // Only reorder the known action prompt; keep its original answer indices.
  const action = () => props.prompt.options[0] === "仅允许这一次" && props.prompt.options[1] === "拒绝"
  const activeAction = () =>
    action() && props.computer.state().phase === "active" && props.computer.current() === props.computer.state().sessionID
  const onceKey = () => activeAction() ? workspaceBinding(approveKey) : "none"
  const options = createMemo(() => {
    const items = props.prompt.options.map((label, index) => ({ label, index }))
    return action() ? [items[1]!, items[0]!, ...items.slice(2)] : items
  })
  return (
    <dialog
      class="computer-dialog computer-prompt-dialog"
      data-kind={action() ? "action" : undefined}
      ref={dialog}
      aria-label={copy.approval}
      on:keydown={(event) => {
        // A held key must not activate the focused button on the next prompt.
        if (event.repeat && (event.key === "Enter" || event.key === " " || event.key === "Escape")) event.preventDefault()
        if (!canDispatch(event) || !matchKeybind(parseKeybind(onceKey()), event)) return
        event.preventDefault()
        event.stopPropagation()
        props.answer(0)
      }}
      onCancel={(event) => {
        event.preventDefault()
        props.answer()
      }}
    >
      <h2>
        <Monitor />
        {copy.approval}
      </h2>
      <p class="computer-prompt-question">{parts().question}</p>
      <Show when={parts().details}>{(details) => <p class="computer-prompt-details">{details()}</p>}</Show>
      <Show when={activeAction()}>
        <LocalPreview computer={props.computer} />
      </Show>
      <footer>
        <Show when={!action()}>
          <button
            class="gui-v2-button"
            type="button"
            data-action="computer-prompt-cancel"
            autofocus
            onClick={() => props.answer()}
          >
            {copy.cancel}
          </button>
        </Show>
        <For each={options()}>
          {({ label, index }) => (
            <button
              class="gui-v2-button"
              type="button"
              data-action="computer-prompt-option"
              data-index={index}
              data-tone={index === 0 ? "primary" : undefined}
              aria-keyshortcuts={index === 0 ? shortcutAria(onceKey()) : action() && index === 1 ? "Escape" : undefined}
              ref={(button) => {
                if (action() && index === 1) button.setAttribute("autofocus", "")
              }}
              onClick={() => props.answer(index)}
            >
              <span>{label}</span>
              <Show when={index === 0 ? shortcutLabel(onceKey()) : action() && index === 1 ? "Esc" : undefined}>
                {(keys) => <kbd aria-hidden="true">{keys()}</kbd>}
              </Show>
            </button>
          )}
        </For>
      </footer>
    </dialog>
  )
}
