import { expect, test } from "@playwright/test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { mockRedCodeServer } from "../utils/mock-server"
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
  await page.goto("/v2.html#code")
  const island = page.locator(".gui-v2-header .workbench-island"),
    caption = island.locator("[data-slot=music-caption]")
  const action = (name: string) => page.locator('[data-action="music-' + name + '"]')
  await expect(island.locator("[data-island-tab=working]")).toBeVisible()
  const choose = page.waitForEvent("filechooser")
  await page.locator("[data-action=rail-music]").click()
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
  await page.locator("[data-action=rail-music]").click()
  await expect(island.locator("[data-island-tab=idle]")).toBeVisible()
  await expect(caption).toHaveCount(0)
  await page.locator(".gui-v2-rail [data-mode=chat]").click()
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
  await page.locator(".gui-v2-rail [data-mode=code]").click()
  await expect(caption).toHaveText("02 Space")
  await page.locator("[data-action=rail-browser]").click()
  await expect(page.locator("[data-component=html-preview-pane]")).toBeVisible()
})
