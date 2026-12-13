import { afterEach, beforeEach, expect, test } from "bun:test"
import { Platform } from "electron-builder"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import config from "../../electron-builder.config"

let outDir: string

beforeEach(async () => {
  outDir = await mkdtemp(join(tmpdir(), "redspace-package-"))
  await mkdir(join(outDir, "win"))
  await writeFile(join(outDir, "win", "resources.pak"), "old")
})

afterEach(() => rm(outDir, { recursive: true, force: true, maxRetries: 3 }))

async function publish(platform = Platform.WINDOWS) {
  const hook = config.afterAllArtifactBuild
  if (typeof hook !== "function") throw new Error("Missing desktop packaging hook")
  return hook({ outDir, platformToTargets: new Map([[platform, new Map()]]), configuration: config, artifactPaths: [] })
}

test("a missing new package cannot remove the current Windows build", async () => {
  await expect(publish()).rejects.toThrow()
  expect(await readFile(join(outDir, "win", "resources.pak"), "utf8")).toBe("old")
  expect(await readdir(outDir)).toEqual(["win"])
})

test("only Windows builds promote win-unpacked and remove obsolete files", async () => {
  await mkdir(join(outDir, "win-unpacked"))
  await writeFile(join(outDir, "win-unpacked", "RedSpace Dev.exe"), "new")
  await publish(Platform.LINUX)
  expect(await readFile(join(outDir, "win", "resources.pak"), "utf8")).toBe("old")
  await publish()
  expect(await readdir(outDir)).toEqual(["win"])
  expect(await readdir(join(outDir, "win"))).toEqual(["RedSpace Dev.exe"])
})

test.skipIf(process.platform !== "win32")("a running exe preserves both packages until it exits", async () => {
  const exe = join(outDir, "win", "RedSpace Dev.exe")
  await copyFile(process.env.ComSpec!, exe)
  await mkdir(join(outDir, "win-unpacked"))
  await writeFile(join(outDir, "win-unpacked", "RedSpace Dev.exe"), "new")

  // A real Windows image lock, without launching Electron or touching its profile.
  const child = Bun.spawn([exe, "/d", "/q"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  try {
    await expect(publish()).rejects.toThrow(/win-unpacked/)
    expect(child.exitCode).toBeNull()
    expect(await readFile(join(outDir, "win", "resources.pak"), "utf8")).toBe("old")
    expect(await readFile(join(outDir, "win-unpacked", "RedSpace Dev.exe"), "utf8")).toBe("new")
  } finally {
    child.stdin.end()
    await child.exited
  }

  await publish()
  expect(await readFile(exe, "utf8")).toBe("new")
  expect(await readdir(outDir)).toEqual(["win"])
})
