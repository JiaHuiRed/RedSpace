import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { VoiceBridge, VoicePhase, VoiceResult } from "./desktop-bridge"
import { onIdentityChanged } from "./account-change"
import { guiV2Locale } from "./strings"
import { bindAccessoryShortcut, shortcutAria, shortcutTooltip, voiceShortcut, workspaceBinding } from "./workspace-shortcuts"
import "./session-voice.css"

const zh = guiV2Locale === "zh"
const copy = {
  idle: zh ? "语音对话" : "Voice conversation",
  starting: zh ? "正在打开麦克风…" : "Opening microphone…",
  recording: zh ? "正在听 · 最长 45 秒" : "Listening · up to 45 s",
  processing: zh ? "正在本机转写…" : "Transcribing locally…",
  review: zh ? "确认后按当前模型发送文字" : "Confirm to send text to the current model",
  sending: zh ? "正在核对收件…" : "Confirming delivery…",
  unknown: zh
    ? "未确认送达，请先核对会话。不会自动重发。"
    : "Check the conversation for delivery. No automatic resend.",
  waiting: zh ? "已送达，等待回复…" : "Delivered, waiting for reply…",
  speaking: zh ? "正在本机朗读" : "Speaking locally",
  delivered: zh ? "已送达" : "Delivered",
  silent: zh ? "无法在本机朗读，请查看文字回复" : "Local speech unavailable. See the reply in the conversation.",
  setup: zh
    ? "请先在源码目录运行 .\\script\\setup-voice.ps1 安装本地语音包"
    : "Run .\\script\\setup-voice.ps1 in the source checkout first.",
  device: zh
    ? "无法录音，请检查默认麦克风和 Windows 麦克风权限"
    : "Check your default microphone and Windows microphone access.",
  model: zh ? "本机转写失败，请检查语音包" : "Local transcription failed. Check the voice pack.",
  busy: zh ? "另一个窗口正在使用语音" : "Voice is in use in another window.",
  empty: zh ? "没听清，请再说一次" : "No speech detected. Try again.",
  cancelled: zh ? "录音已取消" : "Recording cancelled",
}
type State = keyof typeof copy

// Read only short prose from the completed assistant step. Never pass raw tool output to speech synthesis.
export function spokenReply(text: string) {
  return text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, "")
    .replace(/!\[[^\]]*\]\([^)]+\)|`[^`]*`|https?:\/\/\S+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .split("\n")
    .filter((line) => !line.includes("|") && !/(?:[a-z]:[\\/]|\/\w+\/|^ {4})/i.test(line))
    .map((line) => line.replace(/^[\s#>*-]+|[*_]/g, "").trim())
    .join(" ")
    .trim()
    .slice(0, 220)
}

export function createSessionVoice(input: {
  bridge: VoiceBridge
  enabled: () => boolean
  blocked: () => boolean
  sessionID: string
  title: () => string
  insertDraft?: (text: string) => boolean
  send: (text: string) => Promise<string>
  reply: (messageID: string) => string | undefined
}) {
  const [ui, set] = createStore({ phase: "idle" as State, draft: "", read: true, message: "" })
  let token = ""
  let utterance: SpeechSynthesisUtterance | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function close() {
    const id = token
    token = ""
    if (id && ["starting", "recording", "processing"].includes(ui.phase)) input.bridge.cancel(id)
    clearTimeout(timer)
    if (utterance) {
      utterance = undefined
      window.speechSynthesis.cancel()
    }
    set("message", "")
    set("draft", "")
    set("phase", "idle")
  }

  const pause = () => {
    if (["starting", "recording", "processing"].includes(ui.phase)) {
      close()
      set("phase", "cancelled")
    } else if (ui.phase === "speaking" || ui.phase === "waiting") {
      close()
      set("phase", "delivered")
    } else if (ui.phase === "sending") {
      // A pending acknowledgement must still resolve, with no automatic speech.
      set("read", false)
    }
    // An editable transcript remains a local draft and is never sent on wake.
  }
  const detachPower = input.bridge.onSuspend?.(pause)
  window.addEventListener("offline", pause)
  const detachIdentity = onIdentityChanged(close)

  // Losing OS focus (e.g. to Blender) is fine. A different RedSpace route invalidates even a late A → B → A result.
  window.addEventListener("hashchange", close)
  onCleanup(() => {
    window.removeEventListener("hashchange", close)
    window.removeEventListener("offline", pause)
    detachIdentity()
    detachPower?.()
    close()
  })
  createEffect(() => {
    if (!input.enabled()) close()
  })

  async function record() {
    if (!input.enabled() || input.blocked()) return
    close()
    const id = crypto.randomUUID()
    token = id
    set("phase", "starting")
    const progress = (phase: VoicePhase) => {
      if (id === token) set("phase", phase)
    }
    const result: VoiceResult = await input.bridge
      .record(id, input.sessionID, progress)
      .catch(() => ({ error: "device" as const }))
    if (id !== token) return
    if ("error" in result) {
      set("phase", result.error)
      return
    }
    set("draft", result.text)
    set("phase", "review")
  }

  function finish() {
    if (ui.phase !== "recording") return
    set("phase", "processing")
    input.bridge.finish(token)
  }

  async function confirm() {
    const text = ui.draft.trim()
    if (ui.phase !== "review" || !text || !input.enabled() || input.blocked()) return
    if (input.insertDraft) {
      if (input.insertDraft(text)) close()
      return
    }
    const id = token
    // Chromium may populate its installed voices asynchronously on the first request.
    if (ui.read) {
      try {
        window.speechSynthesis?.getVoices()
      } catch {
        // A missing voice must never block text delivery.
      }
    }
    set("phase", "sending")
    try {
      const sent = await input.send(text)
      if (id !== token) return
      set("draft", "")
      set("message", sent)
      if (!ui.read) return void set("phase", "delivered")
      timer = setTimeout(() => set("phase", "delivered"), 120_000)
      set("phase", "waiting")
    } catch {
      if (id === token) set("phase", "unknown")
    }
  }

  createEffect(() => {
    if (ui.phase !== "waiting") return
    const text = input.reply(ui.message)
    if (text === undefined) return
    clearTimeout(timer)
    const spoken = spokenReply(text)
    if (!spoken) return void set("phase", "delivered")
    try {
      const voices = window.speechSynthesis.getVoices().filter((voice) => voice.localService)
      const voice = voices.find((item) => /^zh[-_]CN/i.test(item.lang)) ?? voices.find((item) => /^zh/i.test(item.lang))
      if (!voice) return void set("phase", "silent")
      const current = new SpeechSynthesisUtterance(spoken)
      current.voice = voice
      current.lang = voice.lang
      current.onend = current.onerror = (event: Event) => {
        if (utterance !== current) return
        utterance = undefined
        set("phase", event.type === "end" ? "delivered" : "silent")
      }
      utterance = current
      set("phase", "speaking")
      window.speechSynthesis.speak(current)
    } catch {
      utterance = undefined
      set("phase", "silent")
    }
  })

  const label = () => (ui.phase === "recording" ? (zh ? "结束录音" : "Finish recording") : copy.idle)
  const active = () => ["starting", "processing", "review", "sending", "waiting"].includes(ui.phase)
  return {
    trigger: () => (
      <button
        type="button"
        class="reader-accessory-button"
        data-action="voice"
        ref={(button) => bindAccessoryShortcut(button, voiceShortcut)}
        aria-keyshortcuts={shortcutAria(workspaceBinding(voiceShortcut))}
        data-v2-tooltip={shortcutTooltip(label(), voiceShortcut)}
        aria-label={label()}
        aria-pressed={ui.phase === "recording"}
        disabled={ui.phase !== "recording" && (active() || input.blocked())}
        onClick={() => (ui.phase === "recording" ? finish() : void record())}
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <rect x="9" y="2.5" width="6" height="12" rx="3" />
          <path d="M5.5 10.5v1a6.5 6.5 0 0 0 13 0v-1M12 18v3.5M9 21.5h6" />
        </svg>
      </button>
    ),
    panel: () => (
      <Show when={ui.phase !== "idle"}>
        <section data-slot="voice" data-phase={ui.phase} class="session-voice">
          <div class="session-voice-row">
            <strong title={input.title()}>{input.title()}</strong>
            <span role="status">{copy[ui.phase]}</span>
            <Show when={ui.phase === "recording"}>
              <button type="button" class="gui-v2-button" data-action="voice-finish" onClick={finish}>
                {label()}
              </button>
            </Show>
            <button type="button" class="gui-v2-button" data-action="voice-close" onClick={close}>
              {ui.phase === "speaking" ? (zh ? "停止朗读" : "Stop reading") : zh ? "关闭" : "Close"}
            </button>
          </div>
          <Show when={ui.phase === "review" || !!ui.draft}>
            <textarea
              aria-label={zh ? "语音草稿" : "Voice draft"}
              rows="2"
              maxLength={8192}
              value={ui.draft}
              readOnly={ui.phase !== "review"}
              onInput={(e) => set("draft", e.currentTarget.value)}
              onKeyDown={(e) => e.stopPropagation()}
            />
          </Show>
          <Show when={ui.phase === "review"}>
            <div class="session-voice-row">
              <Show when={!input.insertDraft}><label>
                <input type="checkbox" checked={ui.read} onChange={(e) => set("read", e.currentTarget.checked)} />
                {zh ? "本机朗读短回复" : "Read a short reply locally"}
              </label></Show>
              <button
                type="button"
                class="gui-v2-button"
                data-action="voice-send"
                disabled={!ui.draft.trim() || input.blocked()}
                onClick={() => void confirm()}
              >
                {input.insertDraft ? (zh ? "放入草稿" : "Add to draft") : (zh ? "只发送这句话" : "Send this text only")}
              </button>
            </div>
          </Show>
        </section>
      </Show>
    ),
  }
}
