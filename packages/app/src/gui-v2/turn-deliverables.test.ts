import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Part, ToolPart } from "@redcode-ai/sdk/v2/client"
import { collectTurnDeliverables } from "./turn-deliverables"

const message = (id: string, parentID = "user_1") => ({ id, parentID }) as AssistantMessage
const tool = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
  status = "completed",
  messageID = "assistant_1",
) =>
  ({
    id,
    sessionID: "session_1",
    messageID,
    type: "tool",
    callID: `call_${id}`,
    tool: name,
    state: { status, input, metadata, ...(status === "completed" ? { output: "", title: name } : {}) },
  }) as unknown as ToolPart

describe("turn deliverables", () => {
  const collect = (parts: Part[], directory = "/project") =>
    collectTurnDeliverables({
      userMessageID: "user_1",
      directory,
      messages: [message("assistant_1")],
      parts: () => parts,
    })

  test("only completed file tools from the same parent turn become outputs", () => {
    const parts = [
      tool("read", "read", { filePath: "/project/old.md" }),
      tool("pending", "write", { filePath: "/project/pending.md" }, {}, "running"),
      tool("failed", "write", { filePath: "/project/failed.md" }, {}, "error"),
      tool("write", "write", { filePath: "/project/brief.md" }, { exists: false }),
      tool("shell", "bash", { command: "echo generated > output.html" }),
    ]
    const result = collectTurnDeliverables({
      userMessageID: "user_1",
      directory: "/project",
      messages: [message("assistant_1"), message("other", "steering_receipt")],
      parts: (id) => (id === "assistant_1" ? parts : [tool("other", "write", { filePath: "/project/other.md" })]),
    })
    expect(result.map((file) => file.path)).toEqual(["brief.md"])
    expect(result[0]?.change).toBe("created")
    expect(result[0]?.partID).toBe("write")
  })

  test("replays only the file's own recorded patches and never fills a missing receipt", () => {
    const one = "@@ -1 +1 @@\n-old\n+new"
    const two = "@@ -1 +1 @@\n-new\n+final"
    const patch = tool("1", "apply_patch", {}, { diff: "all", files: [
      { filePath: "/project/a.ts", patch: one }, { filePath: "/project/b.ts", patch: two },
    ] })
    const edit = tool("2", "edit", {}, { filediff: { file: "a.ts", patch: two } })
    expect(collect([patch, edit]).map((f) => f.patches)).toEqual([[one, two], [two]])
    expect(collect([patch, tool("3", "write", { filePath: "a.ts" })])[0].patches).toBeUndefined()
  })

  test("follows the same file across edits and moves without rewriting or dropping patches", () => {
    const patches = [1, 2, 3, 4].map((n) => `@@ -1 +1 @@\n-${n}\n+${n + 1}`)
    const files = collect([
      tool("first", "edit", {}, { filediff: { file: "a.ts", patch: patches[0] } }),
      tool("move", "apply_patch", {}, { files: [
        { filePath: "C:\\Project\\A.ts", movePath: "C:\\Project\\src\\b.ts", patch: patches[1] },
      ] }),
      tool("again", "apply_patch", {}, { files: [
        { filePath: "src/b.ts", movePath: "src/c.ts", patch: patches[2] },
      ] }),
      tool("last", "edit", {}, { filediff: { file: "src/c.ts", patch: patches[3] } }),
      tool("reuse", "write", { filePath: "a.ts" }, { exists: false }),
    ], "C:/project")
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({
      path: "src/c.ts", previousPaths: ["A.ts", "src/b.ts"], change: "moved", partID: "last", patches,
    })
    expect(files[1].previousPaths).toBeUndefined()
  })

  test("a move cannot restore incomplete patch history or expose paths outside the workspace", () => {
    const move = (filePath: string, movePath: string) => tool("move", "apply_patch", {}, {
      files: [{ filePath, movePath, patch: "@@ -1 +1 @@\n-a\n+b" }],
    })
    const start = tool("first", "write", { filePath: "a.ts" })
    expect(collect([start, move("a.ts", "b.ts")])[0].patches).toBeUndefined()
    expect(collect([start, move("a.ts", "../b.ts")])).toEqual([])
    expect(collect([move("../a.ts", "b.ts")])[0].previousPaths).toBeUndefined()
  })

  test("four tool families: write/edit/image/apply_patch", () => {
    const result = collect([
      tool("write", "write", { filePath: "/project/new.md" }, { exists: false }),
      tool("edit", "edit", {}, { filediff: { file: "/project/edited.ts" } }),
      tool("image", "image", { prompt: "draw" }, { filepath: "/project/.redcode/temp/out.png" }),
      tool(
        "patch",
        "apply_patch",
        {},
        {
          files: [
            { filePath: "/project/added.ts", type: "add" },
            { filePath: "/project/changed.ts", type: "update" },
          ],
        },
      ),
    ])
    expect(result.map((file) => [file.path, file.kind, file.change])).toEqual([
      ["new.md", "document", "created"],
      [".redcode/temp/out.png", "image", "created"],
      ["edited.ts", "file", "updated"],
      ["added.ts", "file", "created"],
      ["changed.ts", "file", "updated"],
    ])
  })

  test("keeps one card per path, points at the latest operation and preserves creation", () => {
    const result = collect([
      tool("write", "write", { filePath: "plan.md" }, { exists: false, filepath: "/project/plan.md" }),
      tool("edit", "edit", {}, { filediff: { file: "/project/plan.md" } }),
    ])
    expect(result).toEqual([
      { path: "plan.md", kind: "document", change: "created", messageID: "assistant_1", partID: "edit" },
    ])
  })

  test("patch deletions and moves remove obsolete targets, and later recreation remains visible", () => {
    const result = collect([
      tool("old", "write", { filePath: "old.html" }, { exists: false }),
      tool("gone", "write", { filePath: "/project/gone.md" }, { exists: false }),
      tool(
        "patch",
        "apply_patch",
        {},
        {
          files: [
            { filePath: "/project/old.html", movePath: "/project/site/index.html", type: "move" },
            { filePath: "/project/gone.md", type: "delete" },
            { filePath: "/project/added.ts", type: "add" },
          ],
        },
      ),
      tool("again", "write", { filePath: "gone.md" }, { exists: false }),
    ])
    expect(result.map((file) => [file.path, file.change])).toEqual([
      ["site/index.html", "moved"],
      ["gone.md", "created"],
      ["added.ts", "created"],
    ])
    expect(result.find((file) => file.path === "site/index.html")?.partID).toBe("patch")
  })

  test("Windows separators and casing deduplicate without corrupting literal filename characters", () => {
    const result = collect(
      [
        tool("a", "write", { filePath: "c:\\Work\\docs\\100%#1.md" }),
        tool("b", "edit", { filePath: "C:/WORK/docs/100%#1.md" }),
      ],
      "C:\\Work",
    )
    expect(result.map((file) => file.path)).toEqual(["docs/100%#1.md"])
    expect(result[0]?.partID).toBe("b")
  })

  test("does not route external or escaping paths into the workspace", () => {
    expect(
      collect([
        tool("a", "write", { filePath: "/project-other/a.md" }),
        tool("b", "write", { filePath: "../outside.md" }),
        tool("c", "write", { filePath: "docs/../../outside.md" }),
        tool("d", "write", { filePath: "docs/../report.md" }),
        tool("e", "write", { filePath: "literal\\name.md" }),
      ]).map((file) => file.path),
    ).toEqual(["report.md", "literal\\name.md"])
  })

  test("completed image generation and edits are created image deliverables", () => {
    const result = collect([
      tool(
        "gen",
        "image",
        { prompt: "draw a cat" },
        { filepath: "/project/.redcode/temp/image-gen.png", mode: "generate" },
      ),
      tool(
        "edit",
        "image",
        { prompt: "add a hat", image: "src/photo.png" },
        { filepath: "/project/.redcode/temp/image-edit.webp", mode: "edit" },
      ),
    ])
    expect(result.map((file) => [file.path, file.kind, file.change, file.partID])).toEqual([
      [".redcode/temp/image-gen.png", "image", "created", "gen"],
      [".redcode/temp/image-edit.webp", "image", "created", "edit"],
    ])
  })

  test("image parts only count when completed, in this turn, and inside the workspace", () => {
    const parts = [
      tool("pending", "image", { prompt: "draw" }, { filepath: "/project/.redcode/temp/pending.png" }, "running"),
      tool("failed", "image", { prompt: "draw" }, { filepath: "/project/.redcode/temp/failed.png" }, "error"),
      tool("metadata", "image", { prompt: "draw" }, {}),
      tool("external", "image", { prompt: "draw" }, { filepath: "/other/image.png", mode: "generate" }),
      tool("escape", "image", { prompt: "draw" }, { filepath: "../outside.png", mode: "generate" }),
      tool("kept", "image", { prompt: "draw" }, { filepath: "/project/.redcode/temp/kept.jpg", mode: "generate" }),
    ]
    const result = collectTurnDeliverables({
      userMessageID: "user_1",
      directory: "/project",
      messages: [message("assistant_1"), message("other", "user_2")],
      parts: (id) =>
        id === "assistant_1"
          ? parts
          : [tool("other", "image", { prompt: "draw" }, { filepath: "/project/.redcode/temp/other.png" })],
    })
    expect(result.map((file) => [file.path, file.kind, file.change])).toEqual([
      [".redcode/temp/kept.jpg", "image", "created"],
    ])
  })

  test("readable results come first and a bare write alone never claims creation", () => {
    const result = collect([
      tool("code", "edit", { filePath: "src/index.ts" }),
      tool("doc", "write", { filePath: "brief.md" }),
      tool("page", "write", { filePath: "index.HTML" }),
      tool("image", "write", { filePath: "diagram.svg" }),
    ])
    expect(result.map((file) => file.kind)).toEqual(["document", "page", "image", "file"])
    expect(result.every((file) => file.change === "updated")).toBe(true)
  })
})
