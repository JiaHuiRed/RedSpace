// Manual Windows replay, not a regular Web smoke test. Attach only to a disposable V2 window.
import { realpathSync } from "node:fs"
import path from "node:path"
import { chromium, expect, type Page } from "@playwright/test"
import { createRenderingBaseline, frozenRenderingSizes } from "./smoke/session-timeline.fixture.ts"

type TestWindow = typeof window & {
  api: {
    awaitInitialization(
      listener: () => void,
    ): Promise<{ url: string; username: string | null; password: string | null }>
    getLogDirectories(): Promise<{ desktop: string }>
  }
}

export async function replayDesktopReader(page: Page, input: { home: string; directory: string; port: number }) {
  const scratch = realpathSync(path.resolve(import.meta.dirname, "../../../.redcode/temp"))
  const fixturePath = (name: string) => {
    const absolute = realpathSync(name)
    if (!/^(?:gui-v2-m2|gui-v2-send-workflow-recheck)-[^\\/]+(?:[\\/]|$)/i.test(path.relative(scratch, absolute)))
      throw Error("Not a GUI V2 test fixture")
    return absolute
  }
  const home = fixturePath(input.home)
  const directory = fixturePath(input.directory)
  const entry = new URL(page.url())
  const packaged = entry.protocol === "oc:" && entry.host === "renderer"
  if (
    entry.pathname !== "/v2.html" ||
    (!packaged && !(entry.protocol === "http:" && ["localhost", "127.0.0.1"].includes(entry.hostname)))
  ) {
    throw Error("Expected the local V2 desktop document")
  }

  const samples = (["manyTurns", "giantTurn"] as const).map((kind) => {
    const { sample } = createRenderingBaseline(kind)
    expect({ turns: sample.turns, ...sample.stats }).toEqual(frozenRenderingSizes[kind])
    return { kind, session: sample.session, messages: sample.messages, tail: sample.expected.tailText }
  })
  const binding = { home, directory, port: input.port }
  const { project, companionID, chatID } = await page.evaluate(
    async ({ samples, binding }) => {
      const bridge = (window as TestWindow).api
      const norm = (p: string) => p.replaceAll("\\", "/").toLowerCase()
      const logs = await bridge.getLogDirectories()
      if (!norm(logs.desktop).startsWith(`${norm(binding.home)}/`)) throw Error("Not the supplied test desktop profile")
      const { url, username, password } = await bridge.awaitInitialization(() => {})
      const base = new URL(url)
      if (base.hostname !== "127.0.0.1" || base.port !== `${binding.port}`) throw Error("Not the supplied test sidecar")
      const headers = {
        Authorization: `Basic ${btoa(`${username ?? "redcode"}:${password}`)}`,
        "Content-Type": "application/json",
      }
      const endpoint = (route: string, directory = binding.directory) =>
        `${base.origin}${route}?directory=${encodeURIComponent(directory)}`
      const paths = await fetch(`${base.origin}/path`, { headers }).then((r) => r.json())
      if (norm(paths.home) !== norm(binding.home)) throw Error("Not the supplied test backend home")
      const allowed = new Set([norm(binding.directory), norm(binding.home)])
      const projects = await fetch(`${base.origin}/project`, { headers }).then((r) => r.json())
      if (!Array.isArray(projects) || projects.some((p) => p.id !== "global" && !allowed.has(norm(p.worktree)))) {
        throw Error("The sidecar contains non-fixture projects")
      }
      const current = await fetch(endpoint("/project/current"), { headers }).then((r) => r.json())
      if (!current.id || current.id === "global" || norm(current.worktree) !== norm(binding.directory))
        throw Error("Fixture needs its own Git root")
      const response = await fetch(endpoint("/companion"), {
        method: "POST",
        headers,
        body: JSON.stringify({ requestID: "gui-v2-reader-replay" }),
      })
      if (!response.ok) throw Error(`Creating fixture companion: HTTP ${response.status}`)
      const { profile } = await response.json()
      if (!norm(profile.directory).startsWith(`${norm(binding.home)}/.redcode/companions/`))
        throw Error("Not a fixture companion")
      const chatProject = await fetch(endpoint("/project/current", profile.directory), { headers }).then((r) =>
        r.json(),
      )
      const chatID = "ses_gui_v2_replay_chat"
      const first = samples[0]!.messages[0]!
      const info: typeof first.info = { ...first.info, sessionID: chatID, id: "msg_gui_v2_replay_chat" }
      const chat = {
        kind: "chat",
        session: {
          ...samples[0]!.session,
          id: chatID,
          title: "Replay companion session",
          directory: profile.directory,
          projectID: chatProject.id,
          mode: "chat",
          companionID: profile.id,
        },
        messages: [
          {
            info,
            parts: [
              {
                ...first.parts[0]!,
                id: "prt_gui_v2_replay_chat",
                messageID: info.id,
                sessionID: chatID,
                text: "fixture companion message",
              },
            ],
          },
        ],
      }
      for (const sample of [
        ...samples.map((s) => ({
          ...s,
          session: { ...s.session, projectID: current.id, directory: binding.directory },
        })),
        chat,
      ]) {
        const sessionID = sample.session.id
        const events: Array<{ id: string; aggregateID: string; seq: number; type: string; data: unknown }> = []
        const add = (type: string, data: unknown) =>
          events.push({
            id: `evt_${sample.kind}_${events.length}`,
            aggregateID: sessionID,
            seq: events.length,
            type,
            data,
          })
        add("session.created.1", {
          sessionID,
          info: sample.session,
        })
        for (const { info, parts } of sample.messages) {
          add("message.updated.1", { sessionID, info })
          for (const part of parts)
            add("message.part.updated.1", { sessionID, part, time: (info.time as { created: number }).created })
        }
        for (let i = 0; i < events.length; i += 128) {
          const res = await fetch(endpoint("/sync/replay", sample.session.directory), {
            method: "POST",
            headers,
            body: JSON.stringify({ directory: sample.session.directory, events: events.slice(i, i + 128) }),
          })
          if (!res.ok) throw Error(`Fixture replay: HTTP ${res.status}`)
        }
      }
      return { project: current.id as string, companionID: profile.id as string, chatID }
    },
    { samples, binding },
  )

  await page.reload({ waitUntil: "domcontentloaded" })
  await page.evaluate(() => {
    location.hash = "code"
  })
  await page.locator(`[data-entry-id="${project}"] a`).click()
  const many = samples[0]!
  const giant = samples[1]!
  await page.locator(`[data-session-id="${many.session.id}"] a`).click()
  const reader = page.locator('[data-component="session-reader"]')
  const viewport = reader.locator('[data-slot="viewport"]')
  const draft = reader.locator("textarea")
  const rows = reader.locator("article[data-row-id]")
  const atBottom = () => viewport.evaluate((v) => v.scrollHeight - v.scrollTop - v.clientHeight < 4)
  await expect(reader).toContainText(many.tail)
  await expect.poll(atBottom).toBe(true)
  const mounted = await rows.count()
  expect(mounted).toBeLessThan(many.messages.length)

  await viewport.hover()
  await page.mouse.wheel(0, -550)
  await expect(reader.locator('[data-slot="latest"]')).toBeVisible()
  // Let the wheel settle, then measure the same row in viewport coordinates.
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )
  const anchor = await viewport.evaluate((v) => {
    const top = v.getBoundingClientRect().top
    const row = [...v.querySelectorAll<HTMLElement>("[data-row-id]")].find(
      (r) => r.getBoundingClientRect().bottom > top + 2,
    )!
    return { id: row.dataset.rowId!, y: row.getBoundingClientRect().top - top }
  })
  await draft.fill("")
  await draft.focus()
  const timing = await draft.evaluateHandle((editor) => {
    let frames = 0,
      worstFrame = 0,
      keys = 0,
      worstKey = 0,
      previous = 0
    const sample = (now: number) => {
      if (frames++) worstFrame = Math.max(worstFrame, now - previous)
      previous = now
      raf = requestAnimationFrame(sample)
    }
    let raf = requestAnimationFrame(sample)
    const key = () => {
      keys++
      const start = performance.now()
      requestAnimationFrame(() => {
        worstKey = Math.max(worstKey, performance.now() - start)
      })
    }
    editor.addEventListener("keydown", key)
    return () => {
      cancelAnimationFrame(raf)
      editor.removeEventListener("keydown", key)
      return { frames, maxFrameMs: Math.round(worstFrame), keyEvents: keys, maxKeyToNextRafMs: Math.round(worstKey) }
    }
  })
  const text = "write while streaming"
  const tail = many.messages.at(-1)!.parts[0]!
  const updates = 24
  await Promise.all([
    page.keyboard.type(text, { delay: 15 }),
    page.evaluate(
      async ({ tail, binding, updates }) => {
        const { url, username, password } = await (window as TestWindow).api.awaitInitialization(() => {})
        const base = new URL(url)
        if (base.hostname !== "127.0.0.1" || base.port !== String(binding.port)) throw Error("Test sidecar changed")
        const headers = {
          Authorization: `Basic ${btoa(`${username ?? "redcode"}:${password}`)}`,
          "Content-Type": "application/json",
        }
        const target = `${base.origin}/session/${tail.sessionID}/message/${tail.messageID}/part/${tail.id}?directory=${encodeURIComponent(binding.directory)}`
        for (let n = 1; n <= updates; n++) {
          const res = await fetch(target, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...tail, text: tail.text + " output".repeat(n) }),
          })
          if (!res.ok) throw Error(`Updating test part: HTTP ${res.status}`)
          await new Promise((done) => setTimeout(done, 16))
        }
      },
      { tail, binding, updates },
    ),
  ])
  await expect(reader.getByText(many.tail + " output".repeat(updates), { exact: true })).toBeAttached()
  const frames = await timing.evaluate((stop) => stop())
  await timing.dispose()
  await expect(draft).toHaveValue(text)
  await expect(draft).toBeFocused()
  const anchorShiftPx = await viewport.evaluate(
    (v, a) =>
      v.querySelector(`[data-row-id="${a.id}"]`)!.getBoundingClientRect().top - v.getBoundingClientRect().top - a.y,
    anchor,
  )
  expect(Math.abs(anchorShiftPx)).toBeLessThanOrEqual(3)
  await reader.locator('[data-slot="latest"]').click()
  await expect.poll(atBottom).toBe(true)
  await reader.locator('[data-slot="older"]').click()
  await expect.poll(() => rows.count()).toBeGreaterThan(mounted)
  const go = (session: string) =>
    page.evaluate((hash) => {
      location.hash = hash
    }, `code/${project}/${session}`)
  await go(giant.session.id)
  await expect(reader).toContainText(giant.tail)
  await expect.poll(atBottom).toBe(true)
  const tools = reader.locator('[data-slot="tool"]')
  await expect(tools).toHaveCount(100)
  await expect(reader.locator('[data-slot="tool-output"]')).toHaveCount(0)
  await tools.last().getByRole("button").click()
  await expect(tools.last().locator('[data-slot="tool-output"]')).not.toHaveText("")
  await expect(draft).toHaveValue("")
  await go(many.session.id)
  await expect(draft).toHaveValue(text)
  await page.locator('header [data-mode="chat"]').click()
  await page.locator(`[data-entry-id="${companionID}"] a`).click()
  await page.locator(`[data-session-id="${chatID}"] a`).click()
  await expect(reader).toContainText("fixture companion message")
  await expect(draft).toHaveValue("")
  await page.locator('header [data-mode="code"]').click()
  await expect(draft).toHaveValue(text)
  return {
    host: packaged ? "exe" : "dev",
    visibility: await page.evaluate(() => document.visibilityState),
    mounted,
    updates,
    anchorShiftPx,
    ...frames,
  }
}

if (import.meta.main) {
  const [cdp, api, home, directory] = process.argv.slice(2)
  if (!cdp || !/^\d+$/.test(cdp) || !api || !/^\d+$/.test(api) || !home || !directory) {
    throw Error(
      "Usage: node e2e/desktop-reader-replay.ts <local CDP port> <sidecar port> <test home> <fixture Git root>",
    )
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${Number(cdp)}`)
  const windows = browser
    .contexts()
    .flatMap((ctx) => ctx.pages())
    .filter((p) => URL.canParse(p.url()) && new URL(p.url()).pathname === "/v2.html")
  if (windows.length !== 1) throw Error("Expected one test desktop window open at v2.html")
  console.log(await replayDesktopReader(windows[0]!, { home, directory, port: Number(api) }))
  await browser.close()
}
