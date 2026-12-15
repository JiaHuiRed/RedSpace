import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("inspect, verify and explicitly end a recovered task without sending the draft", async ({ page }, info) => {
  const zh = info.project.use.locale === "zh-CN"
  const sessionID = fixture.sourceID
  const actions: string[] = []
  const item = {
    tool: "write",
    state: "uncertain",
    path: "config.json",
    messageID: fixture.messages[sessionID]![1]!.info.id,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/session/" + sessionID + "/recovery",
    async (route) => {
      const request = route.request()
      if (request.method() === "GET")
        return json(route, {
          pending: {
            version: "token-1",
            step: 7,
            completed: 2,
            uncertain: 1,
            planned: 0,
            failed: 0,
            updated: Date.now(),
            items: [item],
          },
        })
      if (request.method() !== "POST") return route.fallback()
      const { version, action } = request.postDataJSON()
      actions.push(version + "-" + action)
      return json(route, action === "resume" ? "changed" : "ended")
    },
  )
  await page.goto("/v2.html#code/" + fixture.project.id + "/" + sessionID)
  const card = page.locator(".session-recovery")
  await expect(card).toContainText(zh ? "需核实 1" : "Needs verification 1")
  const draft = page.locator('[data-slot="draft"]')
  await draft.fill("Unsent draft")
  await card.getByRole("button", { name: zh ? "仅查看现场" : "Inspect progress" }).click()
  await expect(card).toContainText("config.json")
  expect(actions).toEqual([])
  await card.getByRole("button", { name: zh ? "核实并继续" : "Verify and resume" }).click()
  await expect(card.getByRole("alert")).toContainText(zh ? "文件已变化" : "file changed")
  await card.getByRole("button", { name: zh ? "结束任务" : "End task" }).click()
  await card.getByRole("button", { name: zh ? "取消" : "Cancel" }).click()
  expect(actions).toEqual(["token-1-resume"])
  await card.getByRole("button", { name: zh ? "结束任务" : "End task" }).click()
  await card.getByRole("button", { name: zh ? "确认结束" : "Confirm end" }).click()
  await expect(card).toHaveCount(0)
  expect(actions).toEqual(["token-1-resume", "token-1-end"])
  await expect(draft).toHaveValue("Unsent draft")
})
