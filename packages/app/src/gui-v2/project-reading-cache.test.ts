import { expect, test } from "bun:test"
import { createProjectReadingCache } from "./project-reading-cache"

test("evicts content by byte budget while keeping each file's reading position", () => {
  const cache = createProjectReadingCache(1024)
  cache.position("worktree", "a.ts").page = 3
  cache.savePatch("worktree", "a.ts", "a".repeat(200))
  cache.savePatch("worktree", "b.ts", "b".repeat(200))
  expect(cache.patch("worktree", "a.ts")).toBeUndefined()
  expect(cache.patch("worktree", "b.ts")).toBe("b".repeat(200))
  expect(cache.position("worktree", "a.ts").page).toBe(3)
  expect(cache.position("session", "a.ts").page).toBe(0)
  cache.savePatch("worktree", "huge.ts", "x".repeat(1024))
  expect(cache.patch("worktree", "huge.ts")).toBeUndefined()
  expect(cache.patch("worktree", "b.ts")).toBe("b".repeat(200))
})

test("content invalidation preserves places; changing the owning scope clears both", () => {
  const cache = createProjectReadingCache()
  cache.saveFile("a.ts", { type: "text", content: "new", diff: "unused duplicate" })
  cache.position("file", "a.ts").top = 85
  expect(cache.file("a.ts")?.diff).toBeUndefined()
  cache.invalidate()
  expect(cache.file("a.ts")).toBeUndefined()
  expect(cache.position("file", "a.ts").top).toBe(85)
  cache.clear()
  expect(cache.position("file", "a.ts").top).toBe(0)
})
