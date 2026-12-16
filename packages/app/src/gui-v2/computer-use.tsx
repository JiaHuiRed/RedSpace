import {
  computerMode,
  restrictComputerMode,
  type ComputerBridge,
  type ComputerCommand,
  type ComputerMode,
  type ComputerPrompt,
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
import { guiV2Locale } from "./strings"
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
    empty: "请打开窗口，取消最小化后重新进入",
    needsSession:
      "请打开一个 Code 主会话，或先发送第一条消息。选择 Plan、RedMind 或 Auto，使用支持读图和工具调用的模型，再点「电脑操作」选择窗口。",
    unavailable: "本机电脑操作通道不可用。请使用 Windows 10 22H2（19045）或更新的 x64 系统，以及桌面版的内置本地服务。",
    loading: "正在读取…",
    mode: "会话模式",
    limit: "授权上限",
    editForTurn:
      "可选择在本轮允许对同一个已识别的 Edit 输入框进行普通单击、输入普通文本和左右移动光标（含 Home / End）。暂停、切换模式或开始新的用户轮次后，此许可失效。",
    confirmActions: "敏感操作、Enter、选择文本、双击和右键单击仍需逐次确认。",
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
    fallback: "暂停快捷键不可用，请使用顶栏或系统托盘暂停。",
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
    empty: "Open or restore a window and try again.",
    needsSession:
      "Open a main Code session or send your first message. Select Plan, RedMind or Auto and a model with image input and tool calling. Then click Computer use to choose a window.",
    unavailable:
      "The local computer use channel is unavailable. Use the desktop app with its built-in service on Windows 10 22H2 (19045) or later, x64.",
    loading: "Loading…",
    mode: "Session mode",
    limit: "Access limit",
    editForTurn:
      "You can allow single clicks, ordinary text entry and left/right caret movement (including Home and End) in the same identified Edit field for this turn. This permission ends when you pause, switch modes or start a new turn.",
    confirmActions:
      "Sensitive actions, Enter, text selection, double-clicks and right-clicks still need individual approval.",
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
    fallback: "Pause shortcut unavailable. Use the header or system tray to pause.",
    failure: "Could not reach the desktop service. Try again. Use the system tray to pause.",
  },
}[guiV2Locale]

const names = { plan: "Plan", redmind: "RedMind", auto: "Auto" }
type Choices = NonNullable<ComputerReply["choices"]>

export function createComputerUse(bridge: ComputerBridge) {
  const [state, publish] = createSignal<ComputerState>({ phase: "off" })
  // Only mounted main Code readers know the current (possibly unsent) mode.
  const [readers, setReader] = createStore<Record<string, ComputerMode | undefined>>({})
  const [ui, setUI] = createStore<{
    panel?: string
    setupMode?: ComputerMode
    pending?: ComputerCommand["type"]
    error?: string
  }>({})
  const [prompt, setPrompt] = createSignal<ComputerPrompt>()
  const granted = () => state().phase === "active" || state().phase === "paused"
  function higherMode() {
    const { mode, requested } = state()
    return requested && mode && restrictComputerMode(mode, requested) !== requested ? requested : undefined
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
    const id = ++serial
    const revision = updates
    setUI({ pending: command.type, error: undefined })
    try {
      const reply = await bridge.command(command)
      if (id !== serial) return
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
    readers,
    setReader,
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
  createEffect(() => {
    const id = props.sessionID
    computer.setReader(id, mode())
    onCleanup(() => computer.setReader(id, undefined))
  })
  // Observe only this reader's role and ownership. Tray updates must not trigger mode commands.
  createEffect(
    on([() => props.agent, owner], () => void computer.syncMode(props.sessionID, props.agent, props.originalAgent)),
  )
  return (
    <Show when={mode() && (!computer.state().sessionID || computer.state().sessionID === props.sessionID)}>
      <button
        type="button"
        class="reader-accessory-button"
        data-action="computer-use"
        data-v2-tooltip={copy.title}
        aria-label={copy.title}
        aria-haspopup="dialog"
        aria-expanded={computer.ui.panel === props.sessionID}
        disabled={computer.ui.pending === "close"}
        onClick={() => computer.open(props.sessionID, mode())}
      >
        <Monitor />
      </button>
    </Show>
  )
}

function ComputerTitle() {
  return (
    <h2>
      <Monitor />
      {copy.title}
      <small>{copy.experimental} · 0.8</small>
    </h2>
  )
}

export function ComputerEntry(props: { computer?: Computer; currentSessionID?: string }) {
  const [help, setHelp] = createSignal(false)
  function open() {
    const id = props.currentSessionID
    const c = props.computer
    const mode = id && c?.readers[id]
    if (c && id && mode) return c.open(id, mode)
    setHelp(true)
  }
  return (
    <Show when={!props.computer?.granted()}>
      <button
        class="gui-v2-button computer-entry"
        data-action="computer-open"
        type="button"
        aria-label={copy.title}
        data-v2-tooltip={copy.title}
        aria-haspopup="dialog"
        aria-expanded={help() || !!props.computer?.ui.panel}
        disabled={props.computer?.ui.pending === "close"}
        onClick={open}
      >
        <Monitor />
        <span>{copy.title}</span>
      </button>
      <Show when={help()}>
        <Portal>
          <ComputerHelp connected={!!props.computer} dismiss={() => setHelp(false)} />
        </Portal>
      </Show>
    </Show>
  )
}

function ComputerHelp(props: { connected: boolean; dismiss: () => void }) {
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  return (
    <dialog class="computer-dialog" ref={dialog} aria-label={copy.title} onCancel={props.dismiss}>
      <ComputerTitle />
      <p>{props.connected ? copy.needsSession : copy.unavailable}</p>
      <footer>
        <button type="button" class="gui-v2-button" data-action="computer-dismiss" onClick={props.dismiss}>
          {copy.dismiss}
        </button>
      </footer>
    </dialog>
  )
}

export function ComputerControls(props: { computer: Computer; currentSessionID?: string }) {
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
              aria-label={copy.manage}
              aria-haspopup="dialog"
              data-v2-tooltip={[
                copy.manage,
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
            <ComputerPromptDialog prompt={active} answer={(index) => c.answerPrompt(active.id, index)} />
          </Portal>
        )}
      </Show>
    </>
  )
}

function WindowChoices(props: {
  field: "app" | "window"
  items: Choices
  selected: string
  disabled: boolean
  placeholder: string
  pick: (id: string) => void
}) {
  return (
    <fieldset data-field={props.field} disabled={props.disabled}>
      <legend>
        {copy[props.field]}
        <Show when={props.items.length > 0}>
          <span>{props.items.length}</span>
        </Show>
      </legend>
      <div class="computer-options">
        <For each={props.items} fallback={<span role="status">{props.placeholder}</span>}>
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
  const showActionLimits = () =>
    c.granted()
      ? c.state().mode !== "plan" || (props.current && c.state().phase === "active" && c.higherMode())
      : c.ui.setupMode && c.ui.setupMode !== "plan"
  let dialog!: HTMLDialogElement
  onMount(async () => {
    dialog.showModal()
    if (c.granted() || c.ui.error || !c.ui.setupMode) return
    const reply = await c.request({ type: "apps", sessionID })
    setSelection("apps", reply?.choices ?? [])
  })

  async function selectApp(appID: string) {
    setSelection({ appID, windows: [], windowID: "" })
    if (!appID) return
    const reply = await c.request({ type: "windows", appID, sessionID })
    setSelection("windows", reply?.choices ?? [])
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
            <Show when={c.ui.setupMode}>
              {(mode) => (
                <div class="computer-scope">
                  <strong>
                    {copy.mode} · {names[mode()]}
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
        <p>{copy.editForTurn}</p>
        <p>{copy.confirmActions}</p>
        <p>{copy.budget}</p>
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
                <Show when={c.state().phase === "paused"}>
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
function ComputerPromptDialog(props: { prompt: ComputerPrompt; answer: (index?: number) => void }) {
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  const parts = createMemo(() => {
    const [question = "", ...details] = props.prompt.message.split("\n")
    return { question, details: details.join("\n") }
  })
  // The host owns which actions are eligible and what each answer permits.
  // Only reorder the known action prompt; keep its original answer indices.
  const action = () => props.prompt.options[0] === "仅允许这一次" && props.prompt.options[1] === "拒绝"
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
      <Show when={parts().details}>
        {(details) => <p class="computer-prompt-details">{details()}</p>}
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
              ref={(button) => {
                if (action() && index === 1) button.setAttribute("autofocus", "")
              }}
              onClick={() => props.answer(index)}
            >
              {label}
            </button>
          )}
        </For>
      </footer>
    </dialog>
  )
}
