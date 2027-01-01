import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { Effect } from "effect"
import * as fs from "fs/promises"
import * as path from "path"
import { tmpdir } from "os"
import { Patch } from "../../src/patch"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { testEffect } from "../lib/effect"

const it = testEffect(AppFileSystem.defaultLayer)

describe("Patch namespace", () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(tmpdir(), "patch-test-"))
  })

  afterEach(async () => {
    // Clean up temp directory
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  describe("parsePatch", () => {
    test("should parse simple add file patch", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Hello World
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      expect(result.hunks[0]).toEqual({ type: "add", path: "test.txt", contents: "Hello World" })
    })

    test("should parse delete file patch", () => {
      const patchText = `*** Begin Patch
*** Delete File: old.txt
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("delete")
      expect(hunk.path).toBe("old.txt")
    })

    test("should parse patch with multiple hunks", () => {
      const patchText = `*** Begin Patch
*** Add File: new.txt
+This is a new file
*** Update File: existing.txt
@@
 old line
-new line
+updated line
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(2)
      expect(result.hunks[0].type).toBe("add")
      expect(result.hunks[1].type).toBe("update")
    })

    test("should parse file move operation", () => {
      const patchText = `*** Begin Patch
*** Update File: old-name.txt
*** Move to: new-name.txt
@@
-Old content
+New content
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("update")
      expect(hunk.path).toBe("old-name.txt")
      if (hunk.type === "update") {
        expect(hunk.move_path).toBe("new-name.txt")
      }
    })

    test("should throw error for invalid patch format", () => {
      const invalidPatch = `This is not a valid patch`

      expect(() => Patch.parsePatch(invalidPatch)).toThrow("Invalid patch format")
    })
  })

  test("updates preserve line endings and context, with unique NFC fallback only", () => {
    const update = (source: string, body: string) => {
      const [hunk] = Patch.parsePatch(`*** Begin Patch\n*** Update File: a\n@@\n${body}\n*** End Patch`).hunks
      if (hunk.type !== "update") throw new Error("Expected update")
      return Patch.deriveNewContentsFromChunks("a", hunk.chunks, source).content
    }
    expect(update("a\r\nb", "-b\n+c")).toBe("a\r\nc\r\n")
    expect(update("a\r\nb\r\n\r\n", "-b\n+c")).toBe("a\r\nc\r\n\r\n")
    expect(update("e\u0301\r\nb\nz\r\n", " é\n-b\n+c\n z")).toBe("e\u0301\r\nc\nz\r\n")
    expect(update("e\u0301\né\n\n", "-é\n+x")).toBe("e\u0301\nx\n\n")
    expect(() => update("e\u0301\ne\u0301\n", "-é\n+x")).toThrow("Multiple matches")
  })

  describe("maybeParseApplyPatch", () => {
    test("should parse direct apply_patch command", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch`

      const result = Patch.maybeParseApplyPatch(["apply_patch", patchText])
      expect(result.type).toBe(Patch.MaybeApplyPatch.Body)
      if (result.type === Patch.MaybeApplyPatch.Body) {
        expect(result.args.patch).toBe(patchText)
        expect(result.args.hunks).toHaveLength(1)
      }
    })

    test("should parse applypatch command", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch`

      expect(Patch.maybeParseApplyPatch(["applypatch", patchText]).type).toBe(Patch.MaybeApplyPatch.Body)
    })

    test("should handle bash heredoc format", () => {
      const script = `apply_patch <<'PATCH'
*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch
PATCH`

      const result = Patch.maybeParseApplyPatch(["bash", "-lc", script])
      expect(result.type).toBe(Patch.MaybeApplyPatch.Body)
      if (result.type === Patch.MaybeApplyPatch.Body) {
        expect(result.args.hunks).toHaveLength(1)
      }
    })

    test("should return NotApplyPatch for non-patch commands", () => {
      expect(Patch.maybeParseApplyPatch(["echo", "hello"]).type).toBe(Patch.MaybeApplyPatch.NotApplyPatch)
    })
  })

  describe("applyPatch", () => {
    it.live("should add a new file", function* () {
      const patchText = `*** Begin Patch
*** Add File: ${tempDir}/new-file.txt
+Hello World
+This is a new file
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.added).toHaveLength(1)
      expect(result.modified).toHaveLength(0)
      expect(result.deleted).toHaveLength(0)

      const content = yield* Effect.promise(() => fs.readFile(result.added[0], "utf-8"))
      expect(content).toBe("Hello World\nThis is a new file")
    })

    it.live("should delete an existing file", function* () {
      const filePath = path.join(tempDir, "to-delete.txt")
      yield* Effect.promise(() => fs.writeFile(filePath, "This file will be deleted"))

      const patchText = `*** Begin Patch
*** Delete File: ${filePath}
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.deleted).toHaveLength(1)
      expect(result.deleted[0]).toBe(filePath)

      const exists = yield* Effect.promise(() =>
        fs
          .access(filePath)
          .then(() => true)
          .catch(() => false),
      )
      expect(exists).toBe(false)
    })

    it.live("should update an existing file", function* () {
      const filePath = path.join(tempDir, "to-update.txt")
      yield* Effect.promise(() => fs.writeFile(filePath, "line 1\nline 2\nline 3\n"))

      const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
 line 1
-line 2
+line 2 updated
 line 3
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.modified).toHaveLength(1)
      expect(result.modified[0]).toBe(filePath)

      const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
      expect(content).toBe("line 1\nline 2 updated\nline 3\n")
    })

    it.live("distinguishes existing Add targets from late arrivals in the same batch", function* () {
      const afs = yield* AppFileSystem.Service
      const first = path.join(tempDir, "first")
      const second = path.join(tempDir, "second")
      yield* afs.writeFileString(first, "old")
      const exit = yield* Patch.applyHunksToFiles([
        { type: "add", path: first, contents: "updated" },
        { type: "add", path: second, contents: "tool" },
      ]).pipe(
        Effect.provideService(AppFileSystem.Service, {
          ...afs,
          writeWithDirs: (file, ...args) => afs.writeWithDirs(file, ...args).pipe(
            Effect.tap(() => file === first ? afs.writeFileString(second, "other", { flag: "wx" }) : Effect.void),
          ),
        }),
        Effect.exit,
      )
      expect(yield* afs.readFileString(first)).toBe("updated")
      expect(yield* afs.readFileString(second)).toBe("other")
      expect(exit._tag).toBe("Failure")
    })

    it.live("a competing write wins even after a move was preflighted", function* () {
      const afs = yield* AppFileSystem.Service
      const target = path.join(tempDir, "new.txt")
      yield* Effect.promise(() => fs.writeFile(target, "mine"))
      const error = yield* Effect.flip(Patch.createTarget(afs, target, "tool", "move"))
      expect(error.message).toContain("destination already exists")
      expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("mine")
    })

    it.live("should move and update a file", function* () {
      const oldPath = path.join(tempDir, "old-name.txt")
      const newPath = path.join(tempDir, "new-name.txt")
      yield* Effect.promise(() => fs.writeFile(oldPath, "old content\n"))

      const patchText = `*** Begin Patch
*** Update File: ${oldPath}
*** Move to: ${newPath}
@@
-old content
+new content
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.modified).toHaveLength(1)
      expect(result.modified[0]).toBe(newPath)

      const oldExists = yield* Effect.promise(() =>
        fs
          .access(oldPath)
          .then(() => true)
          .catch(() => false),
      )
      expect(oldExists).toBe(false)

      const newContent = yield* Effect.promise(() => fs.readFile(newPath, "utf-8"))
      expect(newContent).toBe("new content\n")
    })

    it.live("should handle multiple operations in one patch", function* () {
      const file1 = path.join(tempDir, "file1.txt")
      const file2 = path.join(tempDir, "file2.txt")
      const file3 = path.join(tempDir, "file3.txt")

      yield* Effect.promise(() => fs.writeFile(file1, "content 1"))
      yield* Effect.promise(() => fs.writeFile(file2, "content 2"))

      const patchText = `*** Begin Patch
*** Add File: ${file3}
+new file content
*** Update File: ${file1}
@@
-content 1
+updated content 1
*** Delete File: ${file2}
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.added).toHaveLength(1)
      expect(result.modified).toHaveLength(1)
      expect(result.deleted).toHaveLength(1)
    })

    it.live("should create parent directories when adding files", function* () {
      const nestedPath = path.join(tempDir, "deep", "nested", "file.txt")

      const patchText = `*** Begin Patch
*** Add File: ${nestedPath}
+Deep nested content
*** End Patch`

      const result = yield* Patch.applyPatch(patchText)
      expect(result.added).toHaveLength(1)
      expect(result.added[0]).toBe(nestedPath)

      const exists = yield* Effect.promise(() =>
        fs
          .access(nestedPath)
          .then(() => true)
          .catch(() => false),
      )
      expect(exists).toBe(true)
    })
  })

  describe("error handling", () => {
    it.live("should fail when updating non-existent file", function* () {
      const nonExistent = path.join(tempDir, "does-not-exist.txt")

      const patchText = `*** Begin Patch
*** Update File: ${nonExistent}
@@
-old line
+new line
*** End Patch`

      expect((yield* Effect.exit(Patch.applyPatch(patchText)))._tag).toBe("Failure")
    })

    it.live("should fail when deleting non-existent file", function* () {
      const nonExistent = path.join(tempDir, "does-not-exist.txt")

      const patchText = `*** Begin Patch
*** Delete File: ${nonExistent}
*** End Patch`

      expect((yield* Effect.exit(Patch.applyPatch(patchText)))._tag).toBe("Failure")
    })
  })

  describe("edge cases", () => {
    it.live("should handle empty files", function* () {
      const emptyFile = path.join(tempDir, "empty.txt")
      yield* Effect.promise(() => fs.writeFile(emptyFile, ""))

      const patchText = `*** Begin Patch
*** Update File: ${emptyFile}
@@
+First line
*** End Patch`

      expect((yield* Patch.applyPatch(patchText)).modified).toHaveLength(1)

      const content = yield* Effect.promise(() => fs.readFile(emptyFile, "utf-8"))
      expect(content).toBe("First line\n")
    })

    it.live("should handle files with no trailing newline", function* () {
      const filePath = path.join(tempDir, "no-newline.txt")
      yield* Effect.promise(() => fs.writeFile(filePath, "no newline"))

      const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
-no newline
+has newline now
*** End Patch`

      expect((yield* Patch.applyPatch(patchText)).modified).toHaveLength(1)

      const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
      expect(content).toBe("has newline now\n")
    })

    it.live("should handle multiple update chunks in single file", function* () {
      const filePath = path.join(tempDir, "multi-chunk.txt")
      yield* Effect.promise(() => fs.writeFile(filePath, "line 1\nline 2\nline 3\nline 4\n"))

      const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
 line 1
-line 2
+LINE 2
@@
 line 3
-line 4
+LINE 4
*** End Patch`

      expect((yield* Patch.applyPatch(patchText)).modified).toHaveLength(1)

      const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
      expect(content).toBe("line 1\nLINE 2\nline 3\nLINE 4\n")
    })
  })
})
