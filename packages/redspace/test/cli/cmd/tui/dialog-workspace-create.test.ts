import { expect, test } from "bun:test"
import { recentConnectedWorkspaces } from "../../../../src/cli/cmd/tui/component/dialog-workspace-create"

test("recent workspaces filter disconnected entries before sorting and limiting", () => {
  const status: Record<string, string> = { offline: "disconnected", failed: "error" }
  const { recent, hasMore } = recentConnectedWorkspaces({
    workspaces: [
      { id: "oldest", timeUsed: 100 },
      { id: "offline", timeUsed: 800 },
      { id: "second", timeUsed: 300 },
      { id: "failed", timeUsed: 400 },
      { id: "latest", timeUsed: 700 },
      { id: "third", timeUsed: 200 },
    ],
    status: (id) => status[id] ?? "connected",
  })

  expect(recent.map((workspace) => workspace.id)).toEqual(["latest", "second", "third"])
  expect(hasMore).toBe(true)
})
