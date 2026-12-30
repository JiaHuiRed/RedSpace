import { expect, test } from "@playwright/test"
import { openV2RailTool } from "../utils/v2-rail"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { apiPath, json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

function silentWav(seconds: number) {
  const bytes = 8000 * 2 * seconds
  const wav = Buffer.alloc(44 + bytes)
  wav.write("RIFF")
  wav.writeUInt32LE(36 + bytes, 4)
  wav.write("WAVEfmt ", 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write("data", 36)
  wav.writeUInt32LE(bytes, 40)
  return wav
}

test("a local song keeps playing through session and Chat views while the island follows its timed lyrics", async ({
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: "light" })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({
    keybinds: { "v2.musicToggle": "mod+alt+b", "v2.musicNext": "mod+alt+v", "v2.musicPrev": "mod+alt+g" },
  })))
  const folder = info.outputPath("Local music")
  await mkdir(join(folder, "Disc 1"), { recursive: true })
  const wav = silentWav(24)
  const longLine = "A long lyric travels through the compact island while the music continues to play"
  await Promise.all([
    writeFile(join(folder, "Disc 1", "01 Red.wav"), wav),
    writeFile(
      join(folder, "Disc 1", "01 Red.LRC"),
      `[00:00.00]Intro\n[00:00.50]First line\n[00:10.00]Second line\n[00:16.00]${longLine}`,
    ),
    writeFile(join(folder, "Disc 1", "02 Space.wav"), wav),
  ])
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(apiPath("/companion"), (route) => json(route, [
    { id: "music_guest", name: "Music guest", directory: "D:/test/companions/music" },
  ]))
  await page.goto("/v2.html#code")
  const island = page.locator(".gui-v2-header .workbench-island"),
    caption = island.locator("[data-slot=music-caption]")
  const action = (name: string) => page.locator('[data-action="music-' + name + '"]')
  await expect(island.locator("[data-island-tab=working]")).toBeVisible()
  await openV2RailTool(page, "music")
  const choose = page.waitForEvent("filechooser")
  await action("add").click()
  await (await choose).setFiles(folder)
  await expect(action("track")).toHaveCount(2)
  const player = island.locator(".music-panel")
  await expect(player).toBeVisible()
  expect(await player.evaluate((el) => getComputedStyle(el).color)).toBe(
    await island.evaluate((el) => getComputedStyle(el).color),
  )
  await action("play").click()
  const audio = page.locator("audio[data-slot=music-audio]")
  // 取 currentSrc 必须等真正开始播放：点击后立即读会是空串，后面就验不到「切视图不换源」。
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0)
  const src = await audio.evaluate((el: HTMLAudioElement) => el.currentSrc)
  expect(src).not.toBe("")
  await expect(caption).toHaveText("First line")
  const seek = (seconds: number) =>
    island.locator(".music-progress input").evaluate((el: HTMLInputElement, value) => {
      el.value = String(value)
      el.dispatchEvent(new Event("input", { bubbles: true }))
    }, seconds)
  await seek(17)
  await expect(caption.locator("[data-scroll]")).toHaveText(longLine)
  await seek(12)
  await expect(caption).toHaveText("Second line")
  await openV2RailTool(page, "music")
  await expect(island.locator("[data-island-tab=idle]")).toBeVisible()
  await expect(caption).toHaveCount(0)
  await page.keyboard.press("Control+Alt+b")
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
  await page.keyboard.press("Control+Alt+b")
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(false)
  await expect(island.locator("[data-island-tab=idle]")).toBeVisible()
  await page.locator('[data-rail-owner="music_guest"]').click()
  await expect(page.locator("main")).toHaveAttribute("data-workspace", "chat")
  expect(await audio.evaluate((el: HTMLAudioElement) => [el.currentSrc, el.paused, el.currentTime >= 12])).toEqual([
    src,
    false,
    true,
  ])
  await action("toggle-mode").click()
  await expect(caption).toHaveText("Second line")
  await expect(island.locator(".music-panel")).toHaveCount(0)
  await action("caption").hover()
  await action("next").click()
  await expect(caption).toHaveText("02 Space")
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(false)
  const clock = () => audio.evaluate((el: HTMLAudioElement) => el.currentTime)
  await action("mode").click()
  await seek(23.8)
  await expect.poll(clock).toBeLessThan(3)
  await expect(caption).toHaveText("02 Space")
  await action("mode").click()
  await action("next").click()
  await expect(caption).toHaveText("First line")
  await action("prev").click()
  await expect(caption).toHaveText("02 Space")
  await expect.poll(clock).toBeGreaterThan(0)
  await action("mode").click()
  await seek(23.8)
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
  await expect(caption).toHaveText("02 Space")
  await action("mode").click()
  await action("play").click()
  await seek(23.8)
  await expect(caption).toHaveText("First line")
  await action("next").click()
  await expect(caption).toHaveText("02 Space")
  await expect.poll(clock).toBeGreaterThan(0)
  await action("play").click()
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
  await page.locator('[data-rail-owner="' + fixture.project.id + '"]').click()
  await expect(page.locator("main")).toHaveAttribute("data-workspace", "code")
  await expect(caption).toHaveText("02 Space")
  await openV2RailTool(page, "browser")
  await expect(page.locator("[data-component=html-preview-pane]")).toBeVisible()
})

test("links play in the same queue, and unreadable pages leave the current song alone", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 740 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const wav = silentWav(30)
  const requests: string[] = []
  await page.route("https://*.example/**", (route) => {
    const url = new URL(route.request().url())
    requests.push(url.pathname)
    if (url.hostname === "media.example") {
      return route.fulfill({ contentType: "audio/wav", body: wav })
    }
    const body = {
      "/show": `<base href="https://media.example/disc/"><audio><source src="Blue%20Sky.wav?sample=2"></audio>`,
      "/episode": `<meta property="og:audio" content="https://media.example/live?sample=3">`,
      "/share": `<script>document.title="unexpected"</script><img src="/unexpected"><audio src="file:///unexpected.wav"></audio>`,
    }[url.pathname]
    return route.fulfill({ contentType: "text/html", headers: { "access-control-allow-origin": "*" }, body })
  })
  await page.goto("/v2.html#code")
  await openV2RailTool(page, "music")
  const panel = page.locator(".music-panel")
  const input = panel.locator('input[type="url"]')
  const audio = page.locator("audio[data-slot=music-audio]")
  const track = panel.locator('[data-action="music-track"]')
  const title = panel.locator('[data-slot="music-title"]')
  const submit = async (value: string) => {
    await input.fill(value)
    await input.press("Enter")
  }
  const playing = () => audio.evaluate((el: HTMLAudioElement) => !el.paused && el.currentTime > 0 && el.currentSrc)
  await expect(input).toBeVisible()
  if (process.env.REDCODE_E2E_CAPTURE_MUSIC === "1") await panel.screenshot({ path: info.outputPath("sources.png") })
  await submit("file:///invalid.wav")
  await expect(panel.getByRole("alert")).toContainText("HTTPS")
  expect(requests).toHaveLength(0)
  const direct = "https://media.example/First.wav?sample=1"
  await submit(direct)
  await expect.poll(playing).toBe(direct)
  await expect(title).toHaveText("First")
  await expect(input).toHaveValue("")
  await submit("https://radio.example/share")
  await expect(panel.getByRole("alert")).toContainText("音频直链")
  await expect(track).toHaveCount(1)
  expect(await playing()).toBe(direct)
  expect(requests).not.toContain("/unexpected")
  await expect(page).not.toHaveTitle("unexpected")
  await submit("https://radio.example/show")
  await expect.poll(playing).toBe("https://media.example/disc/Blue%20Sky.wav?sample=2")
  await expect(title).toHaveText("Blue Sky")
  await submit("https://radio.example/episode")
  await expect.poll(playing).toBe("https://media.example/live?sample=3")
  await submit(direct)
  await expect.poll(playing).toBe(direct)
  await expect(track).toHaveCount(3)
  await panel.locator('[data-action="music-next"]').click()
  await expect(title).toHaveText("Blue Sky")
  await panel.locator('[data-action="music-play"]').click()
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem("RedSpace.gui-v2.music.v1"))).not.toContain("sample=")
  await expect(panel).not.toContainText("sample=")
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(input).toBeInViewport()
  const progress = panel.locator(".music-progress input")
  expect(await progress.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2) === el
  })).toBe(true)
  if (process.env.REDCODE_E2E_CAPTURE_MUSIC === "1") await page.screenshot({ path: info.outputPath("queue.png") })
  await panel.locator('[data-action="music-remove-link"]').nth(1).click()
  await expect(track).toHaveCount(2)
  await expect(audio).not.toHaveAttribute("src")

  const folder = info.outputPath("Local")
  await mkdir(folder)
  await writeFile(join(folder, "Local.wav"), wav)
  const choose = page.waitForEvent("filechooser")
  await panel.locator('[data-action="music-add"]').click()
  await (await choose).setFiles(folder)
  await expect(track).toHaveCount(3)
  await track.getByText("Local").click()
  await expect.poll(playing).toMatch(/^blob:/)
  await panel.locator('[data-action="music-next"]').click()
  await expect.poll(playing).toBe(direct)
})
