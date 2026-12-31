import { expect, test, type Page } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

const sessionID = fixture.sourceID
const heard = "广州市法地产中介协会分析。"
const voice = '[data-slot="voice"]'
const mic = '[data-action="voice"]'
const profile = { id: "voice-fixture", name: "Maple", soulID: "maple", directory: fixture.directory }
type Prompt = { messageID: string; parts: { type: string; id: string; text: string }[] }
const fast = { providerID: "openai", id: "gpt-6.3-astra-fast" }
const audio = Buffer.alloc(32044)
audio.write("RIFF")
audio.writeUInt32LE(audio.length - 8, 4)
audio.write("WAVEfmt ", 8)
audio.writeUInt32LE(16, 16)
audio.writeUInt16LE(1, 20)
audio.writeUInt16LE(1, 22)
audio.writeUInt32LE(16000, 24)
audio.writeUInt32LE(32000, 28)
audio.writeUInt16LE(2, 32)
audio.writeUInt16LE(16, 34)
audio.write("data", 36)
audio.writeUInt32LE(audio.length - 44, 40)
const wav = `data:audio/wav;base64,${audio.toString("base64")}`

async function open(page: Page, mode: "chat" | "code", original?: "new" | "existing" | "dock", busy = false) {
  const session = {
    ...fixture.sessions[0]!,
    mode,
    ...(original && { model: fast }),
    ...(original === "dock" && { time: { created: Date.now(), updated: Date.now() } }),
    ...(mode === "chat" ? { companionID: profile.id, soul: profile.soulID } : {}),
  }
  const dark = mode === "chat" && original !== "new"
  await page.setViewportSize({ width: dark ? 620 : 1366, height: 768 })
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" })
  await page.addInitScript(
    ({ text, wallpaper, wav }) => {
      if (wallpaper) {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="620" height="768"><rect width="620" height="768" fill="#32385c"/></svg>'
        localStorage.setItem(
          "RedCode.media.dat:settings.media.v1",
          JSON.stringify({ chatBackground: "data:image/svg+xml," + encodeURIComponent(svg) }),
        )
      }
      localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
      const original = window.fetch.bind(window)
      window.fetch = (input, init) => {
        if (new URL(input instanceof Request ? input.url : input, location.href).pathname !== "/global/event")
          return original(input, init)
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            Object.assign(window, {
              emitVoice: (event: unknown) =>
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
            })
          },
        })
        return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }))
      }
      let finish: () => void
      const log: string[] = []
      Object.assign(window, {
        voiceLog: log,
        voice: {
          record: (id: string, target: string, phase: (p: string) => void, audio?: (wav: string) => void) =>
            new Promise((resolve) => {
              log.push("record:" + target)
              phase("recording")
              finish = () => {
                phase("processing")
                audio?.(wav)
                resolve({ text })
              }
            }),
          finish: () => finish(),
          cancel: () => log.push("cancel"),
        },
        lateTranscript: () => finish(),
        SpeechSynthesisUtterance: class {
          constructor(public text: string) {}
        },
      })
      Object.defineProperty(window, "speechSynthesis", {
        value: {
          getVoices: () => [
            { lang: "zh-CN", localService: false },
            { lang: "zh-CN", localService: true },
          ],
          speak: (item: SpeechSynthesisUtterance) =>
            log.push((item.voice?.localService ? "local:" : "remote:") + item.text),
          cancel: () => log.push("stop"),
        },
      })
    },
    { text: heard, wallpaper: dark, wav },
  )
  await mockRedCodeServer(page, {
    ...fixture,
    ...(original && {
      provider: {
        all: [{ id: "openai", name: "OpenAI", models: { [fast.id]: {
          ...fast, name: "GPT-6.3 Astra Fast", api: { id: "gpt-6.3-astra", npm: "@ai-sdk/openai" },
          options: { redspaceVoiceRoute: "voice-fast-route" },
          capabilities: { input: { audio: true, image: true } },
        } } }],
        default: { openai: fast.id },
      },
    }),
    sessions: [session, fixture.sessions[1]!],
    pageMessages: (id) => ({ items: original === "dock" && id === sessionID ? [{
      info: { id: "msg_voice", sessionID, role: "user", time: { created: Date.now() }, model: { providerID: fast.providerID, modelID: fast.id } },
      parts: [{ type: "file", sessionID, messageID: "msg_voice", id: "prt_voice", mime: "audio/wav",
        filename: "voice.wav", metadata: { voice: "previous" }, url: wav }],
    }] : [] }),
  })
  await page.route(
    (url) => url.pathname === "/companion",
    (route) => route.fulfill({ json: original === "dock"
      ? [{ id: "qiuqiu", name: "秋秋", directory: "C:/RedCode/companions/qiuqiu" }, profile]
      : [profile] }),
  )
  await page.route("**/verify-v2-host.html*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
    }),
  )
  const prompts: Prompt[] = []
  const headers: Record<string, string>[] = []
  const creates: unknown[] = []
  if (original === "new") {
    await page.route((url) => url.pathname === "/session", (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      creates.push(route.request().postDataJSON())
      return route.fulfill({ json: session })
    })
  }
  let allow = false
  let checks = 0
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/prompt_async`,
    (route) => {
      prompts.push(route.request().postDataJSON())
      headers.push(route.request().headers())
      return route.fulfill({ status: 204 })
    },
  )
  await page.route(
    (url) => url.pathname.startsWith(`/session/${sessionID}/message/`),
    (route) => {
      const prompt = prompts.find((item) => route.request().url().includes(item.messageID))
      checks++
      if (!prompt || !allow) return route.fulfill({ status: 404, json: {} })
      return route.fulfill({
        json: {
          info: { id: prompt.messageID, sessionID, role: "user" },
          parts: prompt.parts.map((part) => ({
            ...part, sessionID, messageID: prompt.messageID,
            ...("mime" in part && part.mime === "audio/wav" && { metadata: { voice: "voice-fixture" } }),
          })),
        },
      })
    },
  )
  if (busy) await page.route((url) => url.pathname === "/session/status", (route) =>
    route.fulfill({ json: { [sessionID]: { type: "busy" } } }))
  const owner = mode === "code" ? fixture.project.id : profile.id
  const hash = original === "dock" ? `code/${fixture.project.id}/${fixture.targetID}`
    : `${mode}/${owner}/${original === "new" ? "new" : sessionID}`
  await page.goto(`/verify-v2-host.html?local-media#${hash}`)
  await expect(page.locator(mic).first()).toBeEnabled({ timeout: 30_000 })
  return {
    prompts,
    headers,
    creates,
    allow: () => {
      allow = true
    },
    checks: () => checks,
    log: () => page.evaluate(() => (window as unknown as { voiceLog: string[] }).voiceLog),
  }
}

test("switching side chat cancels a recording and keeps voice history with its recipient", async ({ page }, info) => {
  const host = await open(page, "chat", "dock")
  await page.locator('[data-action="daily-toggle"]').click()
  const dock = page.locator("#daily-dock")
  const pick = (id: string) => dock.locator(`[data-dock-companion-id="${id}"]`).click()
  const player = dock.locator(".session-reader-row audio[data-slot=voice-player]")
  await dock.locator(mic).click()
  await expect(dock.locator(voice)).toHaveAttribute("data-phase", "recording")
  await pick(profile.id)
  await expect(player).toHaveCount(1)
  await page.evaluate(() => (window as unknown as { lateTranscript(): void }).lateTranscript())
  expect(await host.log()).toContain("cancel")
  await expect(dock.locator(voice)).toHaveCount(0)
  await expect(player).not.toHaveAttribute("src", /.+/)
  await dock.locator('[data-action="voice-play"]').click()
  await expect(player).toHaveJSProperty("paused", false)
  await dock.locator(mic).click()
  await dock.locator('[data-action="voice-finish"]').click()
  await expect(dock.locator('[data-action="voice-send-audio"]')).toBeInViewport()
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("voice-dock.png") })
  await pick("qiuqiu")
  await expect(player).toHaveCount(0)
  await pick(profile.id)
  await expect(player).toHaveCount(1)
  await expect(dock.locator(voice)).toHaveCount(0)
  expect(host.prompts).toHaveLength(0)
})

for (const target of ["existing", "new"] as const) {
  test(`original speech in ${target} Chat sends one WAV to the selected alias without consuming a typed draft`, async ({ page }, info) => {
    const host = await open(page, "chat", target)
    await expect(page.locator("main .gui-v2-model-name").first()).toHaveText("GPT-6.3 Astra Fast")
    const draft = page.locator('[data-slot="draft"]')
    await draft.fill("Keyboard draft")
    await page.locator(mic).click()
    await page.locator('[data-action="voice-finish"]').click()
    await expect(page.locator(voice + " textarea")).toHaveValue(heard)
    const send = page.locator('[data-action="voice-send-audio"]')
    await expect(send).toBeInViewport()
    await expect(page.locator(voice)).toContainText("GPT-6.3 Astra Fast")
    await page.locator('[data-action="voice-play"]').click()
    await expect(page.locator("audio[data-slot=voice-player]")).toHaveJSProperty("paused", false)
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("original.png") })
    expect(host.creates).toHaveLength(0)
    expect(host.prompts).toHaveLength(0)
    await send.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await expect.poll(host.checks).toBeGreaterThan(0)
    await expect(page.locator(voice)).toHaveAttribute("data-phase", "sending")
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("data:audio")
    expect(host.creates).toHaveLength(target === "new" ? 1 : 0)
    if (target === "new") expect(host.creates[0]).toMatchObject({ companionID: profile.id, model: fast })
    expect(host.headers).toEqual([expect.objectContaining({ "x-redspace-input": "desktop", "x-redspace-voice": "voice-fast-route" })])
    expect(host.prompts).toHaveLength(1)
    expect(host.prompts[0]).toMatchObject({
      model: { providerID: fast.providerID, modelID: fast.id },
      parts: [{ type: "file", id: expect.any(String), filename: "voice.wav", mime: "audio/wav", url: wav }],
    })
    host.allow()
    if (target === "new") await page.waitForURL((url) => url.hash === `#chat/${profile.id}/${sessionID}`)
    else await expect(page.locator(voice)).toHaveAttribute("data-phase", "waiting")
    await expect(draft).toHaveValue("Keyboard draft")
    expect(host.prompts).toHaveLength(1)
    if (target === "existing") {
      await page.locator('[data-action="voice-close"]').click()
      await page.locator('[data-slot="attachment-picker"]').setInputFiles({
        name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("next draft"),
      })
      await expect(page.locator('[data-slot="attachment"]')).toContainText("note.txt")
      await page.locator('[data-action="send-message"]').click()
      await expect.poll(() => host.prompts.length).toBe(2)
      expect(host.headers[1]).not.toHaveProperty("x-redspace-voice")
    }
  })
}

for (const mode of ["code", "chat"] as const) {
  test(`${mode} confirms only edited speech, waits for receipt and reads its own reply`, async ({ page }, info) => {
    const host = await open(page, mode)
    const draft = page.locator('[data-slot="draft"]')
    await draft.fill("Keyboard draft")
    await page.locator('[data-slot="attachment-picker"]').setInputFiles({
      name: "private.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("private attachment"),
    })
    await expect(page.locator('[data-slot="attachment"]')).toContainText("private.txt")
    await draft.focus()
    await page.keyboard.press("ControlOrMeta+Shift+m")
    await expect(page.locator(voice)).toContainText(fixture.expected.sourceTitle)
    await expect(page.locator(voice)).toHaveAttribute("data-phase", "recording")
    await page.keyboard.press("ControlOrMeta+Shift+m")
    const edit = page.locator(voice + " textarea")
    await expect(edit).toHaveValue(heard)
    await page.keyboard.press("ControlOrMeta+Shift+m")
    await expect(edit).toHaveValue(heard)
    expect(await host.log()).toEqual(["record:" + sessionID])
    await edit.fill("")
    await expect(page.locator('[data-action="voice-send"]')).toBeDisabled()
    const text = (mode === "code" ? "! " : "/help ") + heard.replace("法地", "房地")
    await edit.fill(text)
    await expect(page.locator('[data-action="voice-send"]')).toBeInViewport()
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("voice.png") })
    expect(host.prompts).toHaveLength(0)
    await page.locator('[data-action="voice-send"]').evaluate((button: HTMLButtonElement) => {
      button.click()
      button.click()
    })
    await expect.poll(host.checks).toBeGreaterThan(0)
    await expect(page.locator(voice)).toHaveAttribute("data-phase", "sending")
    host.allow()
    await expect(page.locator(voice)).toHaveAttribute("data-phase", "waiting")
    expect(host.prompts).toHaveLength(1)
    const prompt = host.prompts[0]!
    expect(host.headers[0]).not.toHaveProperty("x-redspace-voice")
    expect(prompt.parts).toEqual([{ type: "text", text, id: expect.any(String) }])
    await expect(draft).toHaveValue("Keyboard draft")
    await expect(page.locator('[data-slot="attachment"]')).toContainText("private.txt")

    const [user, answer] = structuredClone(fixture.messages[sessionID]!.slice(0, 2))
    user!.info.id = prompt.messageID
    answer!.info.parentID = prompt.messageID
    const reply = { ...answer!.parts[0]!, text: "收到。\n```sh\nsecret\n```" }
    await page.evaluate(
      ({ directory, events }) => {
        const { emitVoice } = window as unknown as { emitVoice(event: unknown): void }
        for (const payload of events) emitVoice({ directory, payload })
      },
      {
        directory: fixture.directory,
        events: [
          { type: "message.updated", properties: { info: user!.info } },
          {
            type: "message.part.updated",
            properties: { part: { ...prompt.parts[0], sessionID, messageID: prompt.messageID } },
          },
          { type: "message.updated", properties: { info: answer!.info } },
          { type: "message.part.updated", properties: { part: reply } },
        ],
      },
    )
    await expect.poll(host.log).toEqual(["record:" + sessionID, "local:收到。"])
    await page.locator('[data-action="voice-close"]').click()
    await expect.poll(host.log).toContain("stop")
  })
}

test("an existing shortcut wins over the new mic default and remapping takes effect immediately", async ({ page }, info) => {
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ keybinds: { "file.attach": "mod+shift+m" } }))
  })
  const host = await open(page, "code")
  await expect(page.locator(mic)).not.toHaveAttribute("aria-keyshortcuts")
  await page.keyboard.press("ControlOrMeta+Shift+m")
  expect(await host.log()).toEqual([])
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="keys"]').click()
  const edit = page.locator('[data-keybind="v2.voice.toggle"] [data-action="shortcut-record"]')
  await edit.click()
  await edit.press("ControlOrMeta+Shift+u")
  await expect(page.locator('[data-slot="shortcut-error"]')).toBeVisible()
  await edit.press("Alt+7")
  await expect(edit).toContainText(/Alt.*7|⌥.*7/)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("voice-keys.png") })
  await page.keyboard.press("Escape")
  await expect(page.locator(mic)).toHaveAttribute("aria-keyshortcuts", "Alt+7")
  await page.keyboard.press("Alt+7")
  await expect(page.locator(voice)).toHaveAttribute("data-phase", "recording")
  await page.locator('[data-action="voice-finish"]').click()
  await expect(page.locator(voice + " textarea")).toHaveValue(heard)
  expect(host.prompts).toHaveLength(0)
})

test("busy dictation restores only corrected text to the original reader, without sending", async ({ page }) => {
  const host = await open(page, "code", undefined, true)
  const draft = page.locator('main [data-slot="draft"]')
  await draft.fill("typed")
  await expect(page.locator('[data-action="send-timing"]')).toBeVisible()
  await page.locator(mic).click()
  await page.locator('[data-action="voice-finish"]').click()
  const edit = page.locator(voice + " textarea")
  await edit.fill("corrected")
  const go = (id: string) => page.evaluate((hash) => { location.hash = hash }, `#code/${fixture.project.id}/${id}`)
  await go(fixture.targetID)
  await expect(edit).toHaveCount(0)
  await go(fixture.sourceID)
  await expect(edit).toHaveValue("corrected")
  await expect(page.locator('[data-action="voice-send-audio"]')).toHaveCount(0)
  await page.locator('[data-action="voice-send"]').click()
  await expect(draft).toHaveValue("typed\ncorrected")
  await go(fixture.targetID)
  await expect(draft).toHaveValue("")
  await go(fixture.sourceID)
  await expect(draft).toHaveValue("typed\ncorrected")
  await expect(edit).toHaveCount(0)
  expect(host.prompts).toHaveLength(0)
})

test("switching A to B to A drops a late recording", async ({ page }) => {
  const host = await open(page, "code")
  await page.locator(mic).click()
  await expect(page.locator(voice)).toHaveAttribute("data-phase", "recording")
  for (const id of [fixture.targetID, fixture.sourceID]) {
    await page.evaluate((hash) => {
      location.hash = hash
    }, `#code/${fixture.project.id}/${id}`)
    await expect(page.locator(voice)).toHaveCount(0)
    await expect(page.locator(mic)).toBeEnabled()
  }
  await page.evaluate(() => (window as unknown as { lateTranscript(): void }).lateTranscript())
  await expect(page.locator(voice)).toHaveCount(0)
  expect(await host.log()).toContain("cancel")
  expect(host.prompts).toHaveLength(0)
})
