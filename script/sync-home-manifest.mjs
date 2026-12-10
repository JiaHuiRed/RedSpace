import { readdirSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"

const home = path.join(process.env.USERPROFILE, ".redcode")
const manifest = path.join(home, ".seed-manifest.json")
const kinds = ["skill", "command"]
const validName = (name) => typeof name === "string" && name !== "." && name !== ".." && !/[\\/:\0]/.test(name)

function names(dir, kind) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (kind === "skill" ? entry.isDirectory() : entry.isFile()))
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

let previous = { skill: [], command: [] }
try {
  previous = JSON.parse(readFileSync(manifest, "utf8"))
  if (!previous || kinds.some((kind) => !Array.isArray(previous[kind]) || !previous[kind].every(validName))) {
    throw new Error("invalid seed manifest")
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error
}

const current = Object.fromEntries(kinds.map((kind) => [kind, names(path.join("seed", kind), kind)]))
for (const kind of kinds) {
  const key = (name) => (process.platform === "win32" ? name.toLowerCase() : name)
  const keep = new Set(current[kind].map(key))
  for (const name of previous[kind]) {
    if (!keep.has(key(name))) rmSync(path.join(home, kind, name), { recursive: true, force: true })
  }
}
mkdirSync(home, { recursive: true })
const temporary = `${manifest}.${process.pid}.tmp`
writeFileSync(temporary, JSON.stringify(current, null, 2) + "\n")
renameSync(temporary, manifest)
