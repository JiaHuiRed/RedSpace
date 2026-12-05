import { expect, test } from "bun:test"
import { createOpencodeClient, type Project } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { buildWorkspaceCatalog, filterWorkspaceCatalog, loadWorkspaceCatalog } from "./workspace-catalog"

function project(id: string, worktree: string, input: Partial<Omit<Project, "id" | "worktree">> = {}): Project {
  return { id, worktree, sandboxes: [], time: { created: 1, updated: 1 }, ...input }
}

test("orders by server recency and pins the global sentinel last", () => {
  const entries = buildWorkspaceCatalog([
    project("old", "D:\\AI\\KLX\\Old", { time: { created: 1, updated: 10 } }),
    project("global", "/", { time: { created: 99, updated: 99 } }),
    project("recent", "D:\\AI\\KLX\\Acme", { time: { created: 2, updated: 30 } }),
    project("middle", "D:\\AI\\KLX\\Middle", { time: { created: 3, updated: 20 } }),
  ])

  expect(entries.map((entry) => entry.id)).toEqual(["recent", "middle", "old", "global"])
  expect(entries.at(-1)).toMatchObject({
    title: t("sessions.otherFolders"),
    detail: t("sessions.otherFoldersHint"),
    directory: "/",
  })
})

test("uses the server name, then the real directory name", () => {
  const entries = buildWorkspaceCatalog([
    project("named", "D:\\AI\\KLX\\Acme", { name: "  Acme Workspace  " }),
    project("win", "D:\\AI\\KLX\\Acme-checkout\\"),
    project("posix", "/home/red/code/repo/"),
  ])
  const byID = new Map(entries.map((entry) => [entry.id, entry]))

  expect(byID.get("named")?.title).toBe("Acme Workspace")
  expect(byID.get("win")?.title).toBe("Acme-checkout")
  expect(byID.get("posix")?.title).toBe("repo")
})

test("does not invent a repository name for a checkout directory", () => {
  const entries = buildWorkspaceCatalog([project("Acme", "D:\\AI\\KLX\\Acme")])

  expect(entries[0]?.title).toBe("Acme")
  expect(filterWorkspaceCatalog(entries, "Acme Workspace")).toEqual([])
  expect(filterWorkspaceCatalog(entries, "Acme").map((entry) => entry.id)).toEqual(["Acme"])
})

test("filters by name or path with normalized separators", () => {
  const entries = buildWorkspaceCatalog([
    project("Acme", "D:\\AI\\KLX\\Acme", { time: { created: 1, updated: 2 } }),
    project("other", "D:\\work\\Other", { time: { created: 1, updated: 1 } }),
  ])

  expect(filterWorkspaceCatalog(entries, "Acme").map((entry) => entry.id)).toEqual(["Acme"])
  expect(filterWorkspaceCatalog(entries, "d:/ai/klx").map((entry) => entry.id)).toEqual(["Acme"])
  expect(filterWorkspaceCatalog(entries, "D:\\AI\\KLX").map((entry) => entry.id)).toEqual(["Acme"])
  expect(filterWorkspaceCatalog(entries, "AI KLX").map((entry) => entry.id)).toEqual(["Acme"])
  expect(filterWorkspaceCatalog(entries, "missing")).toEqual([])
  expect(filterWorkspaceCatalog(entries, "  ").length).toBe(2)
})

test("loads project.list once and projects it in recency order", async () => {
  const requests: URL[] = []
  const client = createOpencodeClient({
    baseUrl: "http://gui-v2-catalog.test",
    fetch: Object.assign(
      async (input: RequestInfo | URL) => {
        const request = new Request(input)
        requests.push(new URL(request.url))
        return Response.json([
          { id: "older", worktree: "D:\\older", sandboxes: [], time: { created: 1, updated: 1 } },
          {
            id: "recent",
            worktree: "D:\\recent",
            name: "Acme Workspace",
            sandboxes: [],
            time: { created: 1, updated: 9 },
          },
        ])
      },
      { preconnect() {} },
    ),
  })

  const entries = await loadWorkspaceCatalog(client, new AbortController().signal)

  expect(requests).toHaveLength(1)
  expect(requests[0]?.pathname).toBe("/project")
  expect(requests[0]?.searchParams.get("names")).toBe("manifest")
  expect(entries.map((entry) => [entry.id, entry.title])).toEqual([
    ["recent", "Acme Workspace"],
    ["older", "older"],
  ])
})
