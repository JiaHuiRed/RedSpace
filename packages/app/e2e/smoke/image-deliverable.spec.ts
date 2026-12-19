import { expect, test } from "@playwright/test"
import { fixture } from "./session-timeline.fixture"
import { mockRedCodeServer } from "../utils/mock-server"

// 1x1 PNG; the UI must show the original returned by the file service, not an inline
// attachment or a data URL carried in tool metadata.
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const imagePath = ".redcode/temp/image-gen.png"

test("completed image generation becomes a deliverable that opens the original on demand", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const sessionID = "ses_image_deliverable"
  const userID = "msg_image_user"
  const assistantID = "msg_image_assistant"
  const now = Date.now()
  const absolute = `${fixture.directory}/${imagePath}`
  const tool = (id: string, state: Record<string, unknown>) => ({
    id,
    sessionID,
    messageID: assistantID,
    type: "tool",
    tool: "image",
    callID: `call_${id}`,
    state: {
      input: { prompt: "draw a lantern" },
      time: { start: now + 2, end: now + 3 },
      ...state,
    },
  })
  const messages = [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        time: { created: now },
        agent: "build",
        model: { providerID: "redcode", modelID: "claude-opus-4-6" },
      },
      parts: [
        {
          id: "prt_image_user",
          sessionID,
          messageID: userID,
          type: "text",
          text: "Draw a lantern and show me the result.",
        },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        role: "assistant",
        parentID: userID,
        time: { created: now + 1, completed: now + 20 },
        providerID: "redcode",
        modelID: "claude-opus-4-6",
        agent: "build",
        mode: "build",
        finish: "stop",
        cost: 0,
        path: { cwd: fixture.directory, root: fixture.directory },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        tool("prt_image_done", {
          status: "completed",
          metadata: {
            filepath: absolute,
            mode: "generate",
            provider: "openai",
            model: "gpt-image-1",
            bytes: 68,
            mime: "image/png",
          },
          output: `Generated image: ${absolute}`,
          title: "image-gen.png",
        }),
        tool("prt_image_failed", {
          status: "error",
          error: "Image provider failed",
          metadata: { filepath: `${fixture.directory}/.redcode/temp/image-failed.png`, mode: "generate" },
        }),
        tool("prt_image_external", {
          status: "completed",
          metadata: { filepath: "C:/Elsewhere/image.png", mode: "generate" },
          output: "Generated image: C:/Elsewhere/image.png",
        }),
        { id: "prt_image_text", sessionID, messageID: assistantID, type: "text", text: "The lantern is ready." },
      ],
    },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [{ ...fixture.sessions[0]!, id: sessionID, title: "Image deliverable smoke" }],
    pageMessages: () => ({ items: messages }),
  })
  const requested: [string | null, string | null][] = []
  await page.route("**/file/content?**", (route) => {
    const url = new URL(route.request().url())
    requested.push([url.searchParams.get("directory"), url.searchParams.get("path")])
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ type: "text", content: png, mimeType: "image/png", encoding: "base64" }),
    })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  await page.locator('main [data-component="session-reader"]').waitFor()
  const panel = page.locator('[data-component="turn-deliverables"]')
  // A failed call and a successful write outside the project must not offer a preview.
  await expect(panel.locator("article")).toHaveCount(1)
  await expect(panel.locator("article")).toHaveAttribute("data-kind", "image")
  const card = panel.locator('[data-action="open-deliverable"]')
  await expect(card).toHaveAccessibleName(/^(View|查看) \.redcode\/temp\/image-gen\.png$/)
  await expect(card.getByText("image-gen.png", { exact: true })).toBeVisible()
  const toolPart = (id: string) => page.locator(`[data-slot="tool"][data-part-id="${id}"]`)
  const source = toolPart("prt_image_done")
  await panel.locator('[data-action="deliverable-source"]').click()
  await expect(source).toBeInViewport()
  await expect(source).toHaveAttribute("data-search-target", "")
  await expect(source.locator('[data-slot="tool-output"]')).toContainText(absolute)
  await expect(toolPart("prt_image_failed")).toHaveAttribute("data-status", "error")
  await expect(toolPart("prt_image_failed")).toContainText("Image provider failed")
  await expect(toolPart("prt_image_external")).toHaveAttribute("data-status", "completed")
  await expect(panel.locator("img")).toHaveCount(0)
  await expect(source.locator("img")).toHaveCount(0)
  expect(requested).toEqual([])

  // The V2 source action locates the exact tool. Only opening the card reads the original.
  await card.click()
  const preview = page.locator('.gui-v2-side [data-slot="file-image"]')
  const image = preview.getByRole("img", { name: imagePath, exact: true })
  await expect(image).toBeVisible()
  await expect(image).toHaveAttribute("src", `data:image/png;base64,${png}`)
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  expect(requested).toEqual([[fixture.directory, imagePath]])
  await page.locator('[data-action="close-side-pane"]').click()
  await expect(preview).toHaveCount(0)
  await expect(card).toBeFocused()
  await expect(source.locator("img")).toHaveCount(0)
  expect(errors).toEqual([])
})
