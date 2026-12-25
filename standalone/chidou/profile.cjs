// Only this main-process adapter knows RedSpace's profile layout or SQLite schema.
const { DatabaseSync } = require("node:sqlite")
const { statSync, openSync, readSync, closeSync } = require("node:fs")
const { join } = require("node:path")
const { homedir } = require("node:os")

const folders = { desktop: ".redspace", source: ".redcode" }
const count = n => Number.isSafeInteger(n) && n >= 0
const lessons = ["hug", "look", "joke"]
const guest = { source: "guest", status: "ready", recent: [] }

const activities = ["coding", "searching", "chat"]
const keepsakes = ["bell", "picnic", "pinwheel", "lights", "swing", "steps"]
const subjects = ["hello", "bookmark", "bottle", "star", "draft", "secret", ...keepsakes]

// Copy scalar display fields only. Never send arbitrary strings or pending mail to the renderer.
function receipt(s) {
  if (!activities.includes(s?.activity) || typeof s.recovered !== "boolean" ||
      !count(s.output) || !count(s.tools)) return
  const result = { activity: s.activity, recovered: s.recovered, output: s.output, tools: s.tools }
  for (const key of ["context", "total", "limit"])
    if (count(s[key]) && (key !== "limit" || s[key] > 0)) result[key] = s[key]
  if (Number.isFinite(s.tps) && s.tps >= 0) result.tps = s.tps
  if (Number.isFinite(s.hit) && s.hit >= 0 && s.hit <= 100) result.hit = s.hit
  return result
}

function archive(value) {
  const { word, born, star, post, night, bond } = value
  if (!activities.includes(word) || ![null,"cross","dot"].includes(star)) return
  const letters = []
  const cards = []
  if (Array.isArray(post?.album) && post.album.length <= 36 && count(post.sent) && post.sent <= bond) {
    for (const l of post.album) {
      if (!subjects.includes(l?.subject) || !lessons.includes(l.tone) ||
          !count(l.bond) || l.bond < 8 || l.bond > post.sent) continue
      const stamp = receipt(l.stamp)
      letters.push({ subject: l.subject, tone: l.tone, bond: l.bond, ...(stamp && { stamp }) })
    }
  }
  if (Array.isArray(night?.album) && night.album.length <= 12) {
    for (const c of night.album) {
      if (!["lamp", "quilt", "sea"].includes(c?.wish)) continue
      if (c.via === undefined) cards.push({ wish: c.wish })
      else if (activities.includes(c.via)) cards.push({ wish: c.wish, via: c.via })
    }
  }
  const placed = Array.isArray(post?.placed) && post.placed.length <= keepsakes.length ?
    keepsakes.filter(id => post.placed.includes(id) && letters.some(l => l.subject === id)) : []
  const last = receipt(value.last)
  return { word, born, star, letters, cards, placed, ...(last && { last }) }
}

function project(source, value) {
  if (!value || value.version !== 2) return { source, status: "unsupported" }
  const { adopted, paused, born, warmth, bond, recent, revision } = value
  if (![adopted, born, warmth, bond, revision].every(count) || typeof paused !== "boolean" ||
      warmth > 12000 || Boolean(born) !== (warmth === 12000) ||
      !Array.isArray(recent) || recent.length > 5 || !recent.every(x => lessons.includes(x))) {
    return { source, status: "damaged" }
  }
  if (paused) return { source, status: "paused" }
  if (!born) return { source, status: "egg", warmth }
  const book = archive(value)
  return { source, status: "ready", adopted, bond, recent, ...(book && { archive: book }),
    ...(value.detached === true && { detached: true }) }
}

function load(file, source) {
  // The v2 store uses rollback journals. Do not create SQLite shared-memory
  // sidecars for profiles migrated to WAL, or use immutable on a live database.
  const fd = openSync(file, "r")
  const header = Buffer.alloc(20)
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length)
      return { source, status: "damaged" }
    if (header[18] === 2 || header[19] === 2) return { source, status: "unsupported" }
  } finally {
    closeSync(fd)
  }
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=35")
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='baby'").get())
      return { source, status: "unsupported" }
    const row = db.prepare(
      "SELECT CASE WHEN length(CAST(state AS BLOB)) <= 262144 THEN state END AS snapshot FROM baby WHERE id=1",
    ).get()
    if (!row) return { source, status: "empty" }
    if (typeof row.snapshot !== "string") return { source, status: "damaged" }
    return project(source, JSON.parse(row.snapshot))
  } finally {
    db.close()
  }
}

function createReader(home = homedir()) {
  let cache
  function read(source, refresh = false) {
    if (source === "guest") return { ...guest }
    if (source === "auto") {
      const installed = read("desktop", refresh)
      if (installed.status !== "missing") return installed
      const dev = read("source", refresh)
      return dev.status === "missing" ? { ...guest } : dev
    }
    if (typeof source !== "string" || !Object.hasOwn(folders, source))
      return { source: "unknown", status: "unsupported" }
    const file = join(home, folders[source], "state", "token-baby.sqlite")
    try {
      const st = statSync(file, { bigint: true })
      if (!st.isFile()) return { source, status: "damaged" }
      const key = [source, st.ino, st.size, st.mtimeNs, st.ctimeNs].join("/")
      if (!refresh && cache?.key === key) return cache.view
      const view = load(file, source)
      cache = { key, view }
      return view
    } catch (error) {
      cache = undefined
      if (error.code === "ENOENT") return { source, status: "missing" }
      if (error.errcode === 5 || error.errcode === 6) return { source, status: "busy" }
      if (error instanceof SyntaxError || error.errcode === 11 || error.errcode === 26)
        return { source, status: "damaged" }
      return { source, status: "unavailable" }
    }
  }
  return read
}

module.exports = { createReader }
