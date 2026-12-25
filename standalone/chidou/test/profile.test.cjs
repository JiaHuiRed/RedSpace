const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { DatabaseSync } = require("node:sqlite")
const { createReader } = require("../profile.cjs")

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), "chidou-test-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const read = createReader(home)
  function install(name = "redspace") {
    const dir = join(home, "." + name, "state")
    fs.mkdirSync(dir, {recursive: true})
    const file = join(dir, "token-baby.sqlite")
    const db = new DatabaseSync(file)
    db.exec("CREATE TABLE baby(id INTEGER PRIMARY KEY, state TEXT NOT NULL, cutoff INTEGER DEFAULT 0)")
    const save = value => db.prepare("INSERT OR REPLACE INTO baby(id,state) VALUES(1,?)").run(JSON.stringify(value))
    return { file, dir, save, db }
  }
  return { read, install, home }
}
const live = { version: 2, revision: 21, adopted: 12, born: 18, paused: false, warmth: 12000,
  bond: 8, recent: ["look", "joke"], last: { tools: 9 }, post: { inbox: { subject: "secret" } } }

test("no creation, allowlisted profiles, guest isolation, no mailbox projection or writes", t => {
  const { read, install, home } = fixture(t)
  assert.equal(read("auto").source, "guest")
  assert.equal(read("desktop").status, "missing")
  assert.equal(read("../other").status, "unsupported")
  assert.deepEqual(fs.readdirSync(home), [])
  const dev = install("redcode")
  dev.save({ ...live, bond: 11 })
  dev.db.close()
  assert.equal(read("auto").source, "source")
  const { db, save, file, dir } = install()
  assert.equal(read("desktop").status, "empty")
  save(live)
  db.close()
  const bytes = fs.readFileSync(file)
  const stat = fs.statSync(file)
  fs.chmodSync(file, 0o444)
  try {
    for (const force of [false, true]) assert.deepEqual(read("auto", force),
      { status: "ready", source: "desktop", adopted: 12, recent: live.recent, bond: 8 })
    assert.equal(read("source").bond, 11)
    assert.equal(read("guest").bond, undefined)
    assert.deepEqual(fs.readdirSync(dir), ["token-baby.sqlite"])
    assert.deepEqual(fs.readFileSync(file), bytes)
    assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs)
  } finally {
    fs.chmodSync(file, 0o600)
  }
})

test("distinguishes egg, pause, malformed and future records; re-adoption refreshes", t => {
  const { read, install } = fixture(t)
  const { db, save } = install()
  try {
    for (const [delta, status] of [[{born:0, warmth:822}, "egg"], [{paused:true}, "paused"],
      [{recent:["mystery"]},"damaged"], [{version:3},"unsupported"], [{bond:-1},"damaged"],
      [{last:"x".repeat(270000)},"damaged"]]) {
      save({ ...live, ...delta })
      assert.equal(read("desktop", true).status, status)
    }
    save({ ...live, adopted: 104 })
    assert.equal(read("desktop", true).adopted, 104)
    db.exec("DELETE FROM baby")
    assert.equal(read("desktop", true).status, "empty")
  } finally { db.close() }
})

test("exclusive locks and broken files do not start a substitute save", t => {
  const { read, install } = fixture(t)
  const { db, save, file } = install()
  save(live)
  try {
    db.exec("BEGIN EXCLUSIVE")
    assert.equal(read("desktop", true).status, "busy")
    db.exec("ROLLBACK")
    assert.equal(read("desktop").status, "ready")
  } finally { db.close() }
  fs.writeFileSync(file, "bad")
  assert.equal(read("desktop").status, "damaged")
  assert.equal(fs.readFileSync(file, "utf8"), "bad")
})

test("declines WAL databases without leaving sidecar files", t => {
  const { read, install } = fixture(t)
  const { db, dir, save } = install()
  db.exec("PRAGMA journal_mode=WAL")
  save(live)
  db.close()
  const names = fs.readdirSync(dir)
  assert.equal(read("desktop").status, "unsupported")
  assert.deepEqual(fs.readdirSync(dir), names)
})

test("only validated display fields from opened albums and placed keepsakes are projected", t => {
  const { read, install } = fixture(t)
  const { db, save } = install()
  const stamp = { output: 124, tools: 3, recovered:false, activity:"chat", hit:0, tps:9, prompt:"private" }
  const letter = { subject:"bell", tone:"look", bond:8, stamp, custom:"private" }
  const record = { ...live, word:"coding", star:"dot", detached:true, last:stamp,
    post:{ sent:8, album:[letter,{...letter, subject:"private"}], placed:["bell","steps","private"],
      inbox:{...letter,subject:"star"} },
    night:{waiting:{wish:"quilt"}, album:[{wish:"sea",via:"chat",body:"private"},{wish:"lamp",via:"private"}]} }
  save(record)
  const view = read("desktop",true)
  assert.equal(view.detached,true)
  assert.deepEqual(view.archive.placed,["bell"])
  assert.deepEqual(view.archive.cards,[{wish:"sea",via:"chat"}])
  assert.deepEqual(view.archive.letters.map(l=>l.subject),["bell"])
  assert.equal(view.archive.last.hit,0)
  assert.ok(!JSON.stringify(view).includes("private"))
  const archive = require("../archive.js")
  const items = archive.pages(view)
  assert.ok(items.some(e=>e.title.includes("回车键门铃")))
  assert.ok(items.some(e=>e.title.includes("晚安")))
  assert.equal(archive.keepsake("bell",view.archive,false),"哒哒！")
  save({...record,paused:true})
  db.close()
  assert.deepEqual(read("desktop",true),{source:"desktop",status:"paused"})
})
