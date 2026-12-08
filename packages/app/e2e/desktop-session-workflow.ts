// GUI V2 session workflow -- shared CDP driver for the real Electron dev window
// and a packaged exe.
//
// The caller (a temp orchestrator under .redcode/temp/gui-v2-workflow-*) owns
// process launch, isolated home/database/profile and the loopback model. This
// driver only attaches to the already-visible V2 window and drives the product
// UI against the real sidecar, SQLite, tools and session APIs:
//
//   1. read       -- model emits a read tool_call on a non-secret fixture note,
//                    the scoped permission config asks, the UI allows once,
//                    the real read tool runs, and the model returns Markdown
//                    with a fenced code block.
//   2. question   -- model emits the question tool, the UI picks an option and
//                    replies, and the model's continuation proves the answer.
//   3. edit       -- model emits a write tool_call on notes/workflow-edit.txt,
//                    the UI allows once, the real write tool creates the file,
//                    then the V2 project panel opens the edited file (and the
//                    same read-note fixture) and shows its real content.
//   4. reject     -- a second read ask: the driver leaves and re-enters the
//                    waiting session, verifies the pending request is restored,
//                    rejects it, and verifies the tool error continuation.
//   5. stop       -- a deliberately slow model stream is aborted from the V2
//                    stop control; the driver waits for the real sidecar status
//                    to become idle, checks a typed draft survived, and sends a
//                    follow-up in the same session to prove it can continue.
//
// Acceptance is UI-driven: no synthetic SSE is injected and no database row is
// fabricated. SQLite is opened read-only only to count persisted roles/tool
// states. Nothing printed contains headers, credentials, prompt text or
// assistant text; the result is booleans, operation counts and durations.
//
// Usage (Node 24, any cwd):
//   node desktop-session-workflow.ts <cdpPort> <sidecarPort> <testHome> \
//     <fixtureProject> <mockPort> [dbPath] [--result <file>] [--skip-reject]
//   node desktop-session-workflow.ts 0 <sidecarPort> <testHome> <fixtureProject> \
//     <mockPort> [dbPath] --url <pageUrl> [--closed-proxy <port>] [...]
// The --url form launches headless Chromium with the desktop preload bridge and
// drives the same workflow; it never starts Electron or a visible window.
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { chromium, type Locator, type Page } from "@playwright/test"
import { checkSessionWorkbench } from "./utils/v2-workbench-check.ts"

type Options = {
  cdpPort: number
  sidecarPort: number
  home: string
  fixtureRoot: string
  mockPort: number
  dbPath: string
  resultPath?: string
  screenshotPath?: string
  skipReject: boolean
  pageUrl?: string
  closedProxyPort?: number
}

type MockState = {
  nonce: string
  port: number
  conversationCount: number
  titleCount: number
  unexpectedCount: number
  scripts: Record<
    string,
    { started: number; toolCall: number; final: number; aborted?: number; completed?: number }
  >
}

type Binding = {
  origin: string
  username: string
  password: string
  projectID: string
  directory: string
}

type DbSnapshot = {
  roles: string[]
  tools: Array<{ tool: string; status: string }>
}

function usage(): never {
  throw Error(
    "Usage: node desktop-session-workflow.ts <cdpPort> <sidecarPort> <testHome> <fixtureProject> <mockPort> [dbPath] [--result <file>] [--screenshot <file>] [--skip-reject] [--url <pageUrl>] [--closed-proxy <port>]",
  )
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = []
  let resultPath: string | undefined
  let screenshotPath: string | undefined
  let skipReject = false
  let pageUrl: string | undefined
  let closedProxyPort: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--skip-reject") skipReject = true
    else if (arg === "--url") {
      const value = argv[++i]
      if (!value) usage()
      pageUrl = value
    } else if (arg === "--closed-proxy") {
      const value = argv[++i]
      if (!value) usage()
      closedProxyPort = Number(value)
    } else if (arg === "--result") {
      const value = argv[++i]
      if (!value) usage()
      resultPath = path.resolve(value)
    } else if (arg === "--screenshot") {
      const value = argv[++i]
      if (!value) usage()
      screenshotPath = path.resolve(value)
    } else if (arg.startsWith("--")) usage()
    else positional.push(arg)
  }
  if (positional.length < 5 || positional.length > 6) usage()
  const [cdp, sidecar, home, fixtureRoot, mock, db] = positional
  const cdpPort = Number(cdp)
  const sidecarPort = Number(sidecar)
  const mockPort = Number(mock)
  const validPort = (port: number) => Number.isInteger(port) && port > 0 && port < 65536
  if (!validPort(sidecarPort) || !validPort(mockPort)) usage()
  if (!pageUrl && !validPort(cdpPort)) usage()
  if (closedProxyPort !== undefined && !validPort(closedProxyPort)) usage()
  if (pageUrl && !pageUrl.startsWith("http://127.0.0.1:")) usage()
  if (!home || !fixtureRoot) usage()
  const resolvedHome = realpathSync(home)
  const resolvedFixture = realpathSync(fixtureRoot)
  return {
    cdpPort,
    sidecarPort,
    home: resolvedHome,
    fixtureRoot: resolvedFixture,
    mockPort,
    dbPath: path.resolve(db ?? path.join(resolvedHome, ".redcode", "data", "redcode.db")),
    resultPath,
    screenshotPath,
    skipReject,
    pageUrl,
    closedProxyPort,
  }
}

// Both fixture paths must be real children of the same .redcode/temp/gui-v2-workflow-* run root.
// Delivery checks may place that run root under .redcode/temp/gui-v2-delivery-check.
function validateFixturePaths(options: Options) {
  const repo = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."))
  const scratch = realpathSync(path.join(repo, ".redcode", "temp"))
  const runRootOf = (target: string, label: string) => {
    if (!statSync(target).isDirectory()) throw Error(`${label} is not a directory`)
    const parts = path.relative(scratch, target).split(/[\\/]/).filter(Boolean)
    if (parts[0] === "gui-v2-delivery-check") {
      if (!parts[1] || !/^gui-v2-workflow-/i.test(parts[1])) {
        throw Error(`${label} is not under a gui-v2-workflow-* delivery run root`)
      }
      return parts.slice(0, 2).join(path.sep)
    }
    if (!parts[0] || !/^gui-v2-workflow-[^\\/]+$/i.test(parts[0])) {
      throw Error(`${label} is not under a gui-v2-workflow-* scratch root`)
    }
    return parts[0]
  }
  const homeTop = runRootOf(options.home, "test home")
  const fixtureTop = runRootOf(options.fixtureRoot, "fixture Git root")
  if (homeTop !== fixtureTop) throw Error("Test home and fixture Git root must share one workflow run root")
  if (options.home === options.fixtureRoot) throw Error("Test home and fixture Git root must differ")
  for (const [label, target] of [
    ["test home", options.home],
    ["fixture Git root", options.fixtureRoot],
  ] as const) {
    if (!existsSync(path.join(target, ".git"))) throw Error(`${label} is not an independent Git root`)
  }
  const realDbDir = path.dirname(existsSync(options.dbPath) ? realpathSync(options.dbPath) : options.dbPath)
  const relative = path.relative(scratch, realDbDir)
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Database path escapes the scratch root")
  if (options.dbPath === ":memory:") throw Error("Database verification needs a file database")
}

function fail(label: string): never {
  throw Error(label)
}

function check(label: string, condition: unknown) {
  if (!condition) fail(label)
}

async function waitFor<T>(label: string, timeoutMs: number, read: () => Promise<T | undefined> | T | undefined) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value !== undefined) return value
    } catch {
      // retry until the deadline; the label is the only diagnostic we emit
    }
    await new Promise((done) => setTimeout(done, 150))
  }
  fail(`Timed out waiting for ${label}`)
}

function sleep(ms: number) {
  return new Promise((done) => setTimeout(done, ms))
}

async function mockState(port: number): Promise<MockState> {
  const response = await fetch(`http://127.0.0.1:${port}/__state`)
  if (!response.ok) throw Error("mock state unavailable")
  return (await response.json()) as MockState
}

function authHeader(binding: Binding) {
  return `Basic ${Buffer.from(`${binding.username}:${binding.password}`).toString("base64")}`
}

async function apiGet<T>(binding: Binding, route: string): Promise<T> {
  const response = await fetch(`${binding.origin}${route}`, {
    headers: { authorization: authHeader(binding) },
  })
  if (!response.ok) throw Error(`GET ${route.split("?")[0]} HTTP ${response.status}`)
  return (await response.json()) as T
}

function directoryRoute(route: string, directory: string) {
  return `${route}?directory=${encodeURIComponent(directory)}`
}

async function waitIdle(binding: Binding, directory: string, sessionID: string, timeoutMs: number) {
  return waitFor("session idle", timeoutMs, async () => {
    const statuses = await apiGet<Record<string, { type?: string }>>(
      binding,
      directoryRoute("/session/status", directory),
    )
    const current = statuses[sessionID]
    if (!current || current.type === "idle") return true
    return undefined
  })
}

async function waitBusy(binding: Binding, directory: string, sessionID: string, timeoutMs: number) {
  return waitFor("session busy", timeoutMs, async () => {
    const statuses = await apiGet<Record<string, { type?: string }>>(
      binding,
      directoryRoute("/session/status", directory),
    )
    const current = statuses[sessionID]
    return current?.type === "busy" || current?.type === "retry" ? true : undefined
  })
}

function readDatabase(dbPath: string, sessionID: string): DbSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const messages = db
      .prepare("select id, data from message where session_id = ? order by time_created, id")
      .all(sessionID) as Array<{ id: string; data: string }>
    const rows = messages.map((row) => ({ id: row.id, info: JSON.parse(row.data) as { role: string } }))
    const parts = db
      .prepare("select message_id, data from part where session_id = ? order by time_created, id")
      .all(sessionID) as Array<{ message_id: string; data: string }>
    const tools: Array<{ tool: string; status: string }> = []
    for (const row of parts) {
      const part = JSON.parse(row.data) as {
        type?: string
        tool?: string
        state?: { status?: string }
      }
      if (part.type === "tool" && typeof part.tool === "string") {
        tools.push({ tool: part.tool, status: part.state?.status ?? "unknown" })
      }
    }
    return { roles: rows.map((row) => row.info.role), tools }
  } finally {
    db.close()
  }
}

async function attach(cdpPort: number) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  const windows = browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => {
      if (!URL.canParse(page.url())) return false
      return new URL(page.url()).pathname === "/v2.html"
    })
  if (windows.length !== 1) {
    await browser.close()
    fail(`Expected exactly one V2 window, found ${windows.length}`)
  }
  return { browser, page: windows[0]! }
}

// The compiled desktop renderer expects the preload contract. Headless runs
// supply only the pieces this workflow touches: initialization credentials,
// log directories, the folder picker and attachment writes. The renderer is
// served by the caller; the sidecar is the isolated loopback instance.
async function launchHeadless(options: Options) {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    locale: "en-US",
    ...(options.closedProxyPort
      ? { proxy: { server: `http://127.0.0.1:${options.closedProxyPort}`, bypass: "127.0.0.1,localhost,::1" } }
      : {}),
  })
  await context.addInitScript(
    ({ origin, home }) => {
      const bridge = {
        awaitInitialization: async () => ({ url: origin, username: null, password: null }),
        getLogDirectories: async () => ({
          desktop: `${home}\\.redcode\\desktop-profile\\headless`,
          server: [`${home}\\.redcode\\data\\log`],
        }),
        openDirectoryPicker: async () => "",
        writeAttachment: async () => "",
      }
      const scope = window as Window & { api?: unknown }
      try {
        Object.defineProperty(scope, "api", { value: bridge, configurable: true })
      } catch {
        scope.api = bridge
      }
    },
    { origin: `http://127.0.0.1:${options.sidecarPort}`, home: options.home },
  )
  const page = await context.newPage()
  await page.goto(options.pageUrl!, { waitUntil: "domcontentloaded" })
  return { browser, page }
}

async function readBinding(page: Page, options: Options): Promise<Binding> {
  return page.evaluate(
    async ({ home, directory, port }) => {
      type Bridge = {
        api: {
          awaitInitialization(listener: () => void): Promise<{ url: string; username: string | null; password: string | null }>
          getLogDirectories(): Promise<{ desktop: string }>
        }
      }
      const bridge = (window as unknown as Bridge).api
      const norm = (value: string) => value.replaceAll("\\", "/").toLowerCase()
      const logs = await bridge.getLogDirectories()
      if (!norm(logs.desktop).startsWith(`${norm(home)}/`)) throw Error("Not the supplied test desktop profile")
      const init = await bridge.awaitInitialization(() => {})
      const base = new URL(init.url)
      if (base.hostname !== "127.0.0.1" || base.port !== String(port)) throw Error("Not the supplied test sidecar")
      const headers = {
        Authorization: `Basic ${btoa(`${init.username ?? "redcode"}:${init.password}`)}`,
        "Content-Type": "application/json",
      }
      const endpoint = (route: string) => `${base.origin}${route}?directory=${encodeURIComponent(directory)}`
      const paths = (await fetch(`${base.origin}/path`, { headers }).then((response) => response.json())) as {
        home: string
      }
      if (norm(paths.home) !== norm(home)) throw Error("Not the supplied test backend home")
      const allowed = new Set([norm(directory), norm(home)])
      const projects = (await fetch(`${base.origin}/project`, { headers }).then((response) => response.json())) as Array<{
        id: string
        worktree: string
      }>
      if (
        !Array.isArray(projects) ||
        projects.some((project) => project.id !== "global" && !allowed.has(norm(project.worktree)))
      ) {
        throw Error("The sidecar contains non-fixture projects")
      }
      const current = (await fetch(endpoint("/project/current"), { headers }).then((response) =>
        response.json(),
      )) as { id: string; worktree: string }
      if (!current.id || current.id === "global" || norm(current.worktree) !== norm(directory)) {
        throw Error("Fixture needs its own Git root")
      }
      return {
        origin: base.origin,
        username: init.username ?? "redcode",
        password: init.password ?? "",
        projectID: current.id,
        directory: directory,
      }
    },
    { home: options.home, directory: options.fixtureRoot, port: options.sidecarPort },
  )
}

async function readerReady(page: Page) {
  const reader = page.locator('[data-component="session-reader"]')
  await waitFor("session reader", 60_000, async () => ((await reader.count()) > 0 ? reader : undefined))
  await waitFor("session reader ready", 60_000, async () =>
    (await reader.getAttribute("data-state")) === "ready" ? reader : undefined,
  )
  const draft = page.locator('main textarea[data-slot="draft"]').first()
  await waitFor("draft", 30_000, async () => ((await draft.count()) > 0 ? draft : undefined))
  return { reader, draft }
}

async function hash(page: Page) {
  return page.evaluate(() => location.hash)
}

async function sessionIDOf(page: Page) {
  const match = (await hash(page)).match(/^#(?:code|chat)\/[^/]+\/(ses_[^/]+)$/)
  if (!match) fail("No session ID in location hash")
  return decodeURIComponent(match[1]!)
}

// The V2 home is the real first-send surface: pick the fixture project with
// the same buttons a user uses, then send from the shared main draft. The old
// project wall / new-session button is deliberately not part of this path.
async function openDraft(page: Page, binding: Binding) {
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.evaluate(() => {
    location.hash = "code"
  })
  await waitFor("code home", 30_000, async () => ((await hash(page)) === "#code" ? true : undefined))
  const home = page.locator('[data-component="workbench-home"]')
  await waitFor("workbench home", 60_000, async () => ((await home.count()) > 0 ? home : undefined))

  const trigger = home.locator("[data-home-project]").first()
  await waitFor("home project trigger", 60_000, async () => ((await trigger.count()) > 0 ? trigger : undefined))
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click()
  const project = home
    .locator(`[data-home-project-id=${JSON.stringify(binding.projectID)}]`)
    .first()
  await waitFor("fixture home project", 30_000, async () =>
    (await project.count()) > 0 && (await project.isVisible()) ? project : undefined,
  )
  await project.click()
  // Selecting closes the project menu. The same composer shell then owns the
  // draft; no backend session exists until the first send.
  await waitFor("home project menu closed", 30_000, async () =>
    (await home.locator('[data-home-project][aria-expanded="true"]').count()) === 0 ? true : undefined,
  )
  const draft = page.locator('main textarea[data-slot="draft"]').first()
  await waitFor("home draft", 60_000, async () =>
    (await draft.count()) > 0 && (await draft.isEditable()) ? draft : undefined,
  )
  return draft
}

// The session ID and a ready reader only exist after the first message created it.
async function afterFirstSend(page: Page) {
  await waitFor("session hash", 60_000, async () => {
    const value = await hash(page)
    return /^#code\/[^/]+\/ses_[^/]+$/.test(value) ? value : undefined
  })
  await readerReady(page)
  return sessionIDOf(page)
}

async function assertSessionDirectory(binding: Binding, sessionID: string) {
  const session = await apiGet<{ directory?: string }>(
    binding,
    directoryRoute(`/session/${encodeURIComponent(sessionID)}`, binding.directory),
  )
  if (session.directory !== binding.directory) {
    fail("Home first send did not create the session in the selected fixture project")
  }
}

async function sendPrompt(page: Page, draft: Locator, text: string) {
  await draft.fill(text)
  const send = page.locator('[data-action="send-message"]')
  await waitFor("send action enabled", 15_000, async () => {
    const disabled = await send.isDisabled()
    return disabled ? undefined : send
  })
  const before = await draft.inputValue()
  if (before !== text) fail("Draft did not accept the prompt")
  await send.click()
  await waitFor("draft cleared", 15_000, async () => ((await draft.inputValue()) === "" ? true : undefined))
}

async function waitReaderText(page: Page, marker: string, timeoutMs: number) {
  const reader = page.locator('[data-component="session-reader"]')
  return waitFor(`assistant marker ${marker}`, timeoutMs, async () => {
    const text = await reader.innerText()
    return text.includes(marker) ? text : undefined
  })
}

// The desktop parses assistant Markdown. Correct rendering has no literal
// "###" or "```ts"; success is a real heading, a code element inside the
// markdown-code wrapper, and a copy control that flips to the copied state.
async function markdownCheck(page: Page) {
  const article = page
    .locator('article[data-role="assistant"]')
    .filter({ has: page.locator('[data-component="markdown-code"]') })
    .last()
  await waitFor("rendered markdown answer", 60_000, async () => ((await article.count()) > 0 ? true : undefined))
  const heading = article.locator("h3").filter({ hasText: "夹具读取结果" }).first()
  await waitFor("rendered heading", 30_000, async () => ((await heading.count()) > 0 ? true : undefined))
  const code = article.locator('[data-component="markdown-code"] code').first()
  await waitFor("rendered fenced code", 30_000, async () => {
    if ((await code.count()) === 0) return undefined
    const text = await code.innerText()
    return text.includes("export const fixtureValue = 42") ? true : undefined
  })
  const copy = article.locator('[data-slot="markdown-copy-button"]').first()
  await waitFor("markdown copy control", 30_000, async () => ((await copy.count()) > 0 ? true : undefined))
  await copy.click()
  await waitFor("copied marker", 10_000, async () =>
    (await copy.getAttribute("data-copied")) === "true" ? true : undefined,
  )
  const rendered = article.locator('[data-slot="text"][data-markdown]').last()
  const text = await rendered.innerText()
  return {
    headingVisible: true,
    codeElementVisible: true,
    copyCopied: true,
    rawMarkersAbsent: !text.includes("###") && !text.includes("```ts"),
  }
}

async function permissionCard(page: Page) {
  const card = page.locator('[data-component="session-controls"] [data-slot="permission"]').first()
  await waitFor("permission card", 60_000, async () => ((await card.count()) > 0 ? card : undefined))
  return card
}

async function clickPermission(page: Page, action: "permission-once" | "permission-reject") {
  const button = page.locator(`[data-action="${action}"]`).first()
  await waitFor(`${action} button`, 30_000, async () => ((await button.count()) > 0 ? button : undefined))
  await button.click()
  await waitFor("permission card settled", 30_000, async () =>
    (await page.locator('[data-component="session-controls"] [data-slot="permission"]').count()) === 0
      ? true
      : undefined,
  )
}

async function questionStep(page: Page, draft: Locator, prompt: string, nonce: string) {
  await sendPrompt(page, draft, prompt)
  const card = page.locator('[data-component="session-controls"] [data-slot="question"]').first()
  await waitFor("question card", 60_000, async () => ((await card.count()) > 0 ? card : undefined))
  const option = card.locator('[data-slot="question-option"]').filter({ hasText: "继续" }).first()
  await waitFor("question option", 15_000, async () => ((await option.count()) > 0 ? option : undefined))
  await option.click()
  const reply = page.locator('[data-action="question-reply"]').first()
  await waitFor("question reply", 15_000, async () => ((await reply.count()) > 0 ? reply : undefined))
  await reply.click()
  await waitFor("question card settled", 30_000, async () =>
    (await page.locator('[data-component="session-controls"] [data-slot="question"]').count()) === 0
      ? true
      : undefined,
  )
  return waitFor(`question continuation`, 60_000, async () => {
    const text = await page.locator('[data-component="session-reader"]').innerText()
    return text.includes(`WF_QUESTION_DONE ${nonce} answer=yes`) ? true : undefined
  })
}

async function panelCheck(page: Page, nonce: string, screenshotPath: string | undefined) {
  const toggle = page.locator('[data-action="rail-project"]').first()
  await waitFor("project panel toggle", 30_000, async () => ((await toggle.count()) > 0 ? toggle : undefined))
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click()
  await waitFor("project panel", 30_000, async () =>
    (await page.locator('[data-component="project-panel"]').count()) > 0 ? true : undefined,
  )
  const notes = page.locator('[data-action="project-panel-dir"]').filter({ hasText: "notes" }).first()
  await waitFor("notes folder", 30_000, async () => ((await notes.count()) > 0 ? notes : undefined))
  if ((await notes.getAttribute("aria-expanded")) !== "true") await notes.click()

  async function openFile(name: string, expected: string) {
    const file = page.locator('[data-action="project-panel-file"]').filter({ hasText: name }).first()
    await waitFor(`${name} entry`, 30_000, async () => ((await file.count()) > 0 ? file : undefined))
    await file.click()
    const content = page.locator('[data-slot="file-text"]').first()
    const matched = await waitFor(`${name} content`, 30_000, async () => {
      if ((await content.count()) === 0) return undefined
      const text = await content.innerText()
      return text.includes(expected) ? true : undefined
    })
    return matched === true
  }

  const editVisible = await openFile("workflow-edit.txt", `workflow-edit ${nonce}`)
  // Parent review artifact: the visible window showing the isolated project
  // panel with the file the approved write tool just created.
  let fileScreenshot: string | undefined
  if (screenshotPath) {
    mkdirSync(path.dirname(screenshotPath), { recursive: true })
    await page.screenshot({ path: screenshotPath, fullPage: false })
    fileScreenshot = screenshotPath
  }
  const readVisible = await openFile("workflow-read-note.md", `workflow-marker: ${nonce}`)

  // The workspace changes tab must show the actual new file and its patch.
  const capsule = page.locator('[data-component="reader-capsules"]')
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
  await capsule.locator('[data-tab="review"]').click()
  const change = page.locator('[data-action="project-panel-change"]').filter({ hasText: "workflow-edit.txt" }).first()
  await waitFor("workspace change entry", 30_000, async () => ((await change.count()) > 0 ? change : undefined))
  const changeStatus = await change.getAttribute("data-status")
  await change.click()
  await waitFor("workspace diff", 30_000, async () => {
    const diff = page.locator('[data-slot="diff"]').first()
    if ((await diff.count()) === 0) return undefined
    const text = await diff.innerText()
    return text.includes(`workflow-edit ${nonce}`) ? true : undefined
  })
  let changesScreenshot: string | undefined
  if (screenshotPath) {
    changesScreenshot = screenshotPath.replace(/\.png$/i, "-changes.png")
    await page.screenshot({ path: changesScreenshot, fullPage: false })
  }
  if ((await toggle.getAttribute("aria-pressed")) === "true") await toggle.click()
  await capsule.locator('[data-action="collapse-capsules"]').click()
  return { editVisible, readVisible, changeStatus, changeVisible: true, diffVisible: true, fileScreenshot, changesScreenshot }
}

async function stopStep(
  page: Page,
  options: Options,
  binding: Binding,
  draft: Locator,
  nonce: string,
  runID: string,
) {
  const sessionID = await sessionIDOf(page)
  const before = await mockState(options.mockPort)
  const beforeSlow = before.scripts.slow?.started ?? 0
  await sendPrompt(page, draft, `WF_SLOW ${runID}`)
  await waitFor("slow request reached provider", 30_000, async () => {
    const state = await mockState(options.mockPort)
    return (state.scripts.slow?.started ?? 0) > beforeSlow ? true : undefined
  })
  const stop = page.locator('[data-action="stop-session"]').first()
  await waitFor("stop control", 30_000, async () => ((await stop.count()) > 0 ? stop : undefined))
  await waitBusy(binding, options.fixtureRoot, sessionID, 15_000)

  const draftText = `WF_DRAFT ${nonce}`
  await draft.fill(draftText)
  await stop.click()

  const aborted = await waitFor("provider stream aborted", 30_000, async () => {
    const state = await mockState(options.mockPort)
    return (state.scripts.slow?.aborted ?? 0) > 0 ? true : undefined
  })
  await waitIdle(binding, options.fixtureRoot, sessionID, 30_000)
  await waitFor("stop control hidden", 15_000, async () =>
    (await page.locator('[data-action="stop-session"]').count()) === 0 ? true : undefined,
  )
  const draftAfter = await draft.inputValue()
  if (draftAfter !== draftText) fail("Draft was lost after stop")

  await sendPrompt(page, draft, `WF_AFTER_STOP ${runID}`)
  const continued = await waitFor("post-stop continuation", 60_000, async () => {
    const text = await page.locator('[data-component="session-reader"]').innerText()
    return text.includes(`WF_AFTER_STOP_OK ${nonce}`) ? true : undefined
  })
  const after = await mockState(options.mockPort)
  check("post-stop follow-up did not reach provider", (after.scripts.afterStop?.started ?? 0) > 0)
  check("slow stream completed instead of aborting", (after.scripts.slow?.aborted ?? 0) > 0)
  check("session changed unexpectedly after stop", (await sessionIDOf(page)) === sessionID)
  return {
    aborted,
    idle: true,
    draftPreserved: true,
    continued,
    sameSession: true,
    slowAbortedCount: after.scripts.slow?.aborted ?? 0,
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  validateFixturePaths(options)
  await waitFor("database file", 60_000, () => (existsSync(options.dbPath) ? true : undefined))
  const health = (await fetch(`http://127.0.0.1:${options.mockPort}/healthz`).then((response) =>
    response.json(),
  )) as { ok: boolean; nonce: string; port: number }
  if (!health.ok) fail("Workflow mock is not ready")
  const nonce = health.nonce
  const runID = `${nonce}-${randomUUID().slice(0, 8)}`
  const started = Date.now()

  const { browser, page } = options.pageUrl ? await launchHeadless(options) : await attach(options.cdpPort)
  const result: Record<string, unknown> = {}
  try {
    const binding = await readBinding(page, options)
    const draft = await openDraft(page, binding)

    // 1. read -> permission ask -> allow once -> Markdown/fenced code
    // The first send is also what creates the session.
    let step = Date.now()
    await sendPrompt(page, draft, `WF_READ ${runID}`)
    const sessionID = await afterFirstSend(page)
    await assertSessionDirectory(binding, sessionID)
    const readCard = await permissionCard(page)
    const readPatterns = await readCard.locator('[data-slot="patterns"]').innerText()
    check("read permission did not name the fixture note", readPatterns.includes("workflow-read-note"))
    await clickPermission(page, "permission-once")
    const markdown = await markdownCheck(page)
    const readState = await mockState(options.mockPort)
    check("read script did not produce exactly two provider requests", readState.scripts.read?.toolCall === 1 && readState.scripts.read?.final === 1)
    const afterRead = readDatabase(options.dbPath, sessionID)
    check("read tool did not complete", afterRead.tools.filter((tool) => tool.tool === "read" && tool.status === "completed").length === 1)
    result.workbench = await checkSessionWorkbench(page)
    result.read = {
      permissionShown: true,
      permissionPatternMatched: true,
      allowedOnce: true,
      providerRequests: (readState.scripts.read?.toolCall ?? 0) + (readState.scripts.read?.final ?? 0),
      headingVisible: markdown.headingVisible,
      codeElementVisible: markdown.codeElementVisible,
      copyCopied: markdown.copyCopied,
      rawMarkersAbsent: markdown.rawMarkersAbsent,
      toolCompleted: true,
      durationMs: Date.now() - step,
    }

    // 2. question -> interactive option -> reply -> continuation proves answer
    step = Date.now()
    await questionStep(page, draft, `WF_QUESTION ${runID}`, nonce)
    const questionState = await mockState(options.mockPort)
    check("question script did not produce exactly two provider requests", questionState.scripts.question?.toolCall === 1 && questionState.scripts.question?.final === 1)
    const afterQuestion = readDatabase(options.dbPath, sessionID)
    check("question tool did not complete", afterQuestion.tools.filter((tool) => tool.tool === "question" && tool.status === "completed").length === 1)
    result.question = {
      shown: true,
      optionPicked: true,
      replied: true,
      answerMatched: true,
      providerRequests: (questionState.scripts.question?.toolCall ?? 0) + (questionState.scripts.question?.final ?? 0),
      durationMs: Date.now() - step,
    }

    // 3. approved write -> real file -> project panel shows edited + read fixture
    step = Date.now()
    await sendPrompt(page, draft, `WF_EDIT ${runID}`)
    const editCard = await permissionCard(page)
    const editPatterns = await editCard.locator('[data-slot="patterns"]').innerText()
    check("edit permission did not name the edit target", editPatterns.includes("workflow-edit.txt"))
    const editPath = path.join(options.fixtureRoot, "notes", "workflow-edit.txt")
    const proposal = editCard.locator('[data-slot="diff-body"]')
    check("write preview was already expanded", (await proposal.count()) === 0)
    await editCard.locator('[data-slot="diff-toggle"]').click()
    const proposedLine = `+workflow-edit ${nonce}`
    check("proposed diff did not show the requested addition", (await proposal.innerText()).split(/\r?\n/).includes(proposedLine))
    check("file was written before permission was granted", !existsSync(editPath))
    await clickPermission(page, "permission-once")
    await waitReaderText(page, `WF_EDIT_DONE ${nonce}`, 60_000)
    await waitFor("edited file on disk", 15_000, () =>
      existsSync(editPath) ? true : undefined,
    )
    const editState = await mockState(options.mockPort)
    check("edit script did not produce exactly two provider requests", editState.scripts.edit?.toolCall === 1 && editState.scripts.edit?.final === 1)
    const afterEdit = readDatabase(options.dbPath, sessionID)
    check("write tool did not complete", afterEdit.tools.filter((tool) => tool.tool === "write" && tool.status === "completed").length === 1)
    const panel = await panelCheck(page, nonce, options.screenshotPath)
    result.edit = {
      permissionShown: true,
      permissionPatternMatched: true,
      proposedDiffBeforeWrite: true,
      allowedOnce: true,
      providerRequests: (editState.scripts.edit?.toolCall ?? 0) + (editState.scripts.edit?.final ?? 0),
      fileWritten: true,
      panelOpened: true,
      panelEditVisible: panel.editVisible,
      panelReadNoteVisible: panel.readVisible,
      panelChangeVisible: panel.changeVisible,
      panelChangeStatus: panel.changeStatus,
      panelDiffVisible: panel.diffVisible,
      screenshot: panel.fileScreenshot,
      changesScreenshot: panel.changesScreenshot,
      durationMs: Date.now() - step,
    }

    // 4. reject a waiting permission after leaving and re-entering the session
    let reject: Record<string, unknown> | undefined
    if (!options.skipReject) {
      step = Date.now()
      await sendPrompt(page, draft, `WF_REJECT ${runID}`)
      const card = await permissionCard(page)
      const requestID = await card.getAttribute("data-request-id")
      if (!requestID) fail("Permission request ID missing")
      await page.evaluate(() => {
        location.hash = "code"
      })
      await waitFor("workbench home after leaving", 30_000, async () =>
        (await page.locator('[data-component="workbench-home"]').count()) > 0 ? true : undefined,
      )
      await page.evaluate(
        ({ projectID, sid }) => {
          location.hash = `#code/${encodeURIComponent(projectID)}/${encodeURIComponent(sid)}`
        },
        { projectID: binding.projectID, sid: sessionID },
      )
      await readerReady(page)
      const restored = await waitFor("restored pending permission", 60_000, async () => {
        const current = page.locator('[data-component="session-controls"] [data-slot="permission"]').first()
        if ((await current.count()) === 0) return undefined
        return (await current.getAttribute("data-request-id")) === requestID ? true : undefined
      })
      check("pending permission was not restored after re-entry", restored)
      const beforeReject = readDatabase(options.dbPath, sessionID)
      const errorBefore = beforeReject.tools.filter((tool) => tool.tool === "read" && tool.status === "error").length
      await clickPermission(page, "permission-reject")
      // Default policy (processor.ts shouldBreak) ends the turn on a permission
      // rejection without asking the model again. Accept the real behavior:
      // the tool part is persisted as error, the session returns to idle and a
      // later prompt still runs.
      await waitIdle(binding, options.fixtureRoot, sessionID, 30_000)
      const afterReject = readDatabase(options.dbPath, sessionID)
      const errorAfter = afterReject.tools.filter((tool) => tool.tool === "read" && tool.status === "error").length
      check("rejected read was not persisted as an error tool state", errorAfter === errorBefore + 1)
      const rejectState = await mockState(options.mockPort)
      check("permission rejection unexpectedly asked the model again", rejectState.scripts.reject?.final === 0)
      check("reject script tool call count", rejectState.scripts.reject?.toolCall === 1)
      const errorFold = page
        .locator('[data-slot="tool"][data-status="error"]')
        .filter({ hasText: "read" })
        .first()
      await waitFor("rejected tool error in UI", 30_000, async () =>
        (await errorFold.count()) > 0 ? true : undefined,
      )
      await sendPrompt(page, draft, `WF_AFTER_REJECT ${runID}`)
      await waitReaderText(page, `WF_AFTER_REJECT_OK ${nonce}`, 60_000)
      const afterRejectState = await mockState(options.mockPort)
      check("next turn after rejection did not reach the model", (afterRejectState.scripts.afterReject?.started ?? 0) === 1)
      reject = {
        permissionShown: true,
        reenteredPending: true,
        rejected: true,
        toolErrorPersisted: true,
        toolNotExecuted: true,
        noModelContinuation: true,
        turnSettledIdle: true,
        nextTurnWorked: true,
        providerRequests: rejectState.scripts.reject?.toolCall ?? 0,
        durationMs: Date.now() - step,
      }
    }

    // 5. slow stream -> real stop -> real idle -> draft survives -> same-session follow-up
    step = Date.now()
    const stop = await stopStep(page, options, binding, draft, nonce, runID)
    result.stop = { ...stop, durationMs: Date.now() - step }

    const finalState = await mockState(options.mockPort)
    check("unexpected conversation request reached the loopback model", finalState.unexpectedCount === 0)
    const db = readDatabase(options.dbPath, sessionID)
    result.session = {
      roles: db.roles,
      toolStates: db.tools,
      provider: {
        conversationCount: finalState.conversationCount,
        titleCount: finalState.titleCount,
        unexpectedCount: finalState.unexpectedCount,
        scripts: finalState.scripts,
      },
      nonce,
      durationMs: Date.now() - started,
    }
    if (reject) result.reject = reject
  } finally {
    await browser.close()
  }
  const json = JSON.stringify({ ok: true, ...result }, null, 2)
  if (options.resultPath) writeFileSync(options.resultPath, json + "\n")
  console.log(json)
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : ""
const self = path.resolve(fileURLToPath(import.meta.url))
if (entry.toLowerCase() === self.toLowerCase()) {
  await main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ ok: false, error: message.slice(0, 300) }))
    process.exitCode = 1
  })
}
