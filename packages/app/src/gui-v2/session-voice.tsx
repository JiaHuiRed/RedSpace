import { createEffect, onCleanup, Show } from "solid-js"
import type { Part } from "@redcode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { VoiceBridge, VoicePhase, VoiceResult } from "./desktop-bridge"
import { windowDrafts } from "./draft-storage"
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

export function recordedVoice(part: Part, sessionID: string, messageID: string) {
  if (part.type === "file" && part.sessionID === sessionID && part.messageID === messageID &&
    part.metadata?.trust !== "untrusted" && typeof part.metadata?.voice === "string" && part.metadata.voice &&
    part.mime === "audio/wav" && part.url.startsWith("data:audio/wav;base64,")) return part.url
}

// Only the desktop's inline 16 kHz mono PCM16 recordings use this player. Don't load audio for every history row.
export function VoicePlayer(props: { wav: string }) {
  const [state, set] = createStore({ playing: false, seconds: 0, failed: false })
  let player!: HTMLAudioElement
  const duration = () => {
    const size = (props.wav.length - "data:audio/wav;base64,".length) * 0.75
    const padding = props.wav.endsWith("==") ? 2 : props.wav.endsWith("=") ? 1 : 0
    return Math.max(0, (size - padding - 44) / 32000)
  }
  const label = () => state.playing ? (zh ? "暂停原声" : "Pause audio") : (zh ? "播放原声" : "Play audio")
  const seconds = () => state.playing ? Math.floor(state.seconds) : Math.ceil(duration())
  const stop = () => player.pause()
  onCleanup(() => {
    if (player.hasAttribute("src")) {
      stop()
      player.removeAttribute("src")
    }
  })
  async function play() {
    if (!player.paused) return stop()
    if (!player.hasAttribute("src")) player.src = props.wav
    set("failed", false)
    try {
      await player.play()
    } catch {
      if (player.hasAttribute("src")) set("failed", true)
    }
  }
  return (
    <span class="voice-clip">
      <audio
        hidden
        preload="none"
        data-slot="voice-player"
        ref={player}
        onPlay={() => set("playing", true)}
        onPause={() => set("playing", false)}
        onTimeUpdate={() => set("seconds", player.currentTime)}
      />
      <button type="button" class="voice-clip-play" data-action="voice-play" aria-label={label()} onClick={play}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d={state.playing ? "M3 2h4v12H3zM9 2h4v12H9z" : "M3 2a1 1 0 0 1 1.5-.87l10 6a1 1 0 0 1 0 1.74l-10 6A1 1 0 0 1 3 14z"} />
        </svg>
        <progress max={duration() || 1} value={state.seconds} aria-hidden="true" />
        {`0:${String(seconds()).padStart(2, "0")}`}
      </button>
      <Show when={state.failed}><span role="status">{zh ? "播放失败" : "Playback failed"}</span></Show>
    </span>
  )
}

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

type Recipient = { name: string; route: string }
export type VoiceRecording = { wav: string; route: string; consent: AbortSignal }

const transcripts = windowDrafts<string>()

export function createSessionVoice(input: {
  scope?: { client: object; key: string }
  busy?: () => boolean
  draftOnly?: boolean
  bridge: VoiceBridge
  enabled: () => boolean
  blocked: () => boolean
  sessionID: string
  title: () => string
  insertDraft?: (text: string) => boolean
  audioModel?: () => Recipient | undefined
  send: (text: string, audio?: VoiceRecording) => Promise<string | undefined>
  reply: (messageID: string) => string | undefined
}) {
  const saved = input.scope && transcripts(input.scope.client, input.scope.key)
  const draft = saved?.read() ?? ""
  saved?.write()
  const [ui, set] = createStore({
    phase: (draft ? "review" : "idle") as State, draft, edited: !!draft,
    prepare: !!draft, wav: "", read: true, message: "",
  })
  const toDraft = () => input.draftOnly || ui.prepare
  let token = ""
  let recipient: Recipient | undefined
  let consent: AbortController | undefined
  let utterance: SpeechSynthesisUtterance | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function dropAudio() {
    consent?.abort()
    consent = undefined
    recipient = undefined
    set("wav", "")
  }

  function close() {
    const id = token
    token = ""
    dropAudio()
    if (id && ["starting", "recording", "processing"].includes(ui.phase)) input.bridge.cancel(id)
    clearTimeout(timer)
    if (utterance) {
      utterance = undefined
      window.speechSynthesis.cancel()
    }
    set("message", "")
    set("edited", false)
    set("draft", "")
    set("phase", "idle")
  }

  const pause = () => {
    dropAudio()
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
  const detachIdentity = onIdentityChanged(() => {
    saved?.clearClient()
    close()
  })

  // Losing OS focus (e.g. to Blender) is fine. A different RedSpace route invalidates even a late A → B → A result.
  const leave = () => ui.phase === "review" && ui.edited ? dropAudio() : close()
  window.addEventListener("hashchange", leave)
  onCleanup(() => {
    window.removeEventListener("hashchange", leave)
    // Never keep audio, consent, unreviewed recognition or an in-flight send.
    if (ui.phase === "review" && ui.edited && ui.draft.trim()) saved?.write(ui.draft)
    window.removeEventListener("offline", pause)
    detachIdentity()
    detachPower?.()
    close()
  })
  createEffect(() => {
    if (!input.enabled()) close()
  })
  createEffect(() => {
    if (input.audioModel?.() !== recipient) dropAudio()
  })
  createEffect(() => {
    // Starting a turn while the user is dictating must not change “add to draft” into “send”.
    if (input.busy?.() && ["starting", "recording", "processing", "review"].includes(ui.phase)) {
      set("prepare", true)
      dropAudio()
    }
  })

  async function record() {
    if (!input.enabled() || input.blocked()) return
    close()
    const id = crypto.randomUUID()
    token = id
    set("prepare", !!input.busy?.())
    recipient = ui.prepare ? undefined : input.audioModel?.()
    set("phase", "starting")
    const progress = (phase: VoicePhase) => {
      if (id === token) set("phase", phase)
    }
    const audio = (wav: string) => {
      if (id === token && ui.phase === "processing" && recipient && recipient === input.audioModel?.()) set("wav", wav)
    }
    const result: VoiceResult = await input.bridge
      .record(id, input.sessionID, progress, recipient ? audio : undefined)
      .catch(() => ({ error: "device" as const }))
    if (id !== token) return
    if ("error" in result) {
      if (result.error !== "empty" && result.error !== "model") dropAudio()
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

  async function confirm(original = false) {
    if (!input.enabled() || input.blocked()) return
    const text = original ? "" : ui.draft.trim()
    let audio: VoiceRecording | undefined
    if (original) {
      if (!ui.wav || !recipient?.route || recipient !== input.audioModel?.()) return
      consent = new AbortController()
      audio = { wav: ui.wav, route: recipient.route, consent: consent.signal }
    } else if (ui.phase !== "review" || !text) return
    if (!original && toDraft()) {
      if (input.insertDraft?.(text)) close()
      return
    }
    if (input.busy?.()) return
    // Sending the recording must not wait for Whisper or let its late result reopen the draft.
    const recording = token
    const id = crypto.randomUUID()
    token = id
    if (ui.phase === "processing") input.bridge.cancel(recording)
    if (original) {
      // Hide the preview, but keep watching the recipient until the reader hands off the WAV.
      set("wav", "")
      set("draft", "")
    } else dropAudio()
    const read = !toDraft() && ui.read
    // Chromium may populate its installed voices asynchronously on the first request.
    if (read) {
      try {
        window.speechSynthesis?.getVoices()
      } catch {
        // A missing voice must never block text delivery.
      }
    }
    set("phase", "sending")
    try {
      const sent = await input.send(text, audio)
      if (id !== token) return
      if (!sent) return close()
      set("draft", "")
      set("message", sent)
      if (!read || !ui.read) return void set("phase", "delivered")
      timer = setTimeout(() => set("phase", "delivered"), 120_000)
      set("phase", "waiting")
    } catch {
      if (id === token) set("phase", "unknown")
    } finally {
      if (id === token) dropAudio()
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
  const active = () => !!ui.wav || ["starting", "processing", "review", "sending", "waiting"].includes(ui.phase)
  const status = () => {
    if (toDraft() && ui.phase === "review" && !ui.wav) return zh ? "转写文字可追加到输入框" : "Add the transcript to your draft"
    if (ui.wav && ui.phase === "review") return zh ? "修改文字不会改变原声" : "Text edits don't change the recording"
    if (ui.wav && (ui.phase === "empty" || ui.phase === "model")) return zh ? "未能转写，仍可发原声" : "No transcript. You can still send audio."
    return copy[ui.phase]
  }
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
            <span role="status">{status()}</span>
            <Show when={ui.phase === "recording"}>
              <button type="button" class="gui-v2-button" data-action="voice-finish" onClick={finish}>
                {label()}
              </button>
            </Show>
            <button type="button" class="gui-v2-button" data-action="voice-close" onClick={close}>
              {ui.phase === "speaking" ? (zh ? "停止朗读" : "Stop reading") : zh ? "关闭" : "Close"}
            </button>
          </div>
          <Show when={ui.wav} keyed>
            {(wav) => (
              <div class="session-voice-audio">
                <VoicePlayer wav={wav} />
                <span>{zh ? `原声发给 OpenAI · ${recipient?.name}，保留在会话中` : `Audio goes to OpenAI · ${recipient?.name} and stays in this chat`}</span>
              </div>
            )}
          </Show>
          <Show when={ui.phase === "review" || !!ui.draft}>
            <textarea
              aria-label={zh ? "语音草稿" : "Voice draft"}
              rows="2"
              maxLength={8192}
              value={ui.draft}
              readOnly={ui.phase !== "review"}
              onInput={(e) => set({ draft: e.currentTarget.value, edited: true })}
              onKeyDown={(e) => e.stopPropagation()}
            />
          </Show>
          <Show when={ui.phase === "review" || !!ui.wav}>
            <div class="session-voice-row">
              <Show when={!toDraft()}><label>
                <input type="checkbox" checked={ui.read} onChange={(e) => set("read", e.currentTarget.checked)} />
                {zh ? "本机朗读短回复" : "Read a short reply locally"}
              </label></Show>
              <div class="session-voice-actions">
                <Show when={ui.phase === "review"}>
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="voice-send"
                    disabled={!ui.draft.trim() || input.blocked()}
                    onClick={() => void confirm()}
                  >
                    {toDraft() ? (zh ? "放入草稿" : "Add to draft") : zh ? (ui.wav ? "只发文字" : "只发送这句话") : "Send text only"}
                  </button>
                </Show>
                <Show when={ui.wav}>
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="voice-send-audio"
                    disabled={input.blocked()}
                    onClick={() => void confirm(true)}
                  >
                    {zh ? "发原声" : "Send audio"}
                  </button>
                </Show>
              </div>
            </div>
          </Show>
        </section>
      </Show>
    ),
  }
}
