import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { openV2RailTool } from "../utils/v2-rail"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

function silentWav() {
  const wav = Buffer.alloc(44 + 60 * 16_000)
  wav.write("RIFF", 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write("WAVEfmt ", 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write("data", 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  return wav
}

test("Office shows the roster before the snapshot and reopens without waking inactive projects", async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request, location.href)
      if (url.pathname !== "/global/event") return original(request, init)
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const emit = (event: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
          Object.assign(window, { officeEmit: emit })
          emit({ payload: { type: "server.connected", properties: {} } })
        },
      }), { headers: { "Content-Type": "text/event-stream" } }))
    }
  })
  const other = { ...fixture.project, id: "proj_live", worktree: "D:/Live", sandboxes: ["D:/Live-side"] }
  const cold = Array.from({ length: 32 }, (_, i) => ({ ...fixture.project, id: `proj_${i}`, worktree: `D:/Cold/${i}` }))
  const first = { ...fixture.sessions[0]!, soul: "one", title: "在跑的任务" }
  const second = {
    ...fixture.sessions[1]!, soul: "two", directory: other.sandboxes[0]!, projectID: other.id, title: "工作树任务",
  }
  await mockRedCodeServer(page, { ...fixture, sessions: [first, second], pageMessages })
  await page.route((url) => url.pathname === "/project", (r) => r.fulfill({ json: [fixture.project, ...cold, other] }))
  await page.route((url) => url.pathname === "/soul", (r) =>
    r.fulfill({ json: ["one", "two", "three"].map((id) => ({ id, name: id, displayName: id, commitPrefix: "" })) }),
  )
  const coldRequests: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.searchParams.get("directory")?.startsWith("D:/Cold/")) coldRequests.push(url.pathname)
  })
  let reads = 0
  let release!: () => void
  const gate = () => new Promise<void>((resolve) => { release = resolve })
  let pending = gate()
  await page.route((url) => url.pathname === "/global/session-activity", async (r) => {
    const read = ++reads
    // The shell takes one approval snapshot at startup. Opening Office later needs a fresh read.
    if (read === 1) return r.fulfill({ json: { statuses: [], permissions: [], questions: [] } })
    if (read === 4) return r.fulfill({ status: 503, json: {} })
    await pending
    await r.fulfill({ json: {
      statuses: [{ directory: first.directory, sessionID: first.id, type: "busy" }],
      permissions: [],
      questions: [{ directory: "D:\\Live-side", sessionID: second.id, id: "que_wait" }],
    } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${first.id}`)
  await page.locator("article").first().waitFor()
  await expect.poll(() => reads).toBe(1)
  const trigger = page.locator("[data-action=office]")
  const office = page.getByRole("dialog", { name: "办公室" })
  const sync = office.locator(".office-toolbar [role=status]")
  const desk = office.locator('[data-soul-id="one"]')
  await trigger.click()
  await expect(office.locator(".office-desk")).toHaveCount(3)
  await expect(desk).toHaveAttribute("data-state", "unknown")
  await expect(sync).toContainText("同步中")
  release()
  await expect(sync).toContainText("已同步")
  await expect(desk).toHaveAttribute("data-state", "busy")
  await expect(office.locator('[data-soul-id="two"]')).toHaveAttribute("data-state", "pending")
  await page.keyboard.press("Escape")
  await expect(office).toHaveCount(0)

  pending = gate()
  await trigger.click()
  await expect.poll(() => reads).toBe(3)
  await desk.click()
  await expect(office.getByText(first.title)).toBeVisible()
  await expect(office.locator('[data-state="idle"]')).toHaveCount(0)
  // The task ends while the old snapshot is in flight. Its reply must not resurrect the task.
  await page.evaluate(({ directory, id }) => {
    const host: Window & { officeEmit?: (event: unknown) => void } = window
    if (!host.officeEmit) throw new Error("Office event stream is missing")
    host.officeEmit({ directory, payload: { type: "session.idle", properties: { sessionID: id } } })
  }, first)
  release()
  await expect(sync).toContainText("已同步")
  await expect(desk).toHaveAttribute("data-state", "idle")
  await expect(office.getByText(first.title)).toHaveCount(0)
  await office.locator('[data-soul-id="two"]').click()
  await expect(office.getByRole("link", { name: /工作树任务/ })).toHaveAttribute("href", `#code/${other.id}/${second.id}`)
  await office.locator('[data-action="office-refresh"]').click()
  await expect(sync).toContainText("部分数据未同步")
  await expect(office.locator('[data-state="unknown"]')).toHaveCount(3)
  await expect(office.getByRole("link", { name: /工作树任务/ })).toContainText("未同步")
  expect(reads).toBe(4)
  expect(coldRequests).toEqual([])
})

test("Office shares one event transport, links verified sessions, and keeps keyboard focus", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    let emit: ReadableStreamDefaultController<Uint8Array> | undefined
    const test = window as Window & {
      officeStreams?: number
      officeEmit?: (value: unknown) => void
      officeDisconnect?: () => void
    }
    test.officeStreams = 0
    test.officeEmit = (value) => emit?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`))
    test.officeDisconnect = () => {
      emit?.close()
      emit = undefined
    }
    window.fetch = (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request, location.href)
      if (url.pathname !== "/global/event") return original(request, init)
      test.officeStreams!++
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              emit = controller
              setTimeout(
                () => test.officeEmit?.({ payload: { type: "server.connected", properties: {} } }),
                test.officeStreams === 1 ? 0 : 400,
              )
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      )
    }
  })
  const [first, second] = fixture.sessions
  const chatDirectory = "C:/RedCode/Karina"
  const companionID = "local_companion_17"
  const worktree = "C:/RedCode/SmokeProject-side"
  const projectDirectory = "C:/RedCode/SPRM"
  const otherWorktree = "C:/RedCode/SPRM-performance"
  const otherProject = { ...fixture.project, id: "proj_sprm", name: "SPRM", worktree: projectDirectory, sandboxes: [otherWorktree] }
  const soul = (id: string, displayName: string) => ({ id, name: id, displayName, commitPrefix: "" })
  let roster = [
    soul("zhiwei", "知微"), soul("studio", "美术工坊"), soul("forge", "构建工程师"),
    soul("other", "叫 Other 的员工"), soul("tuner", "调音员"), soul("karina", "敏敏"),
  ]
  const sessions = [
    { ...first!, soul: "zhiwei", title: "正在构建" },
    { ...second!, soul: "zhiwei", directory: worktree, title: "等待授权" },
    {
      ...second!,
      id: "ses_child",
      parentID: second!.id,
      soul: "zhiwei",
      directory: worktree,
      title: "子会话不直接展示",
    },
    {
      ...first!,
      id: "ses_chat",
      mode: "chat",
      companionID,
      soul: "karina",
      directory: chatDirectory,
      title: "小厨房排班",
    },
    { ...first!, id: "ses_collision", soul: "forge", title: "同目录复核" },
    { ...first!, id: "ses_cross", projectID: otherProject.id, directory: projectDirectory, soul: "zhiwei", title: "测试精灵跟随" },
    { ...first!, id: "ses_workspace", projectID: otherProject.id, directory: otherWorktree, soul: "forge", title: "测帧率" },
    { ...first!, id: "ses_foreign", projectID: "other-project", soul: "zhiwei", title: "不属于工作区" },
    { ...first!, id: "ses_unknown", soul: "retired", title: "旧身份会话" },
    { ...first!, id: "ses_archived", soul: "studio", title: "已归档任务", time: { ...first!.time, archived: 123 } },
    { ...first!, id: "ses_new_busy", soul: "studio", title: "刚进入的任务" },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    project: { ...fixture.project, sandboxes: [worktree] },
    pageMessages,
    sessions,
  })
  await page.route((url) => url.pathname === "/project", (route) =>
    route.fulfill({ json: [{ ...fixture.project, name: "RedSpace", sandboxes: [worktree] }, otherProject] }),
  )
  await page.route((url) => url.pathname === "/soul", (route) => route.fulfill({ json: roster }))
  await page.route(
    (url) => url.pathname === "/companion",
    (route) =>
      route.fulfill({
        json: [
          {
            id: companionID,
            soulID: "karina",
            directory: chatDirectory,
            name: "renamed",
            createdAt: 0,
            files: 0,
            warnings: [],
            timezone: "Asia/Shanghai",
          },
        ],
      }),
  )
  let detailsUnavailable = true
  let eventDetailsUnavailable = true
  let eventDetailsReads = 0
  await page.route((url) => url.pathname === "/session/ses_foreign", (route) =>
    detailsUnavailable ? route.fulfill({ status: 503, json: {} }) : route.fallback(),
  )
  await page.route((url) => url.pathname === "/session/ses_new_busy", (route) => {
    eventDetailsReads++
    return eventDetailsUnavailable ? route.fulfill({ status: 503, json: {} }) : route.fallback()
  })
  const statuses: Record<string, Record<string, { type: "busy" }>> = {
    [fixture.directory]: {
      [first!.id]: { type: "busy" },
      ses_collision: { type: "busy" },
      ses_foreign: { type: "busy" },
      ses_archived: { type: "busy" },
    },
    [chatDirectory]: { ses_chat: { type: "busy" } },
    [projectDirectory]: { ses_cross: { type: "busy" } },
    [otherWorktree]: { ses_workspace: { type: "busy" } },
  }
  let activityReads = 0
  await page.route((url) => url.pathname === "/global/session-activity", (route) => {
    activityReads++
    return route.fulfill({ json: {
      statuses: Object.entries(statuses).flatMap(([directory, rows]) =>
        Object.entries(rows).map(([sessionID, status]) => ({ directory, sessionID, ...status })),
      ),
      permissions: [{ directory: worktree, id: "per_test", sessionID: "ses_child" }],
      questions: [],
    } })
  })
  const music = info.outputPath("music")
  await mkdir(music, { recursive: true })
  await writeFile(join(music, "01 Office.wav"), silentWav())
  await page.goto("/v2.html#code")
  await openV2RailTool(page, "music")
  const choose = page.waitForEvent("filechooser")
  await page.locator('[data-action="music-add"]').click()
  await (await choose).setFiles(music)
  await page.locator("[data-action=music-play]").click()
  const audio = page.locator("audio[data-slot=music-audio]")
  const musicState = () =>
    audio.evaluate((el: HTMLAudioElement) => ({ source: el.currentSrc, time: el.currentTime, paused: el.paused }))
  await expect.poll(async () => (await musicState()).time).toBeGreaterThan(0)
  const initialMusic = await musicState()
  // The shell's connection and the multi-worktree island each read once at startup.
  await expect.poll(() => activityReads).toBe(2)
  const beforeOffice = activityReads
  const trigger = page.locator("[data-action=office]")
  await trigger.click()
  const office = page.getByRole("dialog", { name: "办公室" })
  await expect(office).toBeVisible()
  await expect(office.getByRole("button", { name: "关闭办公室" })).toBeFocused()
  await expect(office.locator(".office-desk")).toHaveCount(6)
  const zhiwei = office.getByRole("button", { name: /知微/ })
  await expect(zhiwei).toContainText("1 条待确认 · 2 条工作中")
  const studio = office.getByRole("button", { name: /美术工坊/ })
  const synced = office.locator(".office-toolbar [role=status]")
  const emitStatus = (sessionID: string, type: "busy" | "idle") => page.evaluate(({ directory, sessionID, type }) => {
    const emit = (window as Window & { officeEmit?: (value: unknown) => void }).officeEmit
    emit?.({ directory, payload: { type: "session.status", properties: { sessionID, status: { type } } } })
  }, { directory: fixture.directory, sessionID, type })

  await expect(studio).toHaveAttribute("data-state", "unknown")
  await expect(synced).toContainText("部分数据未同步")
  await studio.click()
  await office.getByRole("button", { name: "请空闲员工吃鸡腿" }).click()
  await expect(office.locator(".office-break-guest")).toHaveCount(0)
  await expect(office.getByText("员工状态未同步，暂不能休息。")).toBeVisible()

  // Once the detail is verifiably for another project, neither it nor the
  // archived row should count against known idle workers.
  detailsUnavailable = false
  await office.locator('[data-action="office-refresh"]').click()
  await expect(studio).toHaveAttribute("data-state", "idle")
  await expect(synced).toHaveText("● 已同步")

  const failedDetail = page.waitForResponse((response) => new URL(response.url()).pathname === "/session/ses_new_busy")
  await emitStatus("ses_new_busy", "busy")
  const errorResponse = await failedDetail
  expect(errorResponse.status()).toBe(503)
  await errorResponse.finished()
  await expect.poll(() => eventDetailsReads).toBe(1)
  await expect(studio).toHaveAttribute("data-state", "unknown")
  await expect(synced).toContainText("部分数据未同步")
  await expect(zhiwei).toContainText("1 条待确认 · 2 条工作中")
  eventDetailsUnavailable = false
  await emitStatus("ses_new_busy", "busy")
  await expect(studio).toHaveAttribute("data-state", "busy")
  await expect(synced).toHaveText("● 已同步")
  await emitStatus("ses_new_busy", "idle")
  await expect(studio).toHaveAttribute("data-state", "idle")

  // A Chat companion with the same ID neither removes nor occupies the Code desk.
  await expect(office.getByRole("button", { name: /敏敏/ })).toHaveAttribute("data-state", "idle")
  await expect(office.locator('.office-desk[data-soul-id="other"]')).toContainText("空闲")
  await expect(zhiwei.locator('svg[data-office-worker="dragon"]')).toBeVisible()
  await expect(office.locator(".office-desk svg[data-office-worker]")).toHaveCount(6)
  await expect(office.locator('.office-desk[data-soul-id="studio"] .office-worker-eyes')).toHaveCSS("animation-name", "none")
  await expect(office.getByRole("button", { name: /构建工程师/ })).toContainText("2 条工作中")
  expect(activityReads).toBe(beforeOffice + 2) // Office open and manual refresh
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(office.locator(".office-desk")).toHaveCount(6)
  expect(await office.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await page.setViewportSize({ width: 1280, height: 800 })
  await zhiwei.click()
  const list = office.locator(".office-list")
  await expect(list.locator('a [data-slot="office-session-title"]').first()).toHaveText("等待授权")
  const concurrent = list.getByRole("link", { name: /正在构建/ })
  const cross = list.getByRole("link", { name: /测试精灵跟随/ })
  await expect(concurrent).toContainText("同目录并行")
  await expect(cross).not.toContainText("同目录并行")
  await expect(cross).toContainText("SPRM")
  await expect(cross).toHaveAttribute("href", `#code/${otherProject.id}/ses_cross`)
  await expect(office.getByText("不属于工作区")).toHaveCount(0)
  await captureVisual(office, info, "office-overview.png")
  await page.evaluate(({ directory }) => {
    const test = window as Window & { officeEmit?: (value: unknown) => void }
    test.officeEmit?.({ directory, payload: { type: "session.idle", properties: { sessionID: "ses_collision" } } })
  }, { directory: fixture.directory })
  await expect(concurrent).not.toContainText("同目录并行")
  await page.evaluate(
    ({ worktree }) => {
      const test = window as Window & { officeEmit?: (value: unknown) => void }
      test.officeEmit?.({
        directory: worktree,
        payload: { type: "permission.replied", properties: { requestID: "per_test" } },
      })
    },
    { worktree },
  )
  await expect(zhiwei).toContainText("2 条工作中")
  await expect(list.getByText("等待授权")).toHaveCount(0)
  const coffee = office.getByRole("button", { name: "请空闲员工喝咖啡" })
  const chicken = office.getByRole("button", { name: "请空闲员工吃鸡腿" })
  const guest = office.locator(".office-break-guest")
  const zhiweiSprite = zhiwei.locator('[data-office-worker="dragon"]')
  const setWorking = (working: boolean) => page.evaluate(({ ids, working }) => {
    const emit = (window as Window & { officeEmit?: (value: unknown) => void }).officeEmit
    for (const { directory, sessionID } of ids) {
      emit?.({ directory, payload: working
        ? { type: "session.status", properties: { sessionID, status: { type: "busy" } } }
        : { type: "session.idle", properties: { sessionID } } })
    }
  }, { working, ids: [{ directory: fixture.directory, sessionID: first!.id }, { directory: projectDirectory, sessionID: "ses_cross" }] })

  await coffee.click()
  await expect(guest).toHaveAttribute("data-snack", "coffee")
  await expect(guest.locator('[data-office-worker="dragon"]')).toHaveCount(0)
  await expect(zhiweiSprite).toBeVisible()
  await expect(guest).toHaveCount(0, { timeout: 6000 })

  await setWorking(false)
  await expect(zhiwei).toContainText("空闲")
  await chicken.click()
  await expect(zhiweiSprite).toHaveCount(0)
  await expect(guest.locator('[data-office-worker="dragon"]')).toBeVisible()
  await expect(guest).toHaveAttribute("data-snack", "chicken")
  await expect(guest.locator("svg")).toHaveCSS("animation-name", "none")
  await office.getByRole("button", { name: "冰箱机位", exact: true }).click()
  await expect(office.getByText("知微来吃只鸡腿。")).toBeVisible()
  await captureVisual(office, info, "office-chicken.png")
  await setWorking(true)
  await expect(guest).toHaveCount(0)
  await office.getByRole("button", { name: "俯视总览", exact: true }).click()
  await expect(zhiweiSprite).toBeVisible()
  await expect(zhiwei).toContainText("2 条工作中")

  await office.getByRole("button", { name: "冰箱机位", exact: true }).click()
  await expect(office.getByText("厨房 · 冰箱机位")).toBeVisible()
  await captureVisual(office, info, "office-fridge.png")
  await office.getByRole("button", { name: "俯视总览", exact: true }).click()
  const streams = await page.evaluate(() => (window as Window & { officeStreams?: number }).officeStreams)
  expect(streams).toBe(1)
  expect((await musicState()).source).toBe(initialMusic.source)
  expect((await musicState()).paused).toBe(false)
  await expect.poll(async () => (await musicState()).time).toBeGreaterThan(initialMusic.time)
  await page.evaluate(() => (window as Window & { officeDisconnect?: () => void }).officeDisconnect?.())
  await expect(zhiwei).toContainText("未同步", { timeout: 2_000 })
  await expect(zhiwei).toContainText("1 条待确认 · 2 条工作中")
  expect(activityReads).toBe(beforeOffice + 3) // one reconnect read for all three subscribers
  // Code roster changes are reflected without changing the set of office cameras.
  await studio.click()
  await expect(studio).toHaveAttribute("aria-pressed", "true")
  roster = roster.filter((item) => item.id !== "studio").concat(soul("new-tester", "新来的测试员"))
  await office.locator('[data-action="office-refresh"]').click()
  await expect(office.getByRole("button", { name: /美术工坊/ })).toHaveCount(0)
  await expect(office.getByRole("button", { name: /新来的测试员/ })).toContainText("空闲")
  await expect(office.getByRole("button", { name: /其他会话/ })).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("Escape")
  await expect(office).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await trigger.click()
  await office.getByRole("button", { name: /其他会话/ }).click()
  await expect(office.getByRole("link", { name: /小厨房排班/ })).toBeVisible()
  await expect(office.getByRole("link", { name: /旧身份会话/ })).toHaveCount(0)
  await office.getByRole("button", { name: "显示近期空闲" }).click()
  await expect(office.getByRole("link", { name: /旧身份会话/ })).toBeVisible()
  await expect(office.getByRole("link", { name: /小厨房排班/ })).toHaveAttribute(
    "href",
    `#chat/${companionID}/ses_chat`,
  )
  await zhiwei.click()
  await office.getByRole("link", { name: /测试精灵跟随/ }).click()
  await expect(office).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`#code/${otherProject.id}/ses_cross$`))
})
