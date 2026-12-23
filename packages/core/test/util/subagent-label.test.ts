import { expect, test } from "bun:test"
import { subagentLabel } from "../../src/util/subagent-label"

test("names the task once and distinguishes equal titles without exposing worktree paths", () => {
  const source = { id: "ses_prefix_1Aa2Bb3C", title: "检查地图 (@explore subagent)", directory: "D:\\private\\Map\\" }
  expect(subagentLabel(source, "d:/private/map")).toBe("检查地图 · @explore · #1Aa2Bb3C")
  expect(subagentLabel({ ...source, agent: "execute", id: "ses_prefix_1Aa2Bb3D" }, "D:/other")).toBe(
    "检查地图 · @execute · Map · #1Aa2Bb3D",
  )
  expect(subagentLabel({ id: "ses_child" })).toBe("#child")
})

test("a label stays on one line, bounds all fields and keeps Unicode code points intact", () => {
  const title = "审查\r\n\u202e\u001b\t" + "🌲".repeat(100)
  const agent = "worker".repeat(20)
  const directory = "/home/private/" + "repo".repeat(20)
  const label = subagentLabel({ id: "ses_0123456789", title, agent, directory }, "/home/project")
  expect(label).toBe(
    "审查 " + "🌲".repeat(28) + "… · @" + agent.slice(0, 17) + "… · " + "repo".repeat(5).slice(0, 19) + "… · #23456789",
  )
})
