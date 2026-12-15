import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("desktop history marks the matching earlier screenshot and only reads images on request", async ({
  page,
}, info) => {
  const [user, response] = structuredClone(fixture.messages[fixture.sourceID]!)
  user!.parts[0]!.text = "Enable line numbers."
  const sessionID = fixture.sourceID
  const step = (action: "observe" | "click") => {
    const id = "prt_" + action
    const messageID = "msg_" + action
    const first = action === "observe"
    const created = first ? 1700010001000 : 1700010002000
    const computer = {
      version: 1,
      action,
      mode: "auto",
      elapsedMs: 326,
      samples: 2,
      bytes: 23552,
      afterID: action,
      ...(first
        ? { approval: "none", outcome: "observed" }
        : {
            approval: "auto",
            outcome: "verified",
            beforeID: "observe",
            role: "CheckBox",
            point: { x: 125, y: 667 },
          }),
    }
    const file = {
      sessionID,
      messageID,
      id: id + "_image",
      type: "file",
      mime: "image/png",
      url: "redcode-attachment:0",
    }
    return {
      info: {
        ...response!.info,
        id: messageID,
        time: { created, completed: created + 600 },
        finish: first ? "tool-calls" : "stop",
      },
      parts: [
        {
          sessionID,
          messageID,
          id,
          type: "tool",
          callID: id,
          tool: "computer_" + action,
          state: {
            status: "completed",
            title: "private-title",
            output: "private-output",
            input: { purpose: "private-purpose" },
            metadata: { computer },
            time: { start: created, end: created + 326 },
            attachments: [file],
          },
        },
      ],
    }
  }
  const items = [user!, step("observe"), step("click")]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  const images = await page.evaluate(() =>
    [false, true].map((checked) => {
      const canvas = document.createElement("canvas")
      canvas.width = 320
      canvas.height = 144
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = "#eef0f6"
      ctx.fillRect(0, 0, 320, 144)
      ctx.fillStyle = "#28354c"
      ctx.font = "bold 17px sans-serif"
      ctx.fillText("Editor preferences", 30, 42)
      ctx.strokeRect(30, 86, 20, 20)
      if (checked) ctx.fillRect(33, 89, 14, 14)
      ctx.font = "15px sans-serif"
      ctx.fillText("Show line numbers", 62, 102)
      return canvas.toDataURL().split(",")[1]!
    }),
  )
  const reads: string[] = []
  await page.route(
    (url) => url.pathname.endsWith("/attachment/0"),
    (route) => {
      const url = new URL(route.request().url())
      reads.push([route.request().method(), url.pathname, url.searchParams.get("variant")].join(" "))
      return route.fulfill({
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
        body: Buffer.from(images[url.pathname.includes("prt_observe") ? 0 : 1]!, "base64"),
      })
    },
  )

  await page.setViewportSize({ width: 1640, height: 980 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const card = page.locator('[data-part-id="prt_click"]')
  await page.locator('[data-slot="raw-messages"]').click()
  const raw = page.locator('[data-slot="raw-message"]').filter({ hasText: "msg_click" })
  await raw.locator("summary").click()
  await expect(raw.locator("pre")).toContainText('"redacted": true')
  await expect(raw.locator("pre")).not.toContainText("private-")
  await page.locator('[data-action="collapse-capsules"]').click()
  await card.locator(".session-reader-toggle").click()
  await expect(card).toContainText("Auto")
  await expect(card).not.toContainText("private-")
  expect(reads).toHaveLength(0)
  const toggle = card.locator('[data-action="computer-screenshots"]')
  await toggle.click()
  const previews = card.locator('[data-slot="attachment-preview"]')
  await expect(previews).toHaveCount(2)
  await expect(previews.first()).toBeVisible()
  expect(reads.sort()).toEqual(
    ["click", "observe"].map(
      (action) => `GET /session/${sessionID}/message/msg_${action}/part/prt_${action}/attachment/0 thumbnail`,
    ),
  )
  for (const width of [1640, 790]) {
    await page.setViewportSize({ width, height: 980 })
    const target = card.locator('[data-slot="computer-target"]')
    await expect(target).toHaveCount(1)
    await target.scrollIntoViewIfNeeded()
    const image = (await previews.first().boundingBox())!
    const marker = (await target.boundingBox())!
    expect(Math.abs(marker.x + marker.width / 2 - (image.x + (image.width * 125) / 999))).toBeLessThan(2)
    expect(Math.abs(marker.y + marker.height / 2 - (image.y + (image.height * 667) / 999))).toBeLessThan(2)
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath(`history-${width}.png`) })
  }
  await toggle.click()
  await expect(previews).toHaveCount(0)
  expect(reads).toHaveLength(2)
})
