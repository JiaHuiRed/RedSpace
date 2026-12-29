import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { createSessionVoice } from "./session-voice"
import { ModelQuotaPanel } from "./session-model-quota"
import type { ProviderQuota } from "@redcode-ai/sdk/v2/client"

const wav = "data:audio/wav;base64,UklGRg=="

test("original speech can be sent once before the local transcript, which cannot reopen the panel", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  const transcript = Promise.withResolvers<{ text: string }>()
  const receipt = Promise.withResolvers<string>()
  const sent: unknown[] = []
  const cancelled: string[] = []
  let finish!: () => void
  const dispose = render(() => {
    const model = { name: "Astra Fast", route: "fast-route" }
    const voice = createSessionVoice({
      sessionID: "ses_voice", title: () => "Maple", enabled: () => true, blocked: () => false,
      audioModel: () => model,
      bridge: {
        record: (_, __, phase, audio) => {
          phase("recording")
          finish = () => { phase("processing"); audio?.(wav) }
          return transcript.promise
        },
        finish: () => finish(), cancel: (id) => cancelled.push(id),
      },
      send: (text, audio) => { sent.push({ text, wav: audio?.wav, route: audio?.route }); return receipt.promise },
      reply: () => undefined,
    })
    return <>{voice.trigger()}{voice.panel()}</>
  }, root)
  try {
    const click = (name: string) => root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!.click()
    click("voice")
    expect(root.querySelector('[data-action="voice-send-audio"]')).toBeNull()
    click("voice-finish")
    expect(sent).toHaveLength(0)
    expect(root.textContent).toContain("OpenAI · Astra Fast")
    const button = root.querySelector<HTMLButtonElement>('[data-action="voice-send-audio"]')!
    button.click()
    button.click()
    expect(sent).toEqual([{ text: "", wav, route: "fast-route" }])
    expect(cancelled).toHaveLength(1)
    transcript.resolve({ text: "too late" })
    await transcript.promise
    await Promise.resolve()
    expect(root.querySelector('[data-slot="voice"]')?.getAttribute("data-phase")).toBe("sending")
    expect(root.querySelector("textarea")).toBeNull()
    receipt.resolve("msg_original")
    await receipt.promise
    expect(root.querySelector('[data-slot="voice"]')?.getAttribute("data-phase")).toBe("waiting")
  } finally { dispose(); root.remove() }
})

test("a model switch, lock or cancelled recording revokes audio without resending it with a text correction", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  const astra = { name: "Astra", route: "astra-route" }
  const [model, setModel] = createSignal<typeof astra | undefined>(astra)
  const sent: unknown[] = []
  let suspend!: () => void
  let late!: () => void
  const dispose = render(() => {
    const voice = createSessionVoice({
      sessionID: "ses_voice", title: () => "Maple", enabled: () => true, blocked: () => false,
      audioModel: model,
      bridge: {
        record: async (_, __, phase, audio) => {
          phase("recording")
          phase("processing")
          late = () => audio?.(wav)
          late()
          return { text: "check" }
        },
        finish() {}, cancel() {}, onSuspend: (fn) => { suspend = fn; return () => {} },
      },
      send: async (text, audio) => { sent.push({ text, audio }); return "msg_corrected" },
      reply: () => undefined,
    })
    return <>{voice.trigger()}{voice.panel()}</>
  }, root)
  try {
    const click = (name: string) => root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!.click()
    const original = () => root.querySelector('[data-action="voice-send-audio"]')
    click("voice")
    await Promise.resolve()
    await Promise.resolve()
    expect(original()).not.toBeNull()
    setModel(undefined)
    setModel(astra)
    late()
    expect(original()).toBeNull()
    click("voice-close")
    click("voice")
    await Promise.resolve()
    await Promise.resolve()
    expect(original()).not.toBeNull()
    suspend()
    expect(original()).toBeNull()
    click("voice-close")
    const old = late
    click("voice")
    await Promise.resolve()
    await Promise.resolve()
    old()
    const field = root.querySelector("textarea")!
    field.value = "corrected"
    field.dispatchEvent(new Event("input", { bubbles: true }))
    click("voice-send")
    expect(sent).toEqual([{ text: "corrected", audio: undefined }])
  } finally { dispose(); root.remove() }
})

test("lock invalidates a pending transcript and keeps a manually edited review draft", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  const pending = Promise.withResolvers<{ text: string }>()
  let suspend: (() => void) | undefined
  let cancel = 0
  let reads = 0
  let sent = 0
  const dispose = render(() => {
    const voice = createSessionVoice({
      sessionID: "ses_voice", title: () => "speaker", enabled: () => true, blocked: () => false,
      bridge: {
        record: async () => ++reads === 1 ? pending.promise : { text: "draft" },
        finish: () => {}, cancel: () => cancel++,
        onSuspend: fn => { suspend = fn; return () => { suspend = undefined } },
      },
      send: async () => String(++sent), reply: () => undefined,
    })
    return <>{voice.trigger()}{voice.panel()}</>
  }, root)
  try {
    const button = root.querySelector<HTMLButtonElement>('[data-action="voice"]')!
    button.click()
    suspend!()
    pending.resolve({ text: "late" })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cancel).toBe(1)
    expect(root.querySelector("textarea")).toBeNull()
    button.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    const area = root.querySelector("textarea")!
    area.value = "我的改稿"
    area.dispatchEvent(new Event("input", { bubbles: true }))
    suspend!()
    expect(root.querySelector("textarea")?.value).toBe("我的改稿")
    window.dispatchEvent(new Event("offline"))
    expect(root.querySelector("textarea")?.value).toBe("我的改稿")
    window.dispatchEvent(new Event("gui-v2:identity-changed"))
    expect(root.querySelector("textarea")).toBeNull()
    button.click()
    window.dispatchEvent(new Event("offline"))
    await Promise.resolve()
    await Promise.resolve()
    expect(cancel).toBe(2)
    expect(root.querySelector("textarea")).toBeNull()
    expect(sent).toBe(0)
  } finally { dispose(); root.remove() }
  expect(suspend).toBeUndefined()
})

test("tiny positive quota never rounds to zero or a full window", () => {
  const root = document.createElement("div")
  const quota = { primary: { usedPercent: 99.998 } } as ProviderQuota
  const dispose = render(() => <ModelQuotaPanel title="p" quotas={[quota]} />, root)
  try {
    expect(root.textContent).toContain("<0.1%")
    expect(root.textContent).toContain(">99.9%")
  } finally { dispose(); root.remove() }
})
