import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("Node fetch reevaluates the proxy for each model POST without replaying the body", async () => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-proxy-"))
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "desktop-proxy-egress.fixture.ts")],
      target: "node",
      outdir: dir,
      naming: "probe.mjs",
    })
    expect(build.success, build.logs.join("\n")).toBe(true)
    const result = Bun.spawnSync(["node", join(dir, "probe.mjs")], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: dir, USERPROFILE: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir } })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
      received: ["direct-1", "proxied-2", "direct-3", "proxied-4", "direct-5"],
      connects: 1,
      lookups: 4,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
