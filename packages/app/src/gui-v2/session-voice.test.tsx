import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import { createSessionVoice } from "./session-voice"
import { ModelQuotaPanel } from "./session-model-quota"
import type { ProviderQuota } from "@redcode-ai/sdk/v2/client"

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
