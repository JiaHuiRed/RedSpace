#!/usr/bin/env node
// GUI V2 session workflow -- isolated test home + scratch Git project.
//
// Every path is resolved and checked against <repo>/.redcode/temp before any
// write. The run root must be a direct child named gui-v2-workflow-*, so this
// script can never initialize Git (or write files) in the repository root or
// the real user home. It never reads or copies the caller's real config.
//
// Creates:
//   <root>/test-home/.git                        independent Git root (default project)
//   <root>/test-home/.redcode/redcode.jsonc      loopback model + scoped permissions
//   <root>/fixture-project/.git                  independent Git root (Code fixture)
//   <root>/fixture-project/notes/workflow-read-note.md
//
// Permission contract used by the replay:
//   read  notes/workflow-read-note.md  ask   (frontend must allow once)
//   edit  notes/workflow-edit.txt      ask   (frontend must allow once)
//   question                           allow (interactive question dock)
// Everything else stays on the core defaults; no secret is written anywhere.
//
// Usage:
//   node workflow-bootstrap.mjs --root <absolute .redcode/temp/gui-v2-workflow-...> \
//     --mock-port <port> [--nonce <text>] [--force-config]
import { realpathSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

function parse(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) out[key] = true
    else {
      out[key] = next
      i++
    }
  }
  return out
}

const options = parse(process.argv.slice(2))
const mockPort = Number(options["mock-port"])
if (!options.root || !Number.isInteger(mockPort) || mockPort < 1 || mockPort > 65535) {
  console.error(
    "usage: node workflow-bootstrap.mjs --root <absolute path> --mock-port <port> [--nonce <text>] [--force-config]",
  )
  process.exit(2)
}
const nonce = typeof options.nonce === "string" ? options.nonce : "gui-v2-workflow"
const fixtureDir = path.dirname(fileURLToPath(import.meta.url))
const repo = realpathSync(path.resolve(fixtureDir, "../../../.."))
const scratch = realpathSync(path.join(repo, ".redcode", "temp"))
const root = path.resolve(options.root)
const parent = realpathSync(path.dirname(root))
const inside = (child, base) => {
  const relative = path.relative(base, child)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

if (parent !== scratch && !inside(parent, scratch)) throw Error(`Run root must live under ${scratch}`)
if (!/^gui-v2-workflow-[^\\/]+$/i.test(path.basename(root))) throw Error("Run root must be named gui-v2-workflow-*")
if (existsSync(root)) {
  const real = realpathSync(root)
  if (real !== root) throw Error(`Run root resolves elsewhere: ${real}`)
  if (!inside(real, scratch)) throw Error(`Run root escapes ${scratch}`)
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" })
  if (result.status !== 0) {
    throw Error(`git ${args.join(" ")} failed in ${cwd}\n${result.stderr || result.stdout}`)
  }
  return result.stdout
}

function ensureGit(worktree, files) {
  mkdirSync(worktree, { recursive: true })
  const real = realpathSync(worktree)
  if (!inside(real, root)) throw Error(`Fixture directory escapes the run root: ${real}`)
  if (existsSync(path.join(real, ".git"))) {
    const gitDir = realpathSync(path.join(real, ".git"))
    if (!inside(gitDir, real)) throw Error(`Fixture Git dir escapes its worktree: ${gitDir}`)
  } else {
    git(real, ["init", "-q"])
  }
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(real, name)
    mkdirSync(path.dirname(target), { recursive: true })
    if (!existsSync(target)) writeFileSync(target, content)
  }
  // Explicit paths only: .redcode runtime data must never be staged by a
  // catch-all add in a directory that also holds database/profile state.
  git(real, ["add", "--", ...Object.keys(files)])
  const hasHead = spawnSync("git", ["-C", real, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" }).status === 0
  if (!hasHead) {
    git(real, [
      "-c",
      "user.name=GUI V2 Workflow Fixture",
      "-c",
      "user.email=fixture@local.invalid",
      "commit",
      "-q",
      "--no-gpg-sign",
      "-m",
      "fixture",
    ])
  }
}

const testHome = path.join(root, "test-home")
const project = path.join(root, "fixture-project")

ensureGit(testHome, {
  ".gitignore": ".redcode/data/\n.redcode/desktop-profile/\n.redcode/log/\n.redcode/state/\n.redcode/tmp/\n",
  "README.md": "GUI V2 session workflow test home. Nothing here belongs to the real user profile.\n",
})
ensureGit(project, {
  "README.md": "GUI V2 session workflow fixture project. Nothing here belongs to the real repository.\n",
  "notes/workflow-read-note.md": [
    "# Workflow read fixture",
    "",
    `workflow-marker: ${nonce}`,
    "",
    "This note contains no secrets. The replay asks permission before reading it.",
    "",
  ].join("\n"),
  "notes/keep.txt": "fixture file used only for the scratch project shape\n",
})

const config = {
  $schema: "https://redcode.dev/config.json",
  model: "wf-mock/workflow-mock",
  small_model: "wf-mock/workflow-mock",
  permission: {
    read: { "notes/workflow-read-note.md": "ask" },
    edit: { "notes/workflow-edit.txt": "ask" },
    question: "allow",
  },
  provider: {
    "wf-mock": {
      name: "Workflow Local Mock",
      npm: "@ai-sdk/openai-compatible",
      options: {
        baseURL: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: "local-workflow-no-secret",
      },
      models: {
        "workflow-mock": {
          name: "Workflow Mock",
          attachment: false,
          reasoning: false,
          tool_call: true,
          limit: { context: 65536, output: 4096 },
        },
      },
    },
  },
}
// core Global.Path.config is <home>/.redcode itself, so the default loader
// looks for <home>/.redcode/redcode.jsonc -- not a config/ subdir.
const configDir = path.join(testHome, ".redcode")
mkdirSync(configDir, { recursive: true })
const configPath = path.join(configDir, "redcode.jsonc")
if (existsSync(configPath) && !options["force-config"]) {
  const existing = JSON.parse(readFileSync(configPath, "utf8"))
  const existingBase = existing?.provider?.["wf-mock"]?.options?.baseURL
  if (existingBase !== `http://127.0.0.1:${mockPort}/v1`) {
    throw Error(`Existing config is not the workflow mock for port ${mockPort}: ${configPath} (pass --force-config)`)
  }
}
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n")
mkdirSync(path.join(testHome, ".redcode", "data"), { recursive: true })
mkdirSync(path.join(root, "output"), { recursive: true })

const parsed = JSON.parse(readFileSync(configPath, "utf8"))
if (parsed.provider["wf-mock"].options.baseURL !== `http://127.0.0.1:${mockPort}/v1`) {
  throw Error("Workflow mock provider config was not written as expected")
}

console.log(
  JSON.stringify(
    {
      root,
      testHome: realpathSync(testHome),
      fixtureProject: realpathSync(project),
      fixtureHomeGit: realpathSync(path.join(testHome, ".git")),
      fixtureProjectGit: realpathSync(path.join(project, ".git")),
      mockBaseURL: parsed.provider["wf-mock"].options.baseURL,
      model: parsed.model,
      nonce,
      readNote: "notes/workflow-read-note.md",
      editTarget: "notes/workflow-edit.txt",
      env: {
        REDCODE_TEST_HOME: testHome,
        REDCODE_DB: path.join(testHome, ".redcode", "data", "redcode.db"),
      },
    },
    null,
    2,
  ),
)
