import { describe, test, expect } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { Filesystem } from "@/util/filesystem"
import { tmpdir } from "../fixture/fixture"

describe("filesystem", () => {
  test("file metadata distinguishes files, directories and missing paths", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "test.txt")
    const missing = path.join(tmp.path, "missing")
    const content = "Hello 世界"
    await fs.writeFile(file, content)

    expect(await Filesystem.exists(tmp.path)).toBe(true)
    expect(await Filesystem.isDir(tmp.path)).toBe(true)
    expect(await Filesystem.exists(file)).toBe(true)
    expect(await Filesystem.isDir(file)).toBe(false)
    expect(await Filesystem.exists(missing)).toBe(false)
    expect(await Filesystem.isDir(missing)).toBe(false)
    expect(await Filesystem.size(file)).toBe(Buffer.byteLength(content))
    expect(await Filesystem.size(missing)).toBe(0)
  })

  describe("findUp()", () => {
    test("searches nearest first, including the stop directory", async () => {
      await using tmp = await tmpdir()
      const parent = path.join(tmp.path, "parent")
      const child = path.join(parent, "child")
      await fs.mkdir(child, { recursive: true })
      const rootMarker = path.join(tmp.path, "marker")
      const parentMarker = path.join(parent, "marker")
      await fs.writeFile(rootMarker, "root")
      await fs.writeFile(parentMarker, "parent")

      expect(await Filesystem.findUp("marker", child, tmp.path)).toEqual([parentMarker, rootMarker])
      expect(await Filesystem.findUp("marker", child, parent)).toEqual([parentMarker])
    })

    test("rootFirst reverses directories without reversing the target order", async () => {
      await using tmp = await tmpdir()
      const parent = path.join(tmp.path, "parent")
      const child = path.join(parent, "child")
      await fs.mkdir(child, { recursive: true })
      const names = ["redcode.json", "redcode.jsonc"]
      const rootFiles = names.map((name) => path.join(tmp.path, name))
      const parentFiles = names.map((name) => path.join(parent, name))
      for (const file of [...rootFiles, parentFiles[1]]) await fs.writeFile(file, "{}")

      expect(await Filesystem.findUp(names, child, tmp.path)).toEqual([parentFiles[1], ...rootFiles])

      await fs.writeFile(parentFiles[0], "{}")
      expect(await Filesystem.findUp(names, child, tmp.path, { rootFirst: true })).toEqual([
        ...rootFiles,
        ...parentFiles,
      ])
    })
  })

  test("readers report ENOENT for a missing file", async () => {
    await using tmp = await tmpdir()
    const missing = path.join(tmp.path, "missing")
    for (const read of [Filesystem.readText, Filesystem.readJson, Filesystem.readBytes]) {
      await expect(read(missing), read.name).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  test("readText and readBytes preserve UTF-8 content", async () => {
    await using tmp = await tmpdir()
    const filepath = path.join(tmp.path, "unicode.txt")
    const content = "Hello 世界 🌍"
    await fs.writeFile(filepath, content)
    expect(await Filesystem.readText(filepath)).toBe(content)
    const bytes = await Filesystem.readBytes(filepath)
    expect(bytes).toBeInstanceOf(Buffer)
    expect(bytes).toEqual(Buffer.from(content))
  })

  describe("readJson()", () => {
    test("reads and parses JSON", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "test.json")
      const data = { key: "value", nested: { array: [1, 2, 3] } }
      await fs.writeFile(filepath, JSON.stringify(data), "utf-8")

      const result: typeof data = await Filesystem.readJson(filepath)
      expect(result).toEqual(data)
    })

    test("throws for invalid JSON", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "invalid.json")
      await fs.writeFile(filepath, "{ invalid json", "utf-8")

      await expect(Filesystem.readJson(filepath)).rejects.toThrow()
    })
  })

  describe("write()", () => {
    test("writes text content", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "test.txt")
      const content = "Hello, World!"

      await Filesystem.write(filepath, content)

      expect(await fs.readFile(filepath, "utf-8")).toBe(content)
    })

    test("writes buffer content", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "test.bin")
      const content = Buffer.from([0x00, 0x01, 0x02, 0x03])

      await Filesystem.write(filepath, content)

      expect(await fs.readFile(filepath)).toEqual(content)
    })

    test("writes with permissions", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "protected.txt")
      const content = "secret"

      await Filesystem.write(filepath, content, 0o600)

      const stats = await fs.stat(filepath)
      // Check permissions on Unix
      if (process.platform !== "win32") {
        expect(stats.mode & 0o777).toBe(0o600)
      }
    })

    test("creates parent directories", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "nested", "deep", "file.txt")
      const content = "nested content"

      await Filesystem.write(filepath, content)

      expect(await fs.readFile(filepath, "utf-8")).toBe(content)
    })
  })

  describe("writeJson()", () => {
    test("writes JSON data", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "data.json")
      const data = { key: "value", number: 42 }

      await Filesystem.writeJson(filepath, data)

      const content = await fs.readFile(filepath, "utf-8")
      expect(JSON.parse(content)).toEqual(data)
      expect(content).toContain('\n  "key"')
    })

    test("writes with permissions", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "config.json")
      const data = { secret: "data" }

      await Filesystem.writeJson(filepath, data, 0o600)

      const stats = await fs.stat(filepath)
      if (process.platform !== "win32") {
        expect(stats.mode & 0o777).toBe(0o600)
      }
    })
  })

  describe("mimeType()", () => {
    test("returns correct MIME type for JSON", async () => {
      expect(await Filesystem.mimeType("test.json")).toContain("application/json")
    })

    test("returns default for unknown extension", async () => {
      expect(await Filesystem.mimeType("test.unknown")).toBe("application/octet-stream")
    })
  })

  test("windowsPath converts shell drive paths only on Windows", () => {
    for (const [input, windows] of [
      ["/c/Users/test", "C:/Users/test"],
      ["/d/dev/project", "D:/dev/project"],
      ["/cygdrive/c/Users/test", "C:/Users/test"],
      ["/cygdrive/x/dev/project", "X:/dev/project"],
      ["/mnt/c/Users/test", "C:/Users/test"],
      ["/mnt/z/dev/project", "Z:/dev/project"],
    ]) {
      expect(Filesystem.windowsPath(input), input).toBe(process.platform === "win32" ? windows : input)
    }
    expect(Filesystem.windowsPath("C:/Users/test")).toBe("C:/Users/test")
    expect(Filesystem.windowsPath("D:\\dev\\project")).toBe("D:\\dev\\project")
  })

  describe("writeStream()", () => {
    test("writes from Node.js Readable stream", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "node-streamed.txt")
      const content = "Hello from Node stream!"
      const { Readable } = await import("stream")
      const stream = Readable.from([content])

      await Filesystem.writeStream(filepath, stream)

      expect(await fs.readFile(filepath, "utf-8")).toBe(content)
    })

    test("writes binary data from Web ReadableStream", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "nested", "binary.dat")
      const binaryData = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff])
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(binaryData.subarray(0, 2))
          controller.enqueue(binaryData.subarray(2))
          controller.close()
        },
      })

      await Filesystem.writeStream(filepath, stream)

      expect(Buffer.from(await fs.readFile(filepath))).toEqual(Buffer.from(binaryData))
    })

    test("writes executable with permissions", async () => {
      await using tmp = await tmpdir()
      const filepath = path.join(tmp.path, "script.sh")
      const content = "#!/bin/bash\necho hello"
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(content))
          controller.close()
        },
      })

      await Filesystem.writeStream(filepath, stream, 0o755)

      const stats = await fs.stat(filepath)
      if (process.platform !== "win32") {
        expect(stats.mode & 0o777).toBe(0o755)
      }
      expect(await fs.readFile(filepath, "utf-8")).toBe(content)
    })
  })

  describe("resolve()", () => {
    test.skipIf(process.platform !== "win32")("resolves Windows shell paths and bare drive roots", async () => {
      await using tmp = await tmpdir()
      const drive = tmp.path[0].toLowerCase()
      const rest = tmp.path.slice(2).replaceAll("\\", "/")
      const directory = Filesystem.normalizePath(tmp.path)
      const root = Filesystem.resolve(`${drive.toUpperCase()}:/`)
      for (const prefix of [`/${tmp.path.slice(0, 2)}`, `/${drive}`, `/cygdrive/${drive}`, `/mnt/${drive}`]) {
        expect(Filesystem.resolve(prefix + rest), prefix + rest).toBe(directory)
        expect(Filesystem.resolve(prefix), prefix).toBe(root)
      }
    })

    test("resolves symlinked directory to canonical path", async () => {
      await using tmp = await tmpdir()
      const target = path.join(tmp.path, "real")
      await fs.mkdir(target)
      const link = path.join(tmp.path, "link")
      await fs.symlink(target, link)
      expect(Filesystem.resolve(link)).toBe(Filesystem.resolve(target))
    })

    test("returns unresolved path when target does not exist", async () => {
      await using tmp = await tmpdir()
      const missing = path.join(tmp.path, "does-not-exist-" + Date.now())
      expect(Filesystem.resolve(missing)).toBe(Filesystem.normalizePath(path.resolve(missing)))
    })

    test("throws ELOOP on symlink cycle", async () => {
      await using tmp = await tmpdir()
      const a = path.join(tmp.path, "a")
      const b = path.join(tmp.path, "b")
      await fs.symlink(b, a)
      await fs.symlink(a, b)
      expect(() => Filesystem.resolve(a)).toThrow()
    })

    // Windows: chmod(0o000) is a no-op, so EACCES cannot be triggered
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "throws EACCES on permission-denied symlink target",
      async () => {
        await using tmp = await tmpdir()
        const dir = path.join(tmp.path, "restricted")
        await fs.mkdir(dir)
        const link = path.join(tmp.path, "link")
        await fs.symlink(dir, link)
        await fs.chmod(dir, 0o000)
        try {
          expect(() => Filesystem.resolve(path.join(link, "child"))).toThrow()
        } finally {
          await fs.chmod(dir, 0o755)
        }
      },
    )

    // Windows: traversing through a file throws ENOENT (not ENOTDIR),
    // which resolve() catches as a fallback instead of rethrowing
    test.skipIf(process.platform === "win32")("rethrows non-ENOENT errors", async () => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "not-a-directory")
      await fs.writeFile(file, "x")
      expect(() => Filesystem.resolve(path.join(file, "child"))).toThrow()
    })
  })

  describe("normalizePathPattern()", () => {
    test.skipIf(process.platform !== "win32")("preserves drive root globs on Windows", async () => {
      await using tmp = await tmpdir()
      const root = path.parse(tmp.path).root
      expect(Filesystem.normalizePathPattern(path.join(root, "*"))).toBe(path.join(root, "*"))
    })
  })
})
