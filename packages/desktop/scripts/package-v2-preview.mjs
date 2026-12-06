import { build, Platform } from "electron-builder"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// Local Windows GUI V2 preview: one fixed stage, one fixed current slot.
// All old package directories (audit-delivery, ...) stay untouched. The stage
// is verified from the real app.asar, including a real Node sidecar listener,
// before it replaces current and the public Start-V2.cmd points at it.
if (process.platform !== "win32") throw new Error("The V2 preview is a local Windows build.")
const require = createRequire(import.meta.url)
const projectDir = fileURLToPath(new URL("../", import.meta.url))
const previewDir = join(projectDir, "dist", "gui-v2-preview")
const currentDir = join(previewDir, "current")
const stageDir = join(previewDir, ".stage")
const previousDir = join(previewDir, ".previous")
const publicLauncherPath = join(previewDir, "Start-V2.cmd")
const verifyDir = join(stageDir, ".verify")
const asar = require(require.resolve("@electron/asar", { paths: [projectDir] }))
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(".", "")

if (!existsSync(join(projectDir, "out", "renderer", "v2.html"))) {
  throw new Error("out/renderer/v2.html is missing; run `bun run build` (package:v2-preview) first.")
}

async function listAsarFiles(archive) {
  const files = new Map()
  for (const raw of asar.listPackage(archive)) {
    const clean = raw.replace(/^[\\/]+/, "")
    try {
      const info = asar.statFile(archive, clean)
      if (info && typeof info.size === "number") files.set(raw.replaceAll("\\", "/").replace(/^\/+/, ""), info.size)
    } catch {
      // listPackage also lists directories; they have no file stat.
    }
  }
  return files
}

function readAsarFile(archive, relative) {
  return asar.extractFile(archive, join(...relative.split("/")))
}

async function extractMain(archive, files) {
  let count = 0
  for (const relative of files.keys()) {
    if (!relative.startsWith("out/main/")) continue
    const target = join(verifyDir, "main", ...relative.slice("out/main/".length).split("/"))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, readAsarFile(archive, relative))
    count++
  }
  return count
}

function sanitizedEnv(extra) {
  const allow = [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "ALLUSERSPROFILE",
    "PUBLIC",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "OS",
    "PSMODULEPATH",
    "LANG",
    "TZ",
  ]
  const env = {}
  for (const key of allow) if (process.env[key] !== undefined) env[key] = process.env[key]
  return { ...env, ...extra }
}

function runSidecarSmoke(mainDir, home) {
  const db = join(home, ".redcode", "data", "redcode.db")
  mkdirSync(join(home, "tmp"), { recursive: true })
  mkdirSync(dirname(db), { recursive: true })
  for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
    mkdirSync(join(home, key.toLowerCase()), { recursive: true })
  }
  const env = sanitizedEnv({
    REDCODE_TEST_HOME: home,
    REDCODE_DB: db,
    REDCODE_CLIENT: "desktop",
    REDCODE_DISABLE_MODELS_FETCH: "1",
    REDCODE_DISABLE_DEFAULT_PLUGINS: "1",
    REDCODE_DISABLE_PLUGIN_DEP_INSTALL: "1",
    REDCODE_DISABLE_PROJECT_CONFIG: "1",
    REDCODE_DISABLE_AUTOUPDATE: "1",
    REDCODE_DISABLE_SHARE: "true",
    REDCODE_NETLOG: "0",
    TMP: join(home, "tmp"),
    TEMP: join(home, "tmp"),
    XDG_DATA_HOME: join(home, "xdg_data_home"),
    XDG_STATE_HOME: join(home, "xdg_state_home"),
    XDG_CONFIG_HOME: join(home, "xdg_config_home"),
    XDG_CACHE_HOME: join(home, "xdg_cache_home"),
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  })
  const evalScript = [
    `const { Database, Log, Server } = await import(${JSON.stringify(pathToFileURL(join(mainDir, "node.js")).href)});`,
    `await Log.init({ level: "WARN" });`,
    `const norm = (value) => String(value).replaceAll("\\\\", "/").toLowerCase();`,
    `if (norm(Database.getPath()) !== norm(process.env.REDCODE_DB)) throw new Error("Packaged sidecar DB mismatch");`,
    `Database.Client();`,
    `const listener = await Server.listen({ hostname: "127.0.0.1", port: 0 });`,
    `const response = await fetch(new URL("/path", listener.url));`,
    `if (!response.ok) throw new Error("Packaged sidecar HTTP " + response.status);`,
    `const info = await response.json();`,
    `if (norm(info.home) !== norm(process.env.REDCODE_TEST_HOME)) throw new Error("Packaged sidecar home mismatch");`,
    `await listener.stop();`,
    `console.log("sidecar-smoke-ok " + listener.port);`,
    `process.exit(0);`,
  ].join("\n")
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", evalScript], {
    cwd: home,
    env,
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true,
  })
  if (result.status !== 0) {
    throw new Error(
      `Packaged Node sidecar smoke failed: ${(result.stderr || result.stdout || result.error?.message || result.status).toString().slice(-2000)}`,
    )
  }
}

async function verifyStage() {
  const archive = join(stageDir, "win-unpacked", "resources", "app.asar")
  for (const target of [join(stageDir, "win-unpacked", "RedSpace Dev.exe"), archive]) {
    if (!existsSync(target)) throw new Error(`electron-builder produced no ${target}`)
  }
  const files = await listAsarFiles(archive)
  const required = [
    "out/renderer/v2.html",
    "out/preload/index.js",
    "out/main/index.js",
    "out/main/sidecar.js",
    "out/main/node.js",
  ]
  for (const relative of required) {
    if (!files.has(relative)) throw new Error(`app.asar is missing ${relative}`)
    if (sha256(await readFile(join(projectDir, ...relative.split("/")))) !== sha256(readAsarFile(archive, relative))) {
      throw new Error(`app.asar ${relative} differs from the built out/ file`)
    }
  }
  const html = readAsarFile(archive, "out/renderer/v2.html").toString("utf8")
  const { version } = JSON.parse(await readFile(join(projectDir, "package.json"), "utf8"))
  if (
    JSON.parse(readAsarFile(archive, "package.json")).version !== version ||
    !html.includes(`RedSpace v${version}</title>`)
  )
    throw new Error("Packaged app or V2 window title differs from the desktop version.")
  const missingRefs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((value) => value && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value))
    .map((value) => value.split(/[?#]/, 1)[0].replace(/^\.\//, "").replace(/^\//, ""))
    .filter(Boolean)
    .filter((ref) => !files.has(`out/renderer/${ref}`))
  if (missingRefs.length) throw new Error(`v2.html references missing renderer files: ${missingRefs.join(", ")}`)

  const preload = readAsarFile(archive, "out/preload/index.js").toString("utf8")
  if (!preload.includes('exposeInMainWorld("api"')) throw new Error("app.asar preload does not expose window.api")
  const sidecar = readAsarFile(archive, "out/main/sidecar.js").toString("utf8")
  if (!sidecar.includes('import("./node.js")')) throw new Error("app.asar sidecar does not import the Node core")
  const node = readAsarFile(archive, "out/main/node.js")
  if (node.length < 10_000_000) throw new Error(`app.asar Node core is unexpectedly small: ${node.length} bytes`)

  await rm(verifyDir, { recursive: true, force: true })
  const extracted = await extractMain(archive, files)
  const expected = [...files.keys()].filter((relative) => relative.startsWith("out/main/")).length
  if (extracted !== expected) throw new Error("Node sidecar extraction count mismatch")
  runSidecarSmoke(join(verifyDir, "main"), join(verifyDir, "home"))
  await rm(verifyDir, { recursive: true, force: true })

  return {
    stamp,
    createdAt: new Date().toISOString(),
    app: { productName: "RedSpace Dev", appId: "ai.redcode.desktop.dev", version },
    asar: { sha256: sha256(await readFile(archive)), entries: files.size },
    renderer: { entry: "out/renderer/v2.html", sha256: sha256(readAsarFile(archive, "out/renderer/v2.html")) },
    preload: { entry: "out/preload/index.js", sha256: sha256(readAsarFile(archive, "out/preload/index.js")) },
    sidecar: { entry: "out/main/node.js", sha256: sha256(node), size: node.length, smoke: true },
  }
}

async function main() {
  if (existsSync(previousDir)) {
    throw new Error(
      `Unknown previous-package residue at ${previousDir}; current was not touched. Inspect and remove it before packaging.`,
    )
  }
  await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  try {
    await build({
      projectDir,
      targets: Platform.WINDOWS.createTarget("dir"),
      publish: "never",
      config: {
        appId: "ai.redcode.desktop.dev",
        productName: "RedSpace Dev",
        electronDist: dirname(require("electron")),
        electronVersion: require("electron/package.json").version,
        electronLanguages: ["zh-CN", "en-US"],
        npmRebuild: false,
        files: ["out/**/*", "resources/**/*"],
        extraResources: [{ from: "resources/icons", to: "icons" }],
        directories: { output: stageDir, buildResources: "resources" },
        win: { icon: "resources/icons/icon.ico", signExecutable: false },
      },
    })
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    throw error
  }

  let report
  try {
    report = await verifyStage()
    await writeFile(join(stageDir, "v2-preview.json"), JSON.stringify(report, null, 2) + "\n")
    await writeFile(
      join(stageDir, "Start-V2.cmd"),
      '@echo off\r\nstart "" "%~dp0win-unpacked\\RedSpace Dev.exe" --gui-v2 --trial\r\n',
      "ascii",
    )
    // The verify directory must never ride into current.
    if (existsSync(verifyDir)) throw new Error(`Verification residue still exists: ${verifyDir}`)
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    throw error
  }

  let moved = false
  try {
    if (existsSync(currentDir)) {
      try {
        await rename(currentDir, previousDir)
      } catch (error) {
        throw new Error(
          `Cannot replace ${currentDir}; close the running V2 preview and retry. ${error instanceof Error ? error.message : error}`,
        )
      }
      moved = true
    }
    await rename(stageDir, currentDir)
    await writeFile(
      publicLauncherPath,
      '@echo off\r\nstart "" "%~dp0current\\win-unpacked\\RedSpace Dev.exe" --gui-v2 --trial\r\n',
      "ascii",
    )
    if (moved) {
      try {
        await rm(previousDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch (error) {
        console.warn(
          `[warn] remove previous slot failed: ${previousDir}: ${error instanceof Error ? error.message : error}`,
        )
      }
    }
  } catch (error) {
    if (moved && existsSync(previousDir)) {
      if (!existsSync(currentDir)) {
        await rename(previousDir, currentDir).catch(() => {})
      }
      if (existsSync(previousDir)) {
        console.warn(
          `[warn] previous good package left at ${previousDir}; current was not deleted. Inspect it before the next package run.`,
        )
      }
    }
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    throw error
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        package: currentDir,
        publicLauncher: publicLauncherPath,
        asarSha256: report.asar.sha256,
        nodeCoreSha256: report.sidecar.sha256,
        entries: report.asar.entries,
      },
      null,
      2,
    ),
  )
}

await main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exitCode = 1
})
