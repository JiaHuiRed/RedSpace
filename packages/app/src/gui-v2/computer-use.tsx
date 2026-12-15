import {
  computerMode,
  restrictComputerMode,
  type ComputerBridge,
  type ComputerCommand,
  type ComputerMode,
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
    privacy: "仅授权当前会话访问一个窗口。截图可能发送给所选模型并保存在会话历史中，请先隐藏敏感内容。",
    app: "运行中的应用",
    window: "目标窗口",
    choose: "请选择",
    empty: "暂无可选项",
    loading: "正在读取…",
    mode: "会话模式",
    limit: "授权上限",
    budget: "RedMind 和 Auto 最多操作 10 分钟或 50 次，先到即停。单轮或本次授权的截图额度可能提前用完。",
    scope: {
      plan: "仅查看窗口截图，不能操作。",
      redmind: "可自动滚动和点击明确的导航目标。输入、按键、更改设置和高风险操作需逐次确认。",
      auto: "可自动导航、滚动、输入普通文本、按受限单键和更改明确的局部设置。高风险或目标不明的操作仍需逐次确认。",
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
    privacy:
      "Only this session can access the selected window. Hide sensitive content first. Screenshots may be sent to the selected model and saved in chat history.",
    app: "Running app",
    window: "Target window",
    choose: "Select…",
    empty: "No options available",
    loading: "Loading…",
    mode: "Session mode",
    limit: "Access limit",
    budget:
      "RedMind and Auto stop after 10 minutes or 50 actions, whichever comes first. Screenshot limits per turn or grant may apply sooner.",
    scope: {
      plan: "View window screenshots only. No actions.",
      redmind:
        "Scroll and click clear navigation targets automatically. Approve text, keys, settings changes and sensitive actions individually.",
      auto: "Automatically navigate, scroll, type ordinary text, press limited keys and change clear local settings. Sensitive or unclear actions still need your approval.",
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
  ja: {
    title: "コンピューター操作",
    experimental: "試験機能",
    privacy:
      "このセッションにのみ、選んだウィンドウへのアクセスを許可します。画像は選択したモデルに送信され、履歴に保存される場合があります。機密情報を隠してください。",
    app: "実行中のアプリ",
    window: "対象ウィンドウ",
    choose: "選択してください",
    empty: "候補がありません",
    loading: "読み込み中…",
    mode: "セッションモード",
    limit: "許可の上限",
    budget:
      "RedMind と Auto は 10 分または 50 回の操作で停止します。ターンごと、または今回の許可の画像上限に先に達することもあります。",
    scope: {
      plan: "対象のスクリーンショットを表示するだけで、操作はできません。",
      redmind: "スクロールと明確なナビゲーションは自動です。入力やキー操作、設定変更、重要な操作は毎回確認します。",
      auto: "移動、スクロール、通常の入力、制限付きキー、明確なローカル設定の変更は自動です。重要な操作や対象が不明な操作は毎回確認します。",
    },
    limited: "モードを切り替えても許可の上限は自動で上がりません。",
    elevate: "許可を申請",
    start: "アクセスを許可",
    cancel: "キャンセル",
    dismiss: "閉じる",
    manage: "コンピューター操作を管理",
    active: "許可中",
    pause: "一時停止",
    paused: "停止中",
    resume: "再開",
    end: "許可を終了",
    confirm: "終了を確定",
    revoke: "再度の許可が必要になります。会話とタスクは残ります。送信済みの操作は取り消せません。",
    shortcut: "一時停止",
    fallback: "ショートカットを登録できません。上部バーまたはトレイから一時停止できます。",
    failure: "デスクトップに接続できません。再試行してください。一時停止にはトレイを使ってください。",
  },
}[guiV2Locale]

const names = { plan: "Plan", redmind: "RedMind", auto: "Auto" }
type Choices = NonNullable<ComputerReply["choices"]>

export function createComputerUse(bridge: ComputerBridge) {
  const [state, publish] = createSignal<ComputerState>({ phase: "off" })
  const [ui, setUI] = createStore<{
    panel?: string
    setupMode?: ComputerMode
    pending?: ComputerCommand["type"]
    error?: string
  }>({})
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
  onCleanup(() => {
    serial++
    unsubscribe()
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
  async function pause() {
    const sessionID = state().sessionID
    if (!sessionID || state().phase !== "active" || ui.pending === "pause") return
    await request({ type: "pause", sessionID })
    if (ui.error) setUI("panel", sessionID)
    // Keep a second click from landing on Resume in the same dialog.
    else if (state().phase === "paused" && ui.panel === sessionID) setUI("panel", undefined)
  }

  return { state, ui, granted, higherMode, syncMode, restoredAgent, request, open, dismiss, pause, resume }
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
    </>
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
  const showBudget = () =>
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
      <h2>
        <Monitor />
        {copy.title}
        <small>{copy.experimental}</small>
      </h2>
      <Show
        when={c.granted()}
        fallback={
          <>
            <p>{copy.privacy}</p>
            <label>
              {copy.app}
              <select
                data-field="app"
                disabled={!!c.ui.pending}
                onChange={(e) => void selectApp(e.currentTarget.value)}
              >
                <option value="">
                  {c.ui.pending === "apps" ? copy.loading : selection.apps.length ? copy.choose : copy.empty}
                </option>
                <For each={selection.apps}>{(app) => <option value={app.id}>{app.label}</option>}</For>
              </select>
            </label>
            <label>
              {copy.window}
              <select
                data-field="window"
                disabled={!!c.ui.pending || !selection.windows.length}
                onChange={(e) => setSelection("windowID", e.currentTarget.value)}
              >
                <option value="">
                  {c.ui.pending === "windows"
                    ? copy.loading
                    : selection.appID && !selection.windows.length
                      ? copy.empty
                      : copy.choose}
                </option>
                <For each={selection.windows}>{(win) => <option value={win.id}>{win.label}</option>}</For>
              </select>
            </label>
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
      <Show when={showBudget() && !selection.confirm}>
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
              <button class="gui-v2-button" type="button" data-action="computer-dismiss" onClick={c.dismiss}>
                {copy.cancel}
              </button>
              <button
                class="gui-v2-button"
                type="button"
                data-action="computer-start"
                disabled={
                  !props.current ||
                  !c.ui.setupMode ||
                  !selection.windowID ||
                  !!c.ui.pending ||
                  c.state().phase !== "setup"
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
