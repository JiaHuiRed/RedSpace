// GUI V2 workspace entry -- shared driver for a real V2 renderer talking to a
// real isolated core server.
//
// Two hosts use the same flow:
//   --url <pageUrl>   headless Chromium (no visible window) against the staged
//                     packaged renderer over a static HTTP host. A minimal
//                     window.api bridge supplies the preload contract.
//   --cdp <port>      attach to an already-running V2 window (kept for a later
//                     isolated-desktop run; not used by the windowless runner).
//
// The host launch/attach step describes itself once in `result.evidence`:
// transport, verified runtime, native window visibility (with its source),
// renderer fingerprint and the fixture bridge. Every stop-after branch reports
// that same object. Fields the driver cannot confirm are "unknown" and are
// never inferred from CDP attachment.
//
// The caller owns process launch, the isolated home/database and the loopback
// model. The driver verifies the product UI against real APIs, SQLite and the
// session database:
//
//   1. home     -- fresh isolated profile lists the fixture workspaces (>=14,
//                  the list must scroll), [data-slot=workspace-search] finds the
//                  manifest-declared brand and the explicitly renamed project
//                  by name and by directory, and [data-entry-id] opens them.
//   2. folder   -- the picker entry (bridged in headless) only asks the backend
//                  for the project (GET /project/current) and opens a local
//                  draft with no session, no message and no model request.
//   3. history  -- old zero-message and assistant-only records with a default-
//                  looking title stay out of the recent list, while a real user
//                  message with the same title is shown and nothing is deleted.
//                  An old empty session with a real localStorage draft is looked
//                  up and reopened in the separate draft surface.
//   4. draft    -- New on a project opens an editable local draft: the textarea
//                  accepts text, choose-soul lists the fixture Souls, a Soul
//                  switch keeps the same textarea node/value, and no session,
//                  message row or model request appears. Workspace/Chat round
//                  trips and a full refresh preserve the draft and the chosen
//                  Soul without backend writes.
//   5. send     -- the first Send creates exactly one persistent session bound
//                  to the chosen Soul, persists exactly one user message, makes
//                  exactly one conversation request, appears in the recent list
//                  and continues in the same session on a follow-up.
//   6. viewport -- a narrow viewport keeps the layout free of horizontal
//                  overflow and yields dark screenshots for the report.
//
// Isolation: refuses any home/fixture Git root outside one gui-v2-workflow-*
// scratch root; verifies the profile path, sidecar origin, backend home and
// every project worktree. Never prints headers, credentials, prompt text or
// assistant text; results are booleans, counts, durations, screenshot paths and
// bounded host metadata (transport, runtime, visibility, renderer assets).
//
// Usage:
//   node desktop-workspace-entry.ts --url <pageUrl> --sidecar-origin <origin> \
//     --home <testHome> --fixture <fixtureGitRoot> --mock <port> --db <sqlitePath> \
//     --manifest <fixture.json> [--result <file>] [--screenshots <dir>] \
//     [--viewport 1280x800] [--narrow 430x760] [--stop-after home|folder|history|draft|send|all]
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { chromium, type Locator, type Page } from "@playwright/test"

type Options = {
  cdpPort?: number
  pageUrl?: string
  sidecarOrigin: string
  home: string
  fixtureRoot: string
  mockPort: number
  dbPath: string
  manifestPath: string
  resultPath?: string
  screenshotDir?: string
  viewport: { width: number; height: number }
  narrow: { width: number; height: number }
  bridgeFolder?: string
  stopAfter: "home" | "folder" | "history" | "draft" | "send" | "all"
}

// One shared description of the host that produced a result. The launch and
// attach steps fill it once; every stop-after branch reports the same object.
type HostTransport = "launch-headless" | "cdp-attach"

type HostEvidence = {
  transport: HostTransport
  runtime: { name: "chromium" | "electron" | "unknown"; userAgent: string; evidence: string }
  nativeWindow: { visible: boolean | "unknown"; evidence: string }
  renderer: { url: string; assets: string[]; fingerprint: string | null; fingerprintSource: string }
  bridge: {
    kind: "fixture-minimal-window-api" | "observed-window-api" | "missing"
    evidence: string
  }
  sidecar: "real isolated core server"
  note: string
}

type Workspace = { directory: string; slug: string; displayName: string }

type Manifest = {
  nonce: string
  mockPort: number
  root: string
  testHome: string
  fixtureProject: string
  dbPath: string
  workspaces: Workspace[]
  brand: { directory: string; productName: string; packageName: string; directorySearch: string }
  renamed: { directory: string; name: string; directorySearch: string }
  folderPick: { directory: string; packageName: string }
  souls: Array<{ id: string; displayName: string }>
}

type Binding = { origin: string; username: string; password: string; projectID: string }

type ProjectRow = {
  id: string
  worktree: string
  name?: string
  time?: { updated?: number; created?: number }
}

type SessionRow = { id: string; soul?: string; projectID: string; directory: string; title?: string }

type MockState = {
  nonce: string
  conversationCount: number
  titleCount: number
  unexpectedCount: number
  scripts: Record<string, { started: number; final: number }>
  requests: Array<{ kind: string; script: string; aborted: boolean; done: boolean }>
}

type StoreSnapshot = { sessions: SessionRow[]; roles: string[] }

function usage(): never {
  throw Error(
    "Usage: node desktop-workspace-entry.ts (--url <pageUrl> | --cdp <port>) --sidecar-origin <origin> --home <testHome> --fixture <fixtureGitRoot> --mock <port> --db <sqlitePath> --manifest <fixture.json> [--result <file>] [--screenshots <dir>] [--viewport WxH] [--narrow WxH] [--bridge-folder <dir>] [--stop-after home|folder|history|draft|send|all]",
  )
}

function parseArgs(argv: string[]): Options {
  const values: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith("--")) usage()
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) usage()
    values[key] = next
    i++
  }
  const int = (key: string) => {
    const value = Number(values[key])
    if (!Number.isInteger(value) || value < 1 || value > 65535) usage()
    return value
  }
  const required = (key: string) => {
    const value = values[key]
    if (!value) usage()
    return value
  }
  const size = (key: string, fallback: string) => {
    const match = /^(\d{3,4})x(\d{3,4})$/.exec(values[key] ?? fallback)
    if (!match) usage()
    return { width: Number(match[1]), height: Number(match[2]) }
  }
  const stopAfter = (values["stop-after"] ?? "all") as Options["stopAfter"]
  if (!["home", "folder", "history", "draft", "send", "all"].includes(stopAfter)) usage()
  const cdpPort = values.cdp ? int("cdp") : undefined
  const pageUrl = values.url
  if ((cdpPort === undefined) === (pageUrl === undefined)) usage()
  return {
    cdpPort,
    pageUrl,
    sidecarOrigin: required("sidecar-origin").replace(/\/+$/, ""),
    home: realpathSync(required("home")),
    fixtureRoot: realpathSync(required("fixture")),
    mockPort: int("mock"),
    dbPath: path.resolve(required("db")),
    manifestPath: path.resolve(required("manifest")),
    resultPath: values.result ? path.resolve(values.result) : undefined,
    screenshotDir: values.screenshots ? path.resolve(values.screenshots) : undefined,
    viewport: size("viewport", "1280x800"),
    narrow: size("narrow", "430x760"),
    bridgeFolder: values["bridge-folder"] ? realpathSync(values["bridge-folder"]) : undefined,
    stopAfter,
  }
}

function validateFixturePaths(options: Options) {
  const repo = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."))
  const scratch = realpathSync(path.join(repo, ".redcode", "temp"))
  const check = (target: string, label: string) => {
    if (!statSync(target).isDirectory()) throw Error(`${label} is not a directory`)
    const relative = path.relative(scratch, target)
    const top = relative.split(/[\\/]/)[0]
    if (!/^gui-v2-workflow-[^\\/]+$/i.test(top ?? "")) {
      throw Error(`${label} is not under a gui-v2-workflow-* scratch root`)
    }
    return top
  }
  const homeTop = check(options.home, "test home")
  const fixtureTop = check(options.fixtureRoot, "fixture Git root")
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

  const manifest = JSON.parse(
    statSync(options.manifestPath).isFile() ? readFileSync(options.manifestPath, "utf8") : "null",
  ) as Manifest | null
  if (!manifest) throw Error("Fixture manifest is unreadable")
  if (realpathSync(manifest.testHome) !== options.home) throw Error("Manifest test home does not match --home")
  if (realpathSync(manifest.fixtureProject) !== options.fixtureRoot) {
    throw Error("Manifest fixture project does not match --fixture")
  }
  if (realpathSync(manifest.root) !== path.dirname(options.home))
    throw Error("Manifest run root is not the home parent")
  if (manifest.workspaces.length < 14) throw Error("Fixture must declare at least 14 synthetic workspaces")
  const runRoot = realpathSync(manifest.root)
  const roots = [
    manifest.root,
    ...manifest.workspaces.map((ws) => ws.directory),
    manifest.brand.directory,
    manifest.renamed.directory,
    manifest.folderPick.directory,
  ]
  for (const workspace of roots) {
    const real = realpathSync(workspace)
    if (real !== runRoot && !real.startsWith(runRoot + path.sep))
      throw Error(`Fixture path escapes the run root: ${real}`)
  }
  for (const [label, target] of [
    ["brand workspace", manifest.brand.directory],
    ["renamed workspace", manifest.renamed.directory],
    ["picked folder", manifest.folderPick.directory],
  ] as const) {
    if (!existsSync(path.join(target, ".git"))) throw Error(`${label} is not a Git root`)
  }
  if (manifest.souls.length < 2) throw Error("Fixture must declare at least two Souls")
  return manifest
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

async function resetMock(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/__reset`, { method: "POST" })
  if (!response.ok) throw Error("mock reset unavailable")
}

function authHeader(binding: Binding) {
  if (!binding.password) return undefined
  return `Basic ${Buffer.from(`${binding.username}:${binding.password}`).toString("base64")}`
}

async function apiRequest<T>(binding: Binding, method: string, route: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  const auth = authHeader(binding)
  if (auth) headers.authorization = auth
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`${binding.origin}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw Error(`${method} ${route.split("?")[0]} HTTP ${response.status}`)
  if (response.status === 204) return undefined as T
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

const apiGet = <T>(binding: Binding, route: string) => apiRequest<T>(binding, "GET", route)

function directoryRoute(route: string, directory: string) {
  return `${route}?directory=${encodeURIComponent(directory)}`
}

function norm(value: string) {
  return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
}

function pathKey(value: string) {
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "")
  return /^[A-Za-z]:$/.test(normalized) ? `${normalized}/` : normalized
}

async function sessionIDOf(page: Page) {
  const match = (await page.evaluate(() => location.hash)).match(/^#code\/[^/]+\/(ses_[^/]+)$/)
  if (!match) fail("No session ID in location hash")
  return decodeURIComponent(match[1]!)
}

async function waitIdle(binding: Binding, directory: string, sessionID: string, timeoutMs: number) {
  await waitFor("session idle", timeoutMs, async () => {
    const statuses = await apiGet<Record<string, { type?: string }>>(
      binding,
      directoryRoute("/session/status", directory),
    )
    const current = statuses[sessionID]
    if (!current || current.type === "idle") return true
    return undefined
  })
}

async function listSessions(binding: Binding, directory: string, withUserMessages?: boolean) {
  const filter = withUserMessages === undefined ? "" : `&withUserMessages=${withUserMessages ? "true" : "false"}`
  return apiRequest<SessionRow[]>(
    binding,
    "GET",
    `${directoryRoute("/session", directory)}&scope=project&roots=true&limit=100${filter}`,
  )
}

function readStore(dbPath: string, directory: string): StoreSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const sessions = db
      .prepare("select id, soul, project_id as projectID, directory, title from session where directory = ?")
      .all(directory) as SessionRow[]
    const messages = db
      .prepare(
        "select message.data as data from message join session on message.session_id = session.id where session.directory = ? order by message.time_created, message.id",
      )
      .all(directory) as Array<{ data: string }>
    const roles = messages
      .map((row) => (JSON.parse(row.data) as { role?: string }).role)
      .filter((role): role is string => typeof role === "string")
    return { sessions, roles }
  } finally {
    db.close()
  }
}

function checkNoBackendWrites(label: string, store: StoreSnapshot, state: MockState) {
  check(`${label}: a backend session appeared before Send`, store.sessions.length === 0)
  check(`${label}: a message row appeared before Send`, store.roles.length === 0)
  check(`${label}: a model conversation ran before Send`, state.conversationCount === 0)
  check(`${label}: a title request ran before Send`, state.titleCount === 0)
  check(`${label}: an unexpected model request ran before Send`, state.unexpectedCount === 0)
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
  return { browser, page: windows[0]!, transport: "cdp-attach" as const }
}

// The staged packaged renderer expects the desktop preload contract. The
// headless host supplies the minimum used by the V2 entry: initialization
// credentials, log directories, the folder picker and attachment writes.
async function launchHeadless(options: Options) {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    viewport: options.viewport,
    colorScheme: "dark",
    locale: "zh-CN",
    proxy: { server: "http://127.0.0.1:47894", bypass: "127.0.0.1,localhost,::1" },
  })
  await context.addInitScript(
    ({ origin, home, folder }) => {
      const desktop = `${home}\\.redcode\\desktop-profile\\headless`
      const bridge = {
        awaitInitialization: async () => ({ url: origin, username: null, password: null }),
        getLogDirectories: async () => ({ desktop, server: [`${home}\\.redcode\\data\\log`] }),
        openDirectoryPicker: async () => folder,
        writeAttachment: async () => "",
      }
      const scope = window as Window & { api?: unknown }
      try {
        Object.defineProperty(scope, "api", { value: bridge, configurable: true })
      } catch {
        scope.api = bridge
      }
      try {
        localStorage.setItem("redcode-color-scheme", "dark")
        localStorage.setItem("redcode-theme-id", "redcode")
        // Web V2 builds resolve their server from this key; the desktop build
        // ignores it and uses the bridge above.
        localStorage.setItem("RedCode.settings.dat:defaultServerUrl", origin)
      } catch {
        // storage is only needed for the dark theme and draft recovery checks
      }
    },
    { origin: options.sidecarOrigin, home: options.home, folder: options.bridgeFolder ?? "" },
  )
  const page = await context.newPage()
  await page.goto(options.pageUrl!, { waitUntil: "domcontentloaded" })
  return { browser, page, transport: "launch-headless" as const }
}

// Describes the host once, from what this driver can actually observe. The
// same object is reported by every stop-after branch. Native window visibility
// stays "unknown" unless the transport itself proves it; attaching over CDP
// only proves a page exists, not that its window is visible.
async function hostEvidence(page: Page, transport: HostTransport): Promise<HostEvidence> {
  const observed = await page.evaluate(() => {
    const scope = window as Window & { api?: { awaitInitialization?: unknown } }
    const api = scope.api
    const assets = Array.from(
      new Set(
        Array.from(document.querySelectorAll("script[src], link[href]"))
          .map((element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "")
          .map((value) => value.split(/[\\/]/).pop() ?? value)
          .filter((name) => /^.+?-[A-Za-z0-9_-]{8}\.(?:js|css)$/i.test(name)),
      ),
    ).sort()
    return {
      userAgent: navigator.userAgent,
      apiInit: typeof api?.awaitInitialization === "function",
      assets,
    }
  })

  // Report the page URL without its query or hash: the Web V2 entry can carry
  // a one-time URL credential that must never reach logs or result files.
  const url = new URL(page.url())
  const rendererUrl = `${url.protocol}//${url.host}${url.pathname}`
  const electron = /Electron\/([\d.]+)/i.exec(observed.userAgent)
  const chromium = /(HeadlessChrome|Chrome)\/([\d.]+)/i.exec(observed.userAgent)
  const runtime: HostEvidence["runtime"] =
    transport === "launch-headless"
      ? {
          name: "chromium",
          userAgent: observed.userAgent,
          evidence: "this driver launched Chromium through Playwright with headless: true",
        }
      : electron
        ? {
            name: "electron",
            userAgent: observed.userAgent,
            evidence: `navigator.userAgent reports Electron/${electron[1]}`,
          }
        : chromium
          ? {
              name: "chromium",
              userAgent: observed.userAgent,
              evidence: `navigator.userAgent reports ${chromium[1]}/${chromium[2]}`,
            }
          : {
              name: "unknown",
              userAgent: observed.userAgent,
              evidence: "navigator.userAgent does not identify Chromium or Electron",
            }
  const fingerprint = observed.assets.length
    ? `sha256:${createHash("sha256").update(observed.assets.join("\n")).digest("hex").slice(0, 16)}`
    : null
  return {
    transport,
    runtime,
    nativeWindow:
      transport === "launch-headless"
        ? { visible: false, evidence: "headless launch; this transport creates no native window" }
        : {
            visible: "unknown",
            evidence: "CDP attachment does not report native window visibility; the host/runner must record it",
          },
    renderer: {
      url: rendererUrl,
      assets: observed.assets,
      fingerprint,
      fingerprintSource: observed.assets.length
        ? "sha256 of the content-hashed script/stylesheet asset names in the page"
        : "no content-hashed build assets in the page",
    },
    bridge:
      transport === "launch-headless"
        ? {
            kind: "fixture-minimal-window-api",
            evidence:
              "injected by this driver with addInitScript (awaitInitialization, getLogDirectories, openDirectoryPicker, writeAttachment)",
          }
        : observed.apiInit
          ? {
              kind: "observed-window-api",
              evidence: "window.api.awaitInitialization observed in the attached page; this driver did not inject it",
            }
          : {
              kind: "missing",
              evidence: "window.api.awaitInitialization is not present in the attached page",
            },
    sidecar: "real isolated core server",
    note:
      transport === "launch-headless"
        ? "headless Chromium rendered the packaged renderer; not Electron, native-window or native-IME acceptance"
        : "attached V2 page; runtime identity comes from the page user agent and native window visibility is not established by CDP",
  }
}

async function readBinding(page: Page, options: Options): Promise<Binding> {
  return page.evaluate(
    async ({ home, directory, runRoot, origin }) => {
      type Bridge = {
        api: {
          awaitInitialization(
            listener: () => void,
          ): Promise<{ url: string; username: string | null; password: string | null }>
          getLogDirectories(): Promise<{ desktop: string }>
        }
      }
      const bridge = (window as unknown as Bridge).api
      const norm = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
      const logs = await bridge.getLogDirectories()
      if (!norm(logs.desktop).startsWith(`${norm(home)}/`)) throw Error("Not the supplied test desktop profile")
      const init = await bridge.awaitInitialization(() => {})
      const base = new URL(init.url)
      if (base.origin !== origin) throw Error("Not the supplied sidecar origin")
      const headers: Record<string, string> = {}
      if (init.password) headers.Authorization = `Basic ${btoa(`${init.username ?? "redcode"}:${init.password}`)}`
      const paths = (await fetch(`${base.origin}/path`, { headers }).then((response) => response.json())) as {
        home: string
      }
      if (norm(paths.home) !== norm(home)) throw Error("Not the supplied backend home")
      const insideRun = (value: string) => norm(value) === norm(runRoot) || norm(value).startsWith(`${norm(runRoot)}/`)
      const projects = (await fetch(`${base.origin}/project`, { headers }).then((response) =>
        response.json(),
      )) as Array<{ id: string; worktree: string }>
      if (
        !Array.isArray(projects) ||
        projects.some((project) => project.id !== "global" && !insideRun(project.worktree))
      ) {
        throw Error("The sidecar contains non-fixture projects")
      }
      const current = (await fetch(`${base.origin}/project/current?directory=${encodeURIComponent(directory)}`, {
        headers,
      }).then((response) => response.json())) as { id: string; worktree: string }
      if (!current.id || current.id === "global" || norm(current.worktree) !== norm(directory)) {
        throw Error("Fixture needs its own Git root")
      }
      return {
        origin: base.origin,
        username: init.username ?? "redcode",
        password: init.password ?? "",
        projectID: current.id,
      }
    },
    {
      home: options.home,
      directory: options.fixtureRoot,
      runRoot: path.dirname(options.home),
      origin: options.sidecarOrigin,
    },
  )
}

// Registers every synthetic workspace through the real project API. The brand
// workspace is deliberately not named through the API: its title must come
// from the root package.json manifest on the backend. The renamed workspace is
// the explicit-name case and must keep the name we set here.
async function prepareWorkspaces(binding: Binding, manifest: Manifest) {
  const registered: ProjectRow[] = []
  for (const workspace of manifest.workspaces) {
    const project = await apiGet<ProjectRow>(
      binding,
      `/project/current?directory=${encodeURIComponent(workspace.directory)}`,
    )
    if (!norm(project.worktree).startsWith(`${norm(manifest.root)}/`)) {
      throw Error("A registered workspace escaped the run root")
    }
    registered.push(project)
  }
  const renamed = registered.find((project) => norm(project.worktree) === norm(manifest.renamed.directory))
  if (!renamed) fail("Renamed workspace was not registered")
  const updated = await apiRequest<ProjectRow>(
    binding,
    "PATCH",
    `/project/${encodeURIComponent(renamed.id)}?directory=${encodeURIComponent(renamed.worktree)}`,
    { name: manifest.renamed.name },
  )
  check("explicit project rename did not apply", updated.name === manifest.renamed.name)
  const listed = await apiGet<ProjectRow[]>(binding, "/project")
  let namesManifest: ProjectRow[] | undefined
  try {
    namesManifest = await apiGet<ProjectRow[]>(binding, "/project?names=manifest")
  } catch {
    namesManifest = undefined
  }
  const byDirectory = (rows: ProjectRow[] | undefined, directory: string) =>
    (rows ?? []).find((row) => norm(row.worktree) === norm(directory))
  return {
    registered,
    listed,
    renamedID: renamed.id,
    brandID: byDirectory(registered, manifest.brand.directory)?.id ?? "",
    namesManifestBrand: byDirectory(namesManifest, manifest.brand.directory)?.name,
  }
}

async function homeReady(page: Page, minimum: number) {
  await waitFor("workspace catalog", 60_000, async () => {
    const count = await page.locator("[data-entry-id]").count()
    return count >= minimum ? count : undefined
  })
}

async function forceDarkAndReload(page: Page) {
  await page.evaluate(() => {
    localStorage.setItem("redcode-color-scheme", "dark")
    localStorage.setItem("redcode-theme-id", "redcode")
  })
  await page.evaluate(() => {
    location.hash = "code"
  })
  await page.reload({ waitUntil: "domcontentloaded" })
  await waitFor("V2 home", 60_000, async () =>
    (await page.locator("main.gui-v2-main").count()) > 0 ? true : undefined,
  )
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = "dark"
    document.documentElement.dataset.theme = document.documentElement.dataset.theme || "redcode"
  })
  const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
  check("dark color scheme did not apply", scheme.includes("dark"))
}

async function shot(page: Page, dir: string | undefined, name: string) {
  if (!dir) return undefined
  mkdirSync(dir, { recursive: true })
  const target = path.join(dir, name)
  await page.screenshot({ path: target, fullPage: false })
  return target
}

type EntrySnapshot = { id: string; title: string; detail: string }

async function listEntries(page: Page): Promise<EntrySnapshot[]> {
  return page.locator("[data-entry-id]").evaluateAll((elements) =>
    elements.map((element) => ({
      id: element.getAttribute("data-entry-id") ?? "",
      title: element.querySelector(".gui-v2-item-title")?.textContent ?? "",
      detail: element.querySelector(".gui-v2-item-detail")?.textContent ?? "",
    })),
  )
}

async function workspaceCountText(page: Page) {
  return (await page.locator('[data-slot="workspace-count"]').first().innerText()).trim()
}

async function scrollReachability(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector("main.gui-v2-main") ?? document.querySelector("main")
    const entries = Array.from(document.querySelectorAll("[data-entry-id]"))
    if (!main || entries.length === 0) return { scrollable: false, reachable: false, entries: entries.length }
    const last = entries[entries.length - 1]!
    const before = { scrollHeight: main.scrollHeight, clientHeight: main.clientHeight, top: main.scrollTop }
    main.scrollTop = main.scrollHeight
    const rect = last.getBoundingClientRect()
    const reachable = rect.top >= -1 && rect.bottom <= window.innerHeight + 1 && rect.height > 0
    main.scrollTop = before.top
    return {
      scrollable: before.scrollHeight > before.clientHeight + 1,
      reachable,
      entries: entries.length,
      scrollHeight: before.scrollHeight,
      clientHeight: before.clientHeight,
    }
  })
}

async function fillSearch(page: Page, query: string) {
  const control = page.locator('[data-slot="workspace-search"]').first()
  await waitFor("workspace search", 30_000, async () => ((await control.count()) > 0 ? control : undefined))
  await control.fill(query)
}

async function searchFinds(page: Page, query: string, entryID: string, totalBefore: number) {
  await fillSearch(page, query)
  return waitFor(`search result for ${JSON.stringify(query)}`, 20_000, async () => {
    const rows = await listEntries(page)
    if (!rows.some((row) => row.id === entryID)) return undefined
    if (rows.length >= totalBefore) return undefined
    return rows
  })
}

async function clearSearch(page: Page, minimum: number) {
  await fillSearch(page, "")
  await waitFor("workspace catalog restored", 20_000, async () => {
    const count = await page.locator("[data-entry-id]").count()
    return count >= minimum ? count : undefined
  })
}

async function openWorkspace(page: Page, entryID: string) {
  const entry = page.locator(`[data-entry-id="${entryID}"]`).first()
  await waitFor("workspace entry", 30_000, async () => ((await entry.count()) > 0 ? entry : undefined))
  await entry.locator("a").first().click()
  await waitFor("workspace session list", 60_000, async () =>
    (await page.locator('[data-action="new-session"]').count()) > 0 ? true : undefined,
  )
}

async function enterDraft(page: Page) {
  const create = page.locator('[data-action="new-session"]').first()
  await waitFor("new session action", 30_000, async () => ((await create.count()) > 0 ? create : undefined))
  await create.click()
  const draft = page.locator('textarea[data-slot="draft"]').first()
  await waitFor("local draft", 60_000, async () => ((await draft.count()) > 0 ? draft : undefined))
  return draft
}

async function draftIdentity(page: Page, text: string) {
  return page.evaluate((value) => {
    type EntryWindow = Window & { __entryDraftNode?: Element | null }
    const scope = window as EntryWindow
    const element = document.querySelector('textarea[data-slot="draft"]')
    scope.__entryDraftNode = element
    return {
      textarea: element instanceof HTMLTextAreaElement,
      value: element instanceof HTMLTextAreaElement ? element.value : null,
    }
  }, text)
}

async function draftStillSameNode(page: Page) {
  return page.evaluate(() => {
    type EntryWindow = Window & { __entryDraftNode?: Element | null }
    const scope = window as EntryWindow
    const element = document.querySelector('textarea[data-slot="draft"]')
    return {
      sameNode: !!element && element === scope.__entryDraftNode,
      value: element instanceof HTMLTextAreaElement ? element.value : null,
      connected: !!element && element.isConnected,
    }
  })
}

async function waitDraftStored(page: Page, ownerID: string, text: string) {
  return waitFor("draft stored", 8_000, async () =>
    page.evaluate(
      ({ owner, value }) => {
        for (let index = 0; index < localStorage.length; index++) {
          const key = localStorage.key(index)
          if (!key || !key.startsWith("RedCode.gui-v2.new-draft.v1:")) continue
          if (!key.includes(owner)) continue
          if (localStorage.getItem(key) === value) return key
        }
        return undefined
      },
      { owner: ownerID, value: text },
    ),
  )
}

async function chooseSoul(page: Page, soulID: string, required: string[]) {
  const trigger = page.locator('[data-action="choose-soul"]').first()
  await waitFor("choose-soul", 30_000, async () => ((await trigger.count()) > 0 ? trigger : undefined))
  await trigger.click()
  const options = page.locator("[data-soul-id]")
  const ids = await waitFor("soul options", 30_000, async () => {
    const values = await options.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-soul-id") ?? ""),
    )
    return required.every((id) => values.includes(id)) ? values : undefined
  })
  await page.locator(`[data-soul-id="${soulID}"]`).first().click()
  // A picker that stays open is a UI detail; the backend binding is verified
  // after Send. Wait for either the popup to close or the current-Soul label to
  // change, and let the later assertions be authoritative.
  await waitFor("soul selection settled", 6_000, async () => {
    if ((await page.locator("[data-soul-id]").count()) === 0) return true
    const current = (
      await page
        .locator("[data-soul-current]")
        .first()
        .innerText()
        .catch(() => "")
    ).trim()
    return current.toLowerCase().includes(soulID.replace(/-/g, " ")) ? true : undefined
  }).catch(() => {})
  const current = (
    await page
      .locator("[data-soul-current]")
      .first()
      .innerText()
      .catch(() => "")
  ).trim()
  return { ids, current }
}

async function soulSelected(page: Page, soulID: string) {
  const trigger = page.locator('[data-action="choose-soul"]').first()
  if ((await trigger.count()) === 0) return undefined
  await trigger.click()
  const selected = await waitFor("selected soul option", 15_000, async () => {
    const option = page.locator(`[data-soul-id="${soulID}"][aria-selected="true"]`)
    return (await option.count()) > 0 ? true : undefined
  }).catch(() => undefined)
  await page.keyboard.press("Escape")
  await waitFor("soul picker closed", 10_000, async () =>
    (await page.locator("[data-soul-id]").count()) === 0 ? true : undefined,
  ).catch(() => {})
  return selected === true
}

async function sendMessage(page: Page, text: string) {
  const draft = page.locator('textarea[data-slot="draft"]').first()
  await waitFor("draft", 30_000, async () => ((await draft.count()) > 0 ? draft : undefined))
  if ((await draft.inputValue()) !== text) await draft.fill(text)
  const send = page.locator('[data-action="send-message"]').first()
  await waitFor("send action", 30_000, async () => ((await send.count()) > 0 ? send : undefined))
  await waitFor("send action enabled", 15_000, async () => ((await send.isDisabled()) ? undefined : send))
  await send.click()
}

async function waitReply(page: Page, marker: string, timeoutMs: number) {
  await waitFor("session reader", 60_000, async () =>
    (await page.locator('[data-component="session-reader"]').count()) > 0 ? true : undefined,
  )
  return waitFor("assistant reply", timeoutMs, async () => {
    const text = await page.locator('[data-component="session-reader"]').innerText()
    return text.includes(marker) ? true : undefined
  })
}

async function layoutOverflow(page: Page) {
  return page.evaluate(() => ({
    innerWidth,
    innerHeight,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    overflow: document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1,
  }))
}

// Old-session seeding through the real APIs only: empty, assistant-only (the
// user message is removed through the product API) and a real user session all
// carry the same default-looking title.
async function seedHistory(binding: Binding, manifest: Manifest) {
  const directory = manifest.workspaces[0]!.directory
  const create = async () => {
    const session = await apiRequest<SessionRow>(
      binding,
      "POST",
      `/session?directory=${encodeURIComponent(directory)}`,
      {
        mode: "code",
      },
    )
    return session
  }
  const prompt = async (sessionID: string, text: string) => {
    await apiRequest(binding, "POST", `/session/${sessionID}/message?directory=${encodeURIComponent(directory)}`, {
      parts: [{ type: "text", text }],
    })
    await waitIdle(binding, directory, sessionID, 60_000)
  }
  const messages = (sessionID: string) =>
    apiGet<Array<{ info: { id: string; role: string } }>>(
      binding,
      `/session/${sessionID}/message?directory=${encodeURIComponent(directory)}`,
    )
  const setTitle = (sessionID: string, title: string) =>
    apiRequest(binding, "PATCH", `/session/${sessionID}?directory=${encodeURIComponent(directory)}`, { title })

  const empty = await create()
  const defaultTitle = empty.title ?? ""
  check("empty session has no default-looking title", defaultTitle.startsWith("New session - "))

  const assistantOnly = await create()
  await prompt(assistantOnly.id, `ENTRY_SEND ${manifest.nonce}`)
  const rows = await messages(assistantOnly.id)
  const user = rows.find((row) => row.info.role === "user")
  if (!user) fail("History seeding did not produce a user message")
  await apiRequest(
    binding,
    "DELETE",
    `/session/${assistantOnly.id}/message/${user.info.id}?directory=${encodeURIComponent(directory)}`,
  )
  await setTitle(assistantOnly.id, defaultTitle)

  const real = await create()
  await prompt(real.id, `ENTRY_SEND ${manifest.nonce}`)
  await setTitle(real.id, defaultTitle)

  const draftOnly = await create()
  await resetMock(manifest.mockPort)
  return { directory, defaultTitle, empty, assistantOnly, real, draftOnly }
}

async function seedReaderDraft(page: Page, directory: string, sessionID: string, text: string) {
  const key = await page.evaluate(
    ({ dir, sid, value }) => {
      const prefix = "RedCode.gui-v2.reader.draft.v1:"
      let serverKey = "desktop:local"
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (!key || !key.startsWith("RedCode.gui-v2.new-draft.v1:")) continue
        try {
          const parsed = JSON.parse(key.slice("RedCode.gui-v2.new-draft.v1:".length))
          if (Array.isArray(parsed) && typeof parsed[0] === "string") serverKey = parsed[0]
        } catch {
          // keep the desktop default
        }
        break
      }
      const normalized = dir.replaceAll("\\", "/").replace(/\/+$/, "")
      const target = prefix + JSON.stringify([serverKey, normalized, sid])
      localStorage.setItem(target, value)
      return target
    },
    { dir: directory, sid: sessionID, value: text },
  )
  return key
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const manifest = validateFixturePaths(options)
  await waitFor("database file", 60_000, () => (existsSync(options.dbPath) ? true : undefined))
  const health = (await fetch(`http://127.0.0.1:${options.mockPort}/healthz`).then((response) => response.json())) as {
    ok: boolean
    nonce: string
  }
  if (!health.ok) fail("Entry mock is not ready")
  if (health.nonce !== manifest.nonce) fail("Entry mock nonce does not match the fixture manifest")

  const started = Date.now()
  const host = options.pageUrl ? await launchHeadless(options) : await attach(options.cdpPort!)
  const { browser, page } = host
  const result: Record<string, unknown> = {}
  try {
    const evidence = await hostEvidence(page, host.transport)
    result.evidence = evidence
    const binding = await readBinding(page, options)
    const setup = await prepareWorkspaces(binding, manifest)
    await forceDarkAndReload(page)
    const expectedEntries = manifest.workspaces.length
    await homeReady(page, 14)
    const entries = await listEntries(page)
    check(`home listed only ${entries.length} workspaces`, entries.length >= 14)
    const countText = await workspaceCountText(page)
    const brandEntry = entries.find((entry) => entry.id === setup.brandID)
    check("brand workspace is missing from the home catalog", !!brandEntry)
    check("brand title is the directory basename", brandEntry!.title.trim() !== manifest.brand.directorySearch)
    check(
      "brand title did not come from the package.json manifest",
      brandEntry!.title.trim() === manifest.brand.productName ||
        brandEntry!.title.trim() === manifest.brand.packageName,
    )
    const renamedEntry = entries.find((entry) => entry.id === setup.renamedID)
    check("renamed workspace is missing from the home catalog", !!renamedEntry)
    check("explicit project name did not win on the home catalog", renamedEntry!.title.trim() === manifest.renamed.name)

    // 1. Home: scroll reachability, search by real name and directory.
    let step = Date.now()
    const scroll = await scrollReachability(page)
    check("workspace catalog does not scroll", scroll.scrollable)
    check("last workspace is not reachable by scrolling", scroll.reachable)
    const homeShot = await shot(page, options.screenshotDir, "entry-home-dark.png")
    const brandName = brandEntry!.title.trim()
    const byName = await searchFinds(page, brandName, setup.brandID, entries.length)
    const searchShot = await shot(page, options.screenshotDir, "entry-home-search-dark.png")
    const nameCountText = await workspaceCountText(page)
    await clearSearch(page, 14)
    const byDirectory = await searchFinds(page, manifest.brand.directorySearch, setup.brandID, entries.length)
    await clearSearch(page, 14)
    const renamedByName = await searchFinds(page, manifest.renamed.name, setup.renamedID, entries.length)
    await clearSearch(page, 14)
    const renamedByDirectory = await searchFinds(
      page,
      manifest.renamed.directorySearch,
      setup.renamedID,
      entries.length,
    )
    await clearSearch(page, 14)
    result.home = {
      entries: entries.length,
      workspaceCount: countText,
      searchCount: nameCountText,
      dark: true,
      scrollable: scroll.scrollable,
      scrollReach: scroll.reachable,
      brandTitle: brandName,
      brandSource: brandEntry!.title.trim() === manifest.brand.productName ? "productName" : "package.name",
      backendManifestName: setup.namesManifestBrand,
      searchByName: byName.length > 0,
      searchByDirectory: byDirectory.length > 0,
      renamedByName: renamedByName.length > 0,
      renamedByDirectory: renamedByDirectory.length > 0,
      screenshot: homeShot,
      searchScreenshot: searchShot,
      durationMs: Date.now() - step,
    }
    if (options.stopAfter === "home") return finish(options, manifest, result, started, browser)

    // 2. Folder picker -> local draft, backend side effect limited to
    //    GET /project/current (no session).
    step = Date.now()
    const folderButton = page.locator('[data-action="new-folder-session"]').first()
    await waitFor("folder picker entry", 30_000, async () =>
      (await folderButton.count()) > 0 ? folderButton : undefined,
    )
    await folderButton.click()
    const folderDraft = page.locator('textarea[data-slot="draft"]').first()
    await waitFor("folder local draft", 60_000, async () => ((await folderDraft.count()) > 0 ? folderDraft : undefined))
    const folderStore = readStore(options.dbPath, manifest.folderPick.directory)
    const folderState = await mockState(options.mockPort)
    checkNoBackendWrites("after choosing a folder", folderStore, folderState)
    const folderText = `ENTRY_FOLDER_DRAFT ${manifest.nonce}`
    await folderDraft.fill(folderText)
    await page.evaluate(() => (document.querySelector("textarea[data-slot='draft']") as HTMLElement | null)?.blur())
    await sleep(800)
    const folderShot = await shot(page, options.screenshotDir, "entry-folder-draft-dark.png")
    const folderRoute = await page.evaluate(() => location.hash)
    check("folder draft did not open a code route", /^#code\/[^/]+\/(new|new:)/.test(folderRoute))
    result.folder = {
      draftOpened: true,
      route: folderRoute,
      noSession: true,
      noModelRequest: true,
      screenshot: folderShot,
      durationMs: Date.now() - step,
    }
    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    if (options.stopAfter === "folder") return finish(options, manifest, result, started, browser)

    // 3. History: old empty/assistant-only records stay hidden, the real user
    //    session with the same default title is shown, nothing is deleted.
    step = Date.now()
    const history = await seedHistory(binding, manifest)
    const historyID = setup.registered.find((project) => norm(project.worktree) === norm(history.directory))?.id ?? ""
    check("history workspace was not registered", !!historyID)
    // Seed the old-session reader draft before the workspace list renders.
    const oldDraftText = `ENTRY_OLD_DRAFT ${manifest.nonce}`
    await seedReaderDraft(page, history.directory, history.draftOnly.id, oldDraftText)
    await openWorkspace(page, historyID)
    const recentIDs = await waitFor("history recent list", 60_000, async () => {
      const ids = await page
        .locator("[data-session-id]")
        .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-session-id") ?? ""))
      return ids.length > 0 ? ids : undefined
    })
    check("zero-message old record is visible in the recent list", !recentIDs.includes(history.empty.id))
    check("assistant-only old record is visible in the recent list", !recentIDs.includes(history.assistantOnly.id))
    check("real user-message session with the default title is hidden", recentIDs.includes(history.real.id))
    const historyStore = readStore(options.dbPath, history.directory)
    check(
      "hidden old records were deleted from the database",
      [history.empty.id, history.assistantOnly.id, history.real.id, history.draftOnly.id].every((id) =>
        historyStore.sessions.some((session) => session.id === id),
      ),
    )
    const filtered = await listSessions(binding, history.directory, true)
    const filteredIDs = filtered.map((session) => session.id)
    check("withUserMessages API still returns an empty record", !filteredIDs.includes(history.empty.id))
    check(
      "withUserMessages API still returns an assistant-only record",
      !filteredIDs.includes(history.assistantOnly.id),
    )
    check("withUserMessages API dropped the real user session", filteredIDs.includes(history.real.id))
    const unseen = await listSessions(binding, history.directory, false)
    const emptyIDs = new Set(unseen.map((row) => row.id))
    check(
      "withUserMessages=false is not the actual complement",
      [history.empty, history.assistantOnly, history.draftOnly].every((row) => emptyIDs.has(row.id)) &&
        !emptyIDs.has(history.real.id),
    )
    await page.locator(`[data-draft-session-id="${history.draftOnly.id}"] a`).click()
    const draftRecovered = await waitFor("old session draft recovered", 15_000, async () =>
      (await page.locator('textarea[data-slot="draft"]').inputValue()) === oldDraftText ? true : undefined,
    )
    await page.evaluate((id) => {
      location.hash = `#code/${encodeURIComponent(id)}`
    }, historyID)
    await page.locator(`[data-session-id="${history.real.id}"]`).waitFor()
    const historyShot = await shot(page, options.screenshotDir, "entry-history-dark.png")
    result.history = {
      defaultTitle: history.defaultTitle,
      recentShowsReal: recentIDs.includes(history.real.id),
      hidesEmpty: !recentIDs.includes(history.empty.id),
      hidesAssistantOnly: !recentIDs.includes(history.assistantOnly.id),
      withUserMessages: {
        empty: filteredIDs.includes(history.empty.id),
        assistantOnly: filteredIDs.includes(history.assistantOnly.id),
        real: filteredIDs.includes(history.real.id),
      },
      noDeletion: true,
      oldDraft: { recovered: draftRecovered },
      screenshot: historyShot,
      durationMs: Date.now() - step,
    }
    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    if (options.stopAfter === "history") return finish(options, manifest, result, started, browser)

    // 4. Local draft on the brand workspace.
    step = Date.now()
    const brandName2 = brandEntry!.title.trim()
    await searchFinds(page, manifest.brand.directorySearch, setup.brandID, 14)
    await openWorkspace(page, setup.brandID)
    const beforeDraft = readStore(options.dbPath, manifest.brand.directory)
    const beforeState = await mockState(options.mockPort)
    checkNoBackendWrites("before New", beforeDraft, beforeState)
    const draft = await enterDraft(page)
    const draftRoute = await page.evaluate(() => location.hash)
    check("project New did not open the local draft route", /\/new$/.test(draftRoute))
    const draftText = `ENTRY_SEND ${manifest.nonce} 本地草稿`
    await draft.fill(draftText)
    const storedKey = await waitDraftStored(page, setup.brandID, draftText)
    const identity = await draftIdentity(page, draftText)
    check("draft is not an editable textarea", identity.textarea && identity.value === draftText)
    const draftShot = await shot(page, options.screenshotDir, "entry-draft-dark.png")

    const afterDraft = readStore(options.dbPath, manifest.brand.directory)
    const afterDraftState = await mockState(options.mockPort)
    checkNoBackendWrites("after opening the local draft", afterDraft, afterDraftState)

    const soulChoice = await chooseSoul(
      page,
      manifest.souls[1]!.id,
      manifest.souls.map((soul) => soul.id),
    )
    const pickerShot = await shot(page, options.screenshotDir, "entry-soul-selection-dark.png")
    const afterSoul = await draftStillSameNode(page)
    check("soul switch replaced the draft textarea", afterSoul.sameNode && afterSoul.connected)
    check("soul switch changed the draft text", afterSoul.value === draftText)
    check(
      "soul switch cleared the stored draft",
      (await page.evaluate((key) => localStorage.getItem(key), storedKey)) === draftText,
    )
    const afterSoulStore = readStore(options.dbPath, manifest.brand.directory)
    const afterSoulState = await mockState(options.mockPort)
    checkNoBackendWrites("after choosing a Soul", afterSoulStore, afterSoulState)

    // 5. Workspace round-trip, Chat round-trip and a full refresh keep the
    //    draft and the Soul choice without backend writes.
    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    await openWorkspace(page, setup.brandID)
    await enterDraft(page)
    await waitFor("draft after workspace round-trip", 30_000, async () =>
      (await page.locator('textarea[data-slot="draft"]').first().inputValue()) === draftText ? true : undefined,
    )
    const roundTripStore = readStore(options.dbPath, manifest.brand.directory)
    const roundTripState = await mockState(options.mockPort)
    checkNoBackendWrites("after a workspace round-trip", roundTripStore, roundTripState)

    await page.evaluate(() => {
      location.hash = "chat"
    })
    await waitFor("chat home", 30_000, async () =>
      (await page.evaluate(() => location.hash)) === "#chat" ? true : undefined,
    )
    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    await openWorkspace(page, setup.brandID)
    await enterDraft(page)
    await waitFor("draft after Code/Chat round-trip", 30_000, async () =>
      (await page.locator('textarea[data-slot="draft"]').first().inputValue()) === draftText ? true : undefined,
    )
    const soulAfterChat = await soulSelected(page, manifest.souls[1]!.id)
    const chatStore = readStore(options.dbPath, manifest.brand.directory)
    const chatState = await mockState(options.mockPort)
    checkNoBackendWrites("after a Code/Chat round-trip", chatStore, chatState)

    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    await page.reload({ waitUntil: "domcontentloaded" })
    await waitFor("V2 home after refresh", 60_000, async () =>
      (await page.locator("main.gui-v2-main").count()) > 0 ? true : undefined,
    )
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = "dark"
      document.documentElement.dataset.theme = document.documentElement.dataset.theme || "redcode"
    })
    await openWorkspace(page, setup.brandID)
    await enterDraft(page)
    const refreshDraft = page.locator('textarea[data-slot="draft"]').first()
    const refreshed = await waitFor("draft after refresh", 40_000, async () => {
      const value = await refreshDraft.inputValue()
      return value === draftText ? true : undefined
    })
    const soulAfterRefresh = await soulSelected(page, manifest.souls[1]!.id)
    check("the chosen Soul did not survive navigation or refresh", soulAfterChat && soulAfterRefresh)
    const refreshStore = readStore(options.dbPath, manifest.brand.directory)
    const refreshState = await mockState(options.mockPort)
    checkNoBackendWrites("after a full refresh", refreshStore, refreshState)

    result.draft = {
      route: draftRoute,
      soulOptions: soulChoice.ids,
      switchedTo: manifest.souls[1]!.id,
      soulCurrentText: soulChoice.current,
      textareaNodeStable: afterSoul.sameNode,
      textStable: afterSoul.value === draftText,
      textKeptAfterRoundTrip: true,
      textKeptAfterChat: true,
      textKeptAfterRefresh: refreshed === true,
      soulKeptAfterChat: soulAfterChat,
      soulKeptAfterRefresh: soulAfterRefresh,
      noSessionBeforeSend: true,
      noModelRequestBeforeSend: true,
      screenshot: draftShot,
      soulScreenshot: pickerShot,
      durationMs: Date.now() - step,
    }
    if (options.stopAfter === "draft") return finish(options, manifest, result, started, browser)

    // 6. First Send: one session, one user message, the chosen Soul.
    step = Date.now()
    await sendMessage(page, draftText)
    const sendMarker = `ENTRY_REPLY_OK ${manifest.nonce}`
    await waitReply(page, sendMarker, 90_000)
    const sessionID = await sessionIDOf(page)
    await waitIdle(binding, manifest.brand.directory, sessionID, 60_000)
    const sessions = await listSessions(binding, manifest.brand.directory)
    check(`first Send created ${sessions.length} sessions`, sessions.length === 1)
    const session = sessions[0]!
    check("first Send did not stay in the draft's project", session.projectID === setup.brandID)
    check("backend session soul does not match the chosen fixture Soul", session.soul === manifest.souls[1]!.id)
    const store = readStore(options.dbPath, manifest.brand.directory)
    check("first Send did not persist exactly one session", store.sessions.length === 1)
    check(
      "persisted session soul does not match the chosen fixture Soul",
      store.sessions[0]!.soul === manifest.souls[1]!.id,
    )
    const users = store.roles.filter((role) => role === "user")
    check(`first Send persisted ${users.length} user messages`, users.length === 1)
    check("first Send did not persist an assistant message", store.roles.includes("assistant"))
    const sendState = await mockState(options.mockPort)
    check("first Send did not reach the loopback model exactly once", sendState.conversationCount === 1)
    check("first Send produced an unexpected model request", sendState.unexpectedCount === 0)
    check("first Send did not run the entry script", sendState.scripts.send?.started === 1)
    const sessionShot = await shot(page, options.screenshotDir, "entry-session-dark.png")
    const rail = page.locator("#gui-v2-rail")
    const railToggle = rail.locator('[data-action="toggle-sidebar"]')
    const editor = page.locator('textarea[data-slot="draft"]')
    const openReader = await editor.elementHandle()
    await railToggle.click()
    await rail.locator(`[data-rail-session="${sessionID}"]`).waitFor()
    const expandedShot = await shot(page, options.screenshotDir, "entry-session-sidebar-dark.png")
    await railToggle.click()
    check(
      "sidebar toggle replaced the editor",
      await openReader?.evaluate((el) => el === document.querySelector('textarea[data-slot="draft"]')),
    )
    check("sidebar toggle changed the conversation", (await sessionIDOf(page)) === sessionID)
    result.sidebar = { historyVisible: true, editorPreserved: true, expandedScreenshot: expandedShot }

    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    await openWorkspace(page, setup.brandID)
    const recent = page.locator(`[data-session-id="${sessionID}"]`).first()
    await waitFor("new session in recent list", 30_000, async () => ((await recent.count()) > 0 ? true : undefined))
    const recentShot = await shot(page, options.screenshotDir, "entry-recent-dark.png")

    await page.evaluate(
      ({ projectID, sid }) => {
        location.hash = `#code/${encodeURIComponent(projectID)}/${encodeURIComponent(sid)}`
      },
      { projectID: setup.brandID, sid: sessionID },
    )
    const followText = `ENTRY_FOLLOW ${manifest.nonce}`
    await sendMessage(page, followText)
    await waitReply(page, `ENTRY_FOLLOW_OK ${manifest.nonce}`, 90_000)
    await waitIdle(binding, manifest.brand.directory, sessionID, 60_000)
    check("follow-up moved to another session", (await sessionIDOf(page)) === sessionID)
    const afterFollow = await listSessions(binding, manifest.brand.directory)
    check("follow-up created another session", afterFollow.length === 1)
    const followStore = readStore(options.dbPath, manifest.brand.directory)
    check("follow-up did not stay in the persisted session", followStore.sessions[0]!.id === sessionID)
    const followUsers = followStore.roles.filter((role) => role === "user")
    check(`follow-up persisted ${followUsers.length} user messages`, followUsers.length === 2)
    const followState = await mockState(options.mockPort)
    check("follow-up did not reach the loopback model", followState.scripts.follow?.started === 1)
    check("follow-up switched the backend soul", followStore.sessions[0]!.soul === manifest.souls[1]!.id)
    result.send = {
      sessionID,
      soul: session.soul,
      userMessages: users.length,
      assistantMessages: store.roles.filter((role) => role === "assistant").length,
      conversationRequests: sendState.conversationCount,
      titleRequests: sendState.titleCount,
      unexpectedRequests: sendState.unexpectedCount,
      recentVisible: true,
      followUpSameSession: true,
      followUpUserMessages: followUsers.length,
      recentScreenshot: recentShot,
      sessionScreenshot: sessionShot,
      durationMs: Date.now() - step,
    }

    // 7. Narrow viewport evidence.
    step = Date.now()
    await page.setViewportSize({ width: options.narrow.width, height: options.narrow.height })
    await sleep(300)
    await page.evaluate(() => {
      location.hash = "code"
    })
    await homeReady(page, 14)
    const narrowHome = await layoutOverflow(page)
    check("narrow home overflows horizontally", !narrowHome.overflow)
    const narrowHomeShot = await shot(page, options.screenshotDir, "entry-home-narrow-dark.png")
    await openWorkspace(page, setup.brandID)
    const narrowList = await layoutOverflow(page)
    check("narrow workspace list overflows horizontally", !narrowList.overflow)
    await enterDraft(page)
    const narrowDraft = await layoutOverflow(page)
    check("narrow draft overflows horizontally", !narrowDraft.overflow)
    const narrowDraftShot = await shot(page, options.screenshotDir, "entry-draft-narrow-dark.png")
    result.viewport = {
      mode: "emulated-viewport",
      transport: evidence.transport,
      note: "device metrics override; not a native window resize",
      requested: options.narrow,
      actual: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
      overflow: { home: narrowHome.overflow, list: narrowList.overflow, draft: narrowDraft.overflow },
      screenshots: [narrowHomeShot, narrowDraftShot],
      durationMs: Date.now() - step,
    }

    await finish(options, manifest, result, started, browser)
  } catch (error) {
    await browser.close().catch(() => {})
    throw error
  }
}

async function finish(
  options: Options,
  manifest: Manifest,
  result: Record<string, unknown>,
  started: number,
  browser: unknown,
) {
  await (browser as { close(): Promise<void> }).close().catch(() => {})
  const json = JSON.stringify({ ok: true, ...result, nonce: manifest.nonce, durationMs: Date.now() - started }, null, 2)
  if (options.resultPath) writeFileSync(options.resultPath, json + "\n")
  console.log(json)
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : ""
const self = path.resolve(fileURLToPath(import.meta.url))
if (entry.toLowerCase() === self.toLowerCase()) {
  await main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ ok: false, error: message.slice(0, 400) }))
    process.exitCode = 1
  })
}
