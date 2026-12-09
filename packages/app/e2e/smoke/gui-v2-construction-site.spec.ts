import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const session = fixture.sessions[0]!
const route = `/v2.html#code/${session.projectID}/${session.id}`

test("construction follows completed writes only while opened; pause and diff never fetch source", async ({ page }, info) => {
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
    await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetch(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitConstructionTest: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const reads: string[] = []
  await page.route((url) => url.pathname === "/file/content", (r) => {
    const path = new URL(r.request().url()).searchParams.get("path")!
    reads.push(path)
    return r.fulfill({ json: { type: "text", content: "export const previewDelay = 220\n" } })
  })
  await page.goto(route)
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  const anchor = pageMessages(session.id, 2).items.at(-1)!.info.id
  const patch = (before: string, after: string) => `@@ -1,3 +1,3 @@\n // Only refresh the visible preview.\n-${before}\n+${after}\n export const maxVisibleFiles = 12\n`
  const firstPatch = patch("export const previewDelay = 0", "export const previewDelay = 220")
  const emit = (
    id: string,
    file: string,
    options: { sid?: string; status?: string; extra?: boolean } = {},
  ) => page.evaluate(({ directory, sid, messageID, id, file, status, firstPatch, extra }) => {
    const dispatch = (window as unknown as { emitConstructionTest(event: object): void }).emitConstructionTest
    dispatch({
      directory,
      payload: {
        type: "message.part.updated",
        properties: {
          part: {
            id, sessionID: sid, messageID, type: "tool", tool: extra ? "apply_patch" : "edit",
            callID: id,
            state: {
              status, input: {}, output: "", title: file, time: { start: 1, end: 2 },
              metadata: extra ? { files: [
                { filePath: `${directory}/${file}`, patch: firstPatch },
                { filePath: `${directory}/src/old-mode.ts`, type: "delete", patch: "@@ -1 +0,0 @@\n-export const legacy = true\n" },
              ] } : { filediff: { file: `${directory}/${file}`, patch: firstPatch } },
            },
          },
        },
      },
    })
  }, { directory: session.directory, sid: options.sid ?? session.id, messageID: anchor, id, file,
    status: options.status ?? "completed", firstPatch, extra: options.extra })

  await emit("prt_construction_hidden", "src/closed.ts")
  await expect(page.locator('[data-pane="construction"]')).toHaveCount(0)
  expect(reads).toEqual([])
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) {
    await capsule.locator('[data-action="open-capsules"]').click()
  }
  await capsule.locator('[data-tab="review"]').click()
  await capsule.locator('[data-action="open-construction"]').click()
  const panel = page.locator('[data-pane="construction"] > aside.gui-v2-side')
  await expect(panel.locator(".gui-v2-construction-empty")).toBeVisible()
  await emit("prt_construction_elsewhere", "src/another-session.ts", { sid: "ses_elsewhere" })
  await emit("prt_construction_running", "src/not-written.ts", { status: "running" })
  await emit("prt_construction_external", "../outside.ts")
  await emit("prt_construction_first", "src/obsolete.ts")
  await emit("prt_construction_current", "src/preview-refresh.ts", { extra: true })
  await expect(panel.locator('[data-kind="add"]')).toContainText("previewDelay = 220")
  await expect(panel.locator('[data-kind="del"]')).toContainText("previewDelay = 0")
  await expect(panel.getByRole("button", { name: "src/preview-refresh.ts" })).toBeVisible()
  await expect(panel.getByRole("button", { name: "src/old-mode.ts" })).toBeVisible()
  await expect(panel.getByText("src/obsolete.ts")).toHaveCount(0)
  expect(reads).toEqual([])
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) {
    await page.mouse.move(700, 100)
    await page.screenshot({ path: info.outputPath("construction-following.png") })
  }

  await panel.getByRole("button", { name: "src/old-mode.ts" }).click()
  await expect(panel.locator('[data-kind="del"]')).toContainText("legacy = true")
  await emit("prt_construction_next", "src/after-pause.ts")
  await expect(panel.locator('[data-kind="del"]')).toContainText("legacy = true")
  await expect(panel.locator('[data-action="toggle-construction-follow"]')).toHaveText(/Resume following|恢复跟随/)
  await panel.locator('[data-action="toggle-construction-follow"]').click()
  await expect(panel.getByRole("button", { name: "src/after-pause.ts" })).toBeVisible()
  expect(reads).toEqual([])
  await panel.getByRole("button", { name: /Current source|当前源码/ }).click()
  await expect(panel.locator('[data-component="workspace-file-preview"]')).toContainText("previewDelay = 220")
  expect(reads).toEqual(["src/after-pause.ts"])
  await panel.locator('[data-action="close-side-pane"]').click()
  await emit("prt_construction_closed", "src/closed-again.ts")
  await expect(panel).toHaveCount(0)
  expect(reads).toEqual(["src/after-pause.ts"])
})
