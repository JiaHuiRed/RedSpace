import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseConfig } from "../../../../script/merge-home-config"

test("the config gate accepts only valid local composer preferences and still detects unrelated drift", async () => {
  const home = await mkdtemp(join(tmpdir(), "config-gate-"))
  try {
    await mkdir(join(home, ".redcode"))
    const root = fileURLToPath(new URL("../../../../", import.meta.url))
    const seed = parseConfig(await Bun.file(join(root, "seed/redcode.home.jsonc")).text())
    const run = async (preferences: unknown, extra = {}) => {
      const config = { ...seed, composer_suggestions: preferences, ...extra }
      await writeFile(join(home, ".redcode", "redcode.jsonc"), JSON.stringify(config))
      return spawnSync(process.execPath, ["script/check-config-shadowing.ts"], {
        cwd: root,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        timeout: 10_000,
      }).status
    }
    expect(await run(undefined)).toBe(0)
    expect(await run({ mode: "off" })).toBe(0)
    expect(await run({ mode: "rules", model: "example/mini", variant: "default" })).toBe(0)
    expect(await run({ mode: "model", model: "example/mini", variant: "low" })).toBe(0)
    expect(await run({ mode: "model" })).toBe(1)
    expect(await run({ mode: "model", model: "example/mini", variant: ["low"] })).toBe(1)
    expect(await run({ mode: "off", unknown: true })).toBe(1)
    expect(await run({ mode: "rules" }, { unknown: true })).toBe(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
