import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const api = (path: string) => (url: URL) => url.port === port && url.pathname === path
const avatar =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII="

test("verified child transcript uses its bound Soul and docks flush under the header", async ({ page }, info) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript((avatar) => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"><defs><linearGradient id="g"><stop stop-color="#8f537e"/><stop offset="1" stop-color="#dcc397"/></linearGradient></defs><rect width="1600" height="900" fill="url(#g)"/><path d="M0 0h1600v95H0z" fill="#bcb7dc"/></svg>'
    const wallpaper = "data:image/svg+xml," + encodeURIComponent(svg)
    localStorage.setItem(
      "RedCode.media.dat:settings.media.v1",
      JSON.stringify({
        homeBackground: wallpaper,
        chatBackground: wallpaper,
        wallpaperDim: 16,
        soulAvatars: { fixture_child_soul: avatar },
      }),
    )
  }, avatar)

  const parentID = fixture.sourceID
  const childID = "ses_identity_child"
  const parent = { ...fixture.sessions[0]!, soul: "fixture_parent_soul" }
  const child = { ...parent, id: childID, parentID, soul: "fixture_child_soul", title: "核对会话布局" }
  const [request, response] = fixture.messages[parentID]!
  const taskMessageID = response!.info.id
  const childMessageID = "msg_identity_child"
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [parent, child],
    pageMessages: (sessionID) => ({
      items:
        sessionID === childID
          ? [
              {
                info: { ...response!.info, id: childMessageID, sessionID: childID, parentID: "msg_child_request" },
                parts: [
                  {
                    id: "prt_identity_child",
                    sessionID: childID,
                    messageID: childMessageID,
                    type: "text",
                    text: "已核对右栏布局。",
                  },
                ],
              },
            ]
          : [
              request!,
              {
                ...response!,
                parts: [
                  {
                    id: "prt_identity_task",
                    sessionID: parentID,
                    messageID: taskMessageID,
                    type: "tool",
                    tool: "task",
                    callID: "call_child",
                    state: {
                      status: "running",
                      title: "核对会话布局",
                      input: {},
                      metadata: { sessionId: childID },
                      time: { start: 3 },
                    },
                  },
                ],
              },
            ],
    }),
  })
  await page.route(api("/soul"), (route) =>
    json(route, [
      { id: "fixture_parent_soul", name: "parent", displayName: "主会话角色" },
      { id: "fixture_child_soul", name: "child", displayName: "知微" },
    ]),
  )
  await page.route(api("/session/" + parentID + "/children"), (route) => json(route, [child]))
  await page.goto("/v2.html#code/" + fixture.project.id + "/" + parentID)
  await page.locator('[data-action="open-child-session"]').click()
  const side = page.locator(".gui-v2-side")
  const row = side.locator('[data-row-id="' + childMessageID + '"]')
  await expect(side.locator(".gui-v2-side-title")).toContainText("子代理")
  await expect(row.locator(".session-reader-row-head")).toContainText("知微")
  await expect(row.locator(".gui-v2-byline-avatar img")).toHaveAttribute("src", avatar)

  const header = page.locator(".gui-v2-header")
  const rail = page.locator(".gui-v2-rail")
  const headerBottom = await header.evaluate((el) => el.getBoundingClientRect().bottom)
  for (const pane of [rail, side])
    expect(Math.abs((await pane.evaluate((el) => el.getBoundingClientRect().top)) - headerBottom)).toBeLessThan(0.5)
  await expect(header).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)")
  expect(await header.evaluate((el) => getComputedStyle(el, "::before").bottom)).toBe("-1px")

  if (process.env.REDCODE_E2E_CAPTURE_DOCK_JOIN === "1") {
    const clip = { x: 0, y: 0, width: 1600, height: 172 }
    const baseline = await page.addStyleTag({
      content: `
      [data-component="gui-v2"][data-wallpaper] > .gui-v2-header { border-bottom-color: var(--v2-border-border-muted) }
      [data-component="gui-v2"][data-wallpaper] > .gui-v2-header::before { bottom: 0 }
      .gui-v2-rail::after { box-shadow: inset 1px 0 0 rgba(255,255,255,.16), inset 0 1px 0 rgba(255,255,255,.12), inset -14px 0 24px -18px rgba(255,255,255,.35), 0 0 40px rgba(190,205,255,.08) }
    `,
    })
    await page.screenshot({ path: info.outputPath("RedSpace-dock-before.png"), clip, animations: "disabled" })
    await baseline.evaluate((el) => {
      el.parentNode?.removeChild(el)
    })
    await page.screenshot({ path: info.outputPath("RedSpace-dock-after.png"), clip, animations: "disabled" })
  }

  await side.locator('[data-action="close-side-pane"]').click()
  await page.locator('[data-action="rail-browser"]').click()
  await expect(side.locator('[data-component="html-preview-pane"]')).toBeVisible()
  expect(Math.abs((await side.evaluate((el) => el.getBoundingClientRect().top)) - headerBottom)).toBeLessThan(0.5)
})
