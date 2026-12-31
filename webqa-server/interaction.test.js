import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { readFile, unlink } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

async function fixture(t, idle = 0) {
  const site = createServer((req, res) => {
    if (req.url.startsWith("/broken")) return req.socket.destroy()
    if (req.url.startsWith("/api")) return res.writeHead(403).end("private-body")
    res.setHeader("Content-Type", "text/html")
    if (req.url.startsWith("/preferences")) {
      const links = Array.from({ length: 48 }, (_, i) => '<li><a href="/option/' + i + '">Option ' + i + "</a></li>")
      res.end(
        '<title>Preferences</title><button onclick="this.textContent=\'Saved\';' +
          'document.querySelector(\'#review\').setAttribute(\'href\', \'/updated\')">Save</button>' +
          "<ul>" + links.join("") + '</ul><a id="review" href="/before">Review</a>',
      )
      return
    }
    res.end(
      '<title>WebQA</title><h1>Test</h1><input value="private-form">' +
        '<button id="a" onclick="this.textContent=\'Saved\'">Save</button>' +
        "<button>Unchanged</button>".repeat(15),
    )
  })
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve))
  t.after(() => site.close())
  const url = "http://127.0.0.1:" + site.address().port
  const client = new Client({ name: "webqa-test", version: "1" })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./index.js", import.meta.url))],
      env: { ...process.env, WEBQA_IDLE_CLOSE_MS: String(idle) },
    }),
  )
  t.after(() => client.close())
  async function run(steps, vision = false, scope = "reader-a", options) {
    const result = await client.callTool({
      name: steps ? "webqa_interact" : "webqa_screenshot",
      arguments: steps ? { steps } : { url, waitUntil: "load" },
      _meta: { "redspace/webqaVision": vision, ...(scope && { "redspace/webqaScope": scope }) },
    }, undefined, options)
    if (result.isError) assert.match(result.content[0].text, /eval timed out/)
    const data = JSON.parse(result.content[0].text)
    for (const item of steps ? data : [data]) if (item.path) t.after(() => unlink(item.path))
    return { data, isError: result.isError, images: result.content.slice(1), textBytes: Buffer.byteLength(result.content[0].text) }
  }
  const go = { action: "goto", url: url + "/?token=private-query#private-fragment", waitUntil: "load" }
  const steps = async (...actions) => (await run(actions)).data
  return { steps, run, go }
}

const observe = { action: "observe" }
const delta = { ...observe, incremental: true }
const errors = { ...observe, diagnostics: true }
const close = { action: "close" }
const shot = { action: "screenshot" }

const waitForChoice = {
  action: "eval",
  expr: `new Promise(resolve => {
    document.body.innerHTML = '<button id="cancel">Keep draft</button>'
    document.querySelector('#cancel').onclick = () => {
      document.title = 'Draft kept'
      resolve(true)
    }
  })`,
}

test("real MCP: eval waiting for a page decision returns earlier results and leaves the page available", async (t) => {
  const { steps, run, go } = await fixture(t)
  await steps(go)
  const { data, isError } = await run(
    [{ action: "click", selector: "#a" }, { ...waitForChoice, ms: 120 }, close],
    false, "reader-a", { timeout: 3000 },
  )
  assert.equal(isError, true)
  assert.equal(data.length, 2)
  assert.equal(data[0].ok, true)
  assert.equal(data[1].action, "eval")
  assert.match(data[1].error, /timed out.*observe/i)
  assert.match(data[1].nearby, /Keep draft/)
  assert.match((await steps(observe))[0].snapshot, /Keep draft/)
  const result = await steps({ action: "click", selector: "#cancel" }, observe)
  assert.equal(result[1].title, "Draft kept")
})

test("real MCP: cancelling a pending eval frees the queue without running cancelled steps", async (t) => {
  const { steps, run, go } = await fixture(t)
  await steps(go)
  const pending = run([waitForChoice, close], false, "reader-a", { timeout: 600 })
  const queued = run([close], false, "reader-a", { timeout: 150 })
  await Promise.all([pending, queued].map((call) => assert.rejects(call, /timed out/i)))
  const { data } = await run([observe], false, "reader-a", { timeout: 3000 })
  assert.match(data[0].snapshot, /Keep draft/)
})

test("real MCP: document errors, redaction, bounded failure scene, isolated tabs and batch stop", async (t) => {
  const { steps, go } = await fixture(t)
  const events = { action: "eval" }
  events.expr =
    "(async () => { console.error('bad https://usr:private-pass@localhost/path?key=private-url token=private-key'); " +
    "setTimeout(() => { throw new Error('page failed') }, 0); " +
    "await Promise.allSettled([fetch('/api?key=private-api',{method:'POST',body:'private-post'}),fetch('/broken?secret=private-req')]) })()"
  const first = await steps(go, events, { action: "wait", ms: 100 }, errors)
  const diagnostics = first.at(-1).diagnostics
  for (const type of ["console", "pageerror", "requestfailed", "http"]) {
    assert.ok(
      diagnostics.some((item) => item.type === type),
      JSON.stringify(diagnostics),
    )
  }
  assert.equal(diagnostics.find((item) => item.type === "http").status, 403)
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-/)
  assert.doesNotMatch(first[0].url, /private-/)
  const failure = await steps(
    { action: "eval", expr: "console.error('Save failed')" },
    { action: "waitFor", selector: "#missing", ms: 60 },
    close,
  )
  assert.equal(failure.length, 2)
  assert.match(failure[1].error, /Timeout/)
  assert.match(failure[1].nearby, /Save/)
  assert.match(JSON.stringify(failure[1].diagnostics), /Save failed/)
  assert.doesNotMatch(JSON.stringify(failure), /private-/)
  assert.deepEqual((await steps({ action: "tab", tabMode: "new" }, errors)).at(-1).diagnostics, [])
  const again = await steps(
    { action: "tab", tabMode: "switch", index: 0 },
    { action: "eval", expr: "for(let i=0;i<20;i++) console.error('item '+i)" },
    errors,
    go,
    errors,
  )
  assert.equal(again[2].diagnostics.length, 12)
  assert.deepEqual(again[4].diagnostics, [])
  const [, denied] = await steps({ ...go, url: new URL("/api?key=private-api", go.url).href }, errors)
  assert.ok(denied.diagnostics.some((item) => item.status === 403))
  assert.doesNotMatch(JSON.stringify(denied.diagnostics), /private-/)
})

test("real MCP: incremental ARIA refs, baseline resets, and compact distant edits", async (t) => {
  const { steps, run, go } = await fixture(t)
  const [, base, same] = await steps(go, observe, delta)
  assert.equal(same.diff, "")
  assert.ok(!("diagnostics" in base))
  const selector = (tree) => "aria-ref=" + tree.match(/button "Save(?:d)?" .*?\[ref=([^\]]+)\]/)[1]
  const [, changed] = await steps({ action: "click", selector: selector(base.snapshot) }, delta)
  assert.match(changed.diff, /\+ .*Saved/)
  assert.ok(changed.diff.length < base.snapshot.length)
  assert.equal(
    (
      await steps({
        action: "click",
        selector: selector(changed.diff.split("\n").find((line) => line.startsWith("+ ") && line.includes("Saved"))),
      })
    )[0].ok,
    true,
  )
  const next = await steps(
    go,
    delta,
    { action: "tab", tabMode: "new" },
    { action: "tab", tabMode: "switch", index: 0 },
    delta,
    { ...delta, selector: "#a" },
    { ...delta, maxChars: 10 },
    delta,
  )
  for (const i of [1, 4, 5, 6, 7]) assert.ok(next[i].snapshot, JSON.stringify(next[i]))
  assert.match(next[6].snapshot, /truncated/)
  t.diagnostic("Full snapshot " + base.snapshot.length + " chars, delta " + changed.diff.length + " chars")

  // A real navigation starts an independent baseline without starting another browser.
  const [, preferences] = await steps({ ...go, url: new URL("/preferences", go.url).href }, observe)
  const selectorFor = (name, tree) =>
    "aria-ref=" + tree.split("\n").find((line) => line.includes(name)).match(/\[ref=([^\]]+)\]/)[1]
  await steps({ action: "click", selector: selectorFor('button "Save"', preferences.snapshot) })
  const { data: [disjoint], textBytes } = await run([delta])
  t.diagnostic("Incremental MCP observation: " + textBytes + " UTF-8 bytes")
  assert.equal(disjoint.snapshot, undefined)
  assert.equal(disjoint.diff.match(/^@@/gm).length, 2)
  assert.match(disjoint.diff, /\+ .*button "Saved" .*?\[ref=/)
  assert.match(disjoint.diff, /\+ .*link "Review" .*?\[ref=/)
  assert.match(disjoint.diff, /\+ .*\/url: \/updated/)
  assert.doesNotMatch(disjoint.diff, /Option \d+/)
  const [full] = await steps({ ...delta, incremental: false })
  assert.match(full.snapshot, /Option 24/)
  assert.match(full.snapshot, /\/url: \/updated/)
  const additions = disjoint.diff.split("\n").filter((line) => line.startsWith("+ ")).join("\n")
  const [, moved] = await steps({ action: "click", selector: selectorFor('link "Review"', additions) }, delta)
  assert.match(moved.url, /\/updated$/)
  assert.ok(moved.snapshot)
})

test("real MCP: switching readers or losing delivery resets diagnostics and the diff baseline", async (t) => {
  const { run, go } = await fixture(t)
  const { data } = await run([go, { action: "eval", expr: "console.error('first reader')" }, errors])
  assert.match(JSON.stringify(data.at(-1).diagnostics), /first reader/)
  const read = async (scope) => (await run([{ ...delta, diagnostics: true }], false, scope)).data[0]
  assert.equal((await read("reader-a")).diff, "")
  for (const scope of ["reader-b", "reader-a", "after-truncation", "", ""]) {
    const item = await read(scope)
    assert.ok(item.snapshot)
    assert.deepEqual(item.diagnostics, [])
  }
})

test("real MCP: explicit screenshot bytes match paths; non-vision and excess screenshots are path-only", async (t) => {
  const { run, go } = await fixture(t)
  const single = await run(undefined, true)
  const batch = await run([go, shot, { ...shot, selector: "#a" }, shot], true)
  const plain = await run([shot])
  assert.equal(plain.images.length, 0)
  assert.equal(batch.images.length, 2)
  assert.equal(batch.data[3].inline, false)
  for (const [result, image] of [
    [single.data, single.images[0]],
    [batch.data[1], batch.images[0]],
    [batch.data[2], batch.images[1]],
  ]) {
    assert.equal(image.type, "image")
    assert.equal(image.mimeType, "image/png")
    assert.deepEqual(Buffer.from(image.data, "base64"), await readFile(result.path))
  }
})

test("real MCP: idle timeout excludes active work, allows close, restart and newpage", async (t) => {
  const { steps, go, run } = await fixture(t, 450)
  await steps(go)
  const active = await steps({ action: "wait", ms: 680 }, observe)
  assert.equal(active.at(-1).title, "WebQA", JSON.stringify(active))
  await run(undefined)
  assert.equal((await steps(observe))[0].title, "WebQA")
  await delay(730)
  assert.match((await steps(observe))[0].error, /no page open/)
  assert.equal((await steps(close))[0].ok, true)
  assert.equal((await steps({ action: "newpage" }, go, observe, close))[2].title, "WebQA")
  assert.equal((await steps(go, { action: "reload", waitUntil: "load" }, observe))[2].title, "WebQA")
})
