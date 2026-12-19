// Keep only the current document's errors, never request/response bodies or headers.
const pages = new WeakMap()
const MAX_ERRORS = 12
const MAX_BASELINE = 120_000

export function safeUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === "file:") return "file://" + url.pathname
    if (url.protocol === "about:") return "about:" + url.pathname
    return url.origin === "null" ? url.protocol : url.origin + url.pathname
  } catch {
    return "[invalid URL]"
  }
}

function clean(value, limit = 200) {
  return String(value)
    .slice(0, 4096)
    .replace(/(?:https?|wss?|file):\/\/[^\s<>"']+/gi, safeUrl)
    .replace(/(?:data|blob):[^\s<>"']+/gi, "[URL]")
    .replace(/\?[^\s<>"']+/g, "?…")
    .replace(
      /\b(?:authorization|cookie|(?:access|refresh|id)?[_-]?token|(?:x-)?api[_-]?key|password|passwd|secret|sessionid|body|payload)["']?\s*[:=].*/gi,
      "[redacted]",
    )
    .replace(/\b(?:basic|bearer)\s+\S+|[\w-]{32,}/gi, "[redacted]")
    .slice(0, limit)
}

export function trackPage(page) {
  const state = { errors: [], requests: new WeakSet() }
  pages.set(page, state)
  function add(entry) {
    if (state.errors.length === MAX_ERRORS) state.errors.shift()
    state.errors.push(entry)
  }
  // The main document response can precede framenavigated. Preserve that
  // failure while clearing unrelated errors, including on history transitions.
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return
    state.baseline = undefined
    state.errors.length = 0
    if (state.documentError?.url === safeUrl(frame.url()).slice(0, 240)) add(state.documentError)
    state.documentError = undefined
  })
  page.on("pageerror", (error) => add({ type: "pageerror", message: clean(error.message) }))
  page.on("console", (msg) => {
    if (msg.type() !== "error") return
    const location = msg.location()
    add({
      type: "console",
      message: clean(msg.text()),
      ...(location.url && { url: safeUrl(location.url).slice(0, 240), line: location.lineNumber + 1 }),
    })
  })
  page.on("request", (req) => state.requests.add(req))
  page.on("requestfailed", (req) => {
    if (!state.requests.has(req)) return
    add({ type: "requestfailed", url: safeUrl(req.url()).slice(0, 240), message: clean(req.failure()?.errorText) })
  })
  page.on("response", (res) => {
    if (res.status() < 400 || !state.requests.has(res.request())) return
    const entry = { type: "http", status: res.status(), url: safeUrl(res.url()).slice(0, 240) }
    add(entry)
    if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) state.documentError = entry
  })
}

// The browser is shared by the workspace. A new reader must start with a full
// snapshot and no old diagnostics, including requests still in flight.
export function resetObservation(page) {
  const state = pages.get(page)
  if (!state) return
  state.baseline = undefined
  state.errors.length = 0
  state.requests = new WeakSet()
  state.documentError = undefined
}

export function invalidate(page) {
  const state = pages.get(page)
  if (state) state.baseline = undefined
}

// Keep the owning ARIA node with property-only edits (for example, /url)
// so the model can associate the new value with a current ref.
function splice(before, after, start, end, next) {
  const property = /^\s*- \/\w+:/
  while (
    start > 0 &&
    before[start - 1] === after[start - 1] &&
    (property.test(before[start] ?? "") || property.test(after[start] ?? ""))
  ) {
    start--
  }
  return [
    "@@ -" + (start + 1) + "," + (end - start) + " +" + (start + 1) + "," + (next - start) + " @@",
    ...before.slice(start, end).map((line) => "- " + line),
    ...after.slice(start, next).map((line) => "+ " + line),
  ].join("\n")
}

// Compare literal lines, including refs. Try independent aligned edits before
// re-sending a large unchanged middle. Keep the linear splice for insertions,
// removals, or small gaps where splitting would cost more.
function difference(previous, snapshot) {
  if (previous === snapshot) return ""
  const before = previous.split("\n")
  const after = snapshot.split("\n")
  let start = 0
  let end = before.length
  let next = after.length
  while (start < end && before[start] === after[start]) start++
  while (end > start && next > start && before[end - 1] === after[next - 1]) {
    end--
    next--
  }
  const span = splice(before, after, start, end, next)
  if (end !== next) return span

  const hunks = []
  for (let i = start; i < end;) {
    if (before[i] === after[i]) {
      i++
      continue
    }
    const first = i++
    while (i < end && before[i] !== after[i]) i++
    hunks.push(splice(before, after, first, i, i))
  }
  if (hunks.length < 2) return span
  const split = hunks.join("\n")
  return split.length < span.length ? split : span
}

export async function observe(page, step) {
  const state = pages.get(page)
  const selector = step.selector ?? "body"
  const limit = step.maxChars ?? MAX_BASELINE
  const previous = state.baseline
  const snapshot = await page.locator(selector).ariaSnapshot({ mode: "ai" })
  const title = await page.title()
  const result = { action: "observe", title, url: safeUrl(page.url()) }
  if (step.diagnostics) result.diagnostics = state.errors.slice()
  const stable = state.baseline === previous
  state.baseline = undefined
  if (snapshot.length > limit) {
    return {
      ...result,
      snapshot:
        snapshot.slice(0, limit) + "\n[truncated " + (snapshot.length - limit) + " chars — use selector to narrow]",
    }
  }
  if (snapshot.length <= MAX_BASELINE && stable) {
    state.baseline = { selector, snapshot }
    if (step.incremental && previous?.selector === selector) {
      const diff = difference(previous.snapshot, snapshot)
      if (!diff || diff.length < snapshot.length) return { ...result, diff }
    }
  }
  return { ...result, snapshot }
}

// No AI snapshot here: leave refs intact, and never include form values in an
// unsolicited failure report. Try the target's parent before the page controls.
export async function failure(page, step, error) {
  const result = { action: step.action, error: clean(String(error?.message ?? error).split("\n", 1)[0], 300) }
  if (!page) return result
  result.url = safeUrl(page.url()).slice(0, 240)
  result.diagnostics = pages.get(page)?.errors.slice(-4)
  if (page.isClosed()) return result
  try {
    const target = step.selector && page.locator(step.selector).first().locator("..")
    const snapshot =
      (target && (await target.ariaSnapshot({ timeout: 150 }).catch(() => ""))) ||
      (await page.locator("body").ariaSnapshot({ timeout: 250 }))
    result.nearby = snapshot
      .split("\n", 150)
      .filter((line) => /^\s*- (?:button|heading|link|tab|menuitem|alert)\b/.test(line))
      .slice(0, 12)
      .map((line) => clean(line, 120))
      .join("\n")
      .slice(0, 1000)
  } catch {} // A closed/transitioning page must not hide the original failure.
  return result
}
