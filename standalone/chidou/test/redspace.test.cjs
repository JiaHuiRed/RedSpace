// Exercise RedSpace's actual store when this project is inside its checkout.
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const { registerHooks } = require("node:module")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { pathToFileURL } = require("node:url")
const { createReader } = require("../profile.cjs")
const source = join(__dirname, "../../../packages/ui/src/pet/token-baby-store.ts")

test("RedSpace can settle, teach, pause and re-adopt while the yard stays read-only", {
  skip: !fs.existsSync(source),
}, t => {
  // RedSpace resolves extensionless TS imports with Bun. Scope the Node equivalent to this module.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === pathToFileURL(source).href && specifier === "./token-baby")
        return nextResolve("./token-baby.ts", context)
      return nextResolve(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const { babyStore } = require(source)
  const home = fs.mkdtempSync(join(tmpdir(), "chidou-contract-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = join(home, ".redspace/state")
  const file = join(dir, "token-baby.sqlite")
  const store = babyStore(dir)
  const read = createReader(home)
  let clock = Date.now() - 60_000

  function display() {
    const before = fs.readFileSync(file)
    const result = read("desktop", true)
    assert.deepEqual(fs.readFileSync(file), before)
    assert.deepEqual(fs.readdirSync(dir), ["token-baby.sqlite"])
    return result
  }
  function teach(command) {
    store.change({ command, revision: store.read()?.revision ?? 0 }, ++clock)
    return display()
  }
  const turn = { output: 4000, activity: "coding", report:{ output:4000, tools:2, hit:99.2 }, failed: false, recovered: false }
  assert.equal(teach("adopt").status, "egg")
  const adopted = store.read().adopted
  for (let i = 0; i < 14; i++) {
    const started = ++clock
    store.settle("msg-" + i, started, turn, ++clock)
    assert.equal(display().status, i < 2 ? "egg" : "ready")
  }
  assert.equal(display().bond, 11)
  const away = teach("detach")
  assert.equal(away.detached,true)
  assert.equal(away.bond,11)
  assert.deepEqual(away.archive.letters,[])
  assert.equal(away.archive.last.hit,99.2)
  const opened = teach("open")
  assert.equal(opened.archive.letters[0].stamp.tools,2)
  assert.deepEqual(teach("sea").archive.cards,[])
  assert.deepEqual(teach("morning").archive.cards,[{wish:"sea"}])
  assert.deepEqual(teach("hug").recent, ["hug"])
  assert.equal(teach("pause").status, "paused")
  assert.equal(teach("resume").adopted, adopted)
  assert.equal(teach("attach").detached,undefined)
  assert.equal(teach("release").status, "empty")
  assert.equal(teach("adopt").status, "egg")
  assert.notEqual(store.read().adopted, adopted)
})
