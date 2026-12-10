import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../sync-home-manifest.mjs", import.meta.url))

test("records built-ins and retires only previously recorded names", () => {
  const root = mkdtempSync(path.join(tmpdir(), "redspace-seed-"))
  const home = path.join(root, "home")
  const seed = path.join(root, "seed")
  const target = path.join(home, ".redcode")
  const put = (file) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, "test")
  }
  const sync = () => spawnSync(process.execPath, [script], { cwd: root, env: { ...process.env, USERPROFILE: home } })
  try {
    put(path.join(seed, "skill", "old", "SKILL.md"))
    put(path.join(seed, "command", "old.md"))
    put(path.join(target, "skill", "old", "SKILL.md"))
    put(path.join(target, "command", "old.md"))
    put(path.join(target, "skill", "personal", "SKILL.md"))
    put(path.join(target, "command", "personal.md"))
    assert.equal(sync().status, 0)
    rmSync(path.join(seed, "skill", "old"), { recursive: true })
    rmSync(path.join(seed, "command", "old.md"))
    put(path.join(seed, "skill", "new", "SKILL.md"))
    assert.equal(sync().status, 0)
    assert.equal(existsSync(path.join(target, "skill", "old")), false)
    assert.equal(existsSync(path.join(target, "command", "old.md")), false)
    assert.equal(existsSync(path.join(target, "skill", "personal", "SKILL.md")), true)
    assert.equal(existsSync(path.join(target, "command", "personal.md")), true)
    assert.deepEqual(JSON.parse(readFileSync(path.join(target, ".seed-manifest.json"), "utf8")), {
      skill: ["new"],
      command: [],
    })
    writeFileSync(path.join(target, ".seed-manifest.json"), JSON.stringify({ skill: ["../outside"], command: [] }))
    assert.notEqual(sync().status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
