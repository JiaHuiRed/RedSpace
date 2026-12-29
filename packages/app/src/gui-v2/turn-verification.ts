import { singleCommand } from "@redcode-ai/core/composer-suggestion-policy"
import type { AssistantMessage, Part, ToolPart } from "@redcode-ai/sdk/v2/client"
import { deliverablePreviewTarget } from "./deliverable-preview-target"

export type VerificationFailure = { name: string; path?: string; line?: number }
export type TurnCheck = {
  id: string
  messageID: string
  runner: "bun" | "playwright" | "webqa"
  command?: string
  workdir?: string
  partial?: boolean
  status: "passed" | "failed" | "unknown"
  counts: { passed?: number; failed?: number; skipped?: number; flaky?: number }
  failures: VerificationFailure[]
}

type Finished = Extract<ToolPart["state"], { status: "completed" }>
const MAX_LOG = 200_000
const MAX_FAILURES = 20
const MAX_RUNS = 50
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g
const absolute = /^(?:[A-Za-z]:[\\/]|[\\/])/
const PLAYWRIGHT_START = /^(?:(?:bunx|npx|bun\s+x|pnpm\s+exec|npm\s+exec(?:\s+--)?|yarn(?:\s+exec)?)\s+)?playwright(?:\.cmd)?\s+test\b/i
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/i
const clean = (value: string) => value.replace(ansi, "").replace(/\r(?=\n)/g, "").replace(/\r/g, "\n")

function resolvePath(directory: string, workdir: string | undefined, file: string) {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(directory)
  const normalize = (value: string) => (windows ? value.replaceAll("\\", "/") : value).replace(/\/+$/, "")
  const root = normalize(directory)
  const join = (parent: string, child: string) => parent + "/" + normalize(child).replace(/^\.\//, "")
  const cwd = !workdir || workdir === "." ? root : absolute.test(workdir) ? normalize(workdir) : join(root, workdir)
  const target = absolute.test(file) ? normalize(file) : join(cwd, file)
  const compare = (value: string) => windows ? value.toLowerCase() : value
  if (!root || !compare(target).startsWith(compare(root) + "/")) return
  const path = target.slice(root.length + 1)
  const preview = deliverablePreviewTarget(directory, path)
  if (preview?.kind === "file") return preview.path
}

function numericMatch(output: string, label: string) {
  const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+)\\s+${label}(?=\\s|$)`, "gm"))]
  return matches.length ? Number(matches.at(-1)![1]) : undefined
}

function bunFailures(output: string, directory: string, workdir?: string) {
  const found: VerificationFailure[] = []
  let current: string | undefined
  let stack: { path: string; line: number } | undefined
  for (const row of output.split("\n")) {
    const header = /^\s*(.+?\.(?:test|spec)\.[cm]?[jt]sx?):\s*$/.exec(row)
    if (header) {
      current = header[1]
      stack = undefined
    }
    const location = /^\s+at (?:.*?\()?(.+?\.(?:test|spec)\.[cm]?[jt]sx?):(\d+):\d+\)?\s*$/.exec(row)
    if (location && !stack) {
      const path = resolvePath(directory, workdir, location[1]!)
      if (path) stack = { path, line: Number(location[2]) }
    }
    const fail = /^\s*\(fail\)\s+(.+?)(?:\s+\[[\d.]+(?:ms|s)\])?\s*$/.exec(row)
    if (!fail) continue
    found.push({ name: fail[1]!.slice(0, 220), path: stack?.path ?? (current && resolvePath(directory, workdir, current)), line: stack?.line })
    stack = undefined
    if (found.length === MAX_FAILURES) break
  }
  return found
}

function playwrightFailures(output: string, directory: string, workdir?: string) {
  const found: VerificationFailure[] = []
  for (const row of output.split("\n")) {
    const match = /^\s*\d+\)\s+(?:\[[^\]]+\]\s*[›>]\s*)?(.+?\.(?:spec|test)\.[cm]?[jt]sx?):(\d+):\d+\s*[›>]\s*(.*?)\s*(?:─{2,}.*)?$/.exec(row)
    if (!match || !testFile.test(match[1]!)) continue
    found.push({ name: match[3]!.slice(0, 220), path: resolvePath(directory, workdir, match[1]!), line: Number(match[2]) })
    if (found.length === MAX_FAILURES) break
  }
  return found
}

function shellCheck(part: ToolPart, state: Finished, directory: string): TurnCheck | undefined {
  // Read the actual runner report, not the assistant's prose or arbitrary shell commands.
  if (typeof state.input.command !== "string" || state.input.background === true) return
  const command = state.input.command.trim()
  const output = clean(state.output.slice(-MAX_LOG))
  const workdir = typeof state.input.workdir === "string" ? state.input.workdir : undefined
  // Compound shell recipes can change directories or mix multiple runners. Do not
  // attach their report to a guessed runner or offer an inexact rerun.
  if (!singleCommand(command)) return
  const testScript = /^(?:bun|npm|pnpm|yarn)(?:\.exe)?\s+run\s+test(?:[:\s]|$)/i.test(command)
  const bun = /^bun(?:\.exe)?\s+test(?:\s|$)/i.test(command) || (testScript && /^bun test v\d/m.test(output))
  const playwright = PLAYWRIGHT_START.test(command) ||
    (testScript && /^(?:\$|>)\s+(?:bun x |bunx |npx )?playwright test(?:\s|$)/m.test(output))
  if (!bun && !playwright) return
  const runner = playwright ? "playwright" : "bun"
  const counts = {
    passed: numericMatch(output, bun && !playwright ? "pass" : "passed"),
    failed: numericMatch(output, bun && !playwright ? "fail" : "failed"),
    skipped: numericMatch(output, bun && !playwright ? "skip" : "skipped"),
    flaky: playwright ? numericMatch(output, "flaky") : undefined,
  }
  const legacyExit = /\n<shell_metadata>\nExit code (\d+)\n<\/shell_metadata>\s*$/.exec(output)
  const exit = state.metadata.exit
  const knownFailure = typeof exit === "number" ? exit !== 0 : !!state.metadata.signal || !!legacyExit
  const normalExit = exit === 0 || exit === undefined && !output.includes("<shell_metadata>")
  return {
    id: part.id,
    messageID: part.messageID,
    runner,
    command: command.slice(0, 500),
    workdir: workdir?.slice(0, 500),
    partial: state.metadata.truncated === true || state.output.length > MAX_LOG,
    status: knownFailure || (counts.failed ?? 0) > 0 ? "failed" : normalExit && (counts.passed ?? 0) > 0 ? "passed" : "unknown",
    counts,
    failures: runner === "bun" ? bunFailures(output, directory, workdir) : playwrightFailures(output, directory, workdir),
  }
}

function webCheck(part: ToolPart, state: Finished): TurnCheck | undefined {
  if (state.output.length > MAX_LOG) return
  let results: unknown
  try { results = JSON.parse(state.output) } catch { return }
  if (!Array.isArray(results)) return
  let passed = 0
  let failed = 0
  const failures: VerificationFailure[] = []
  for (const row of results) {
    if (!row || typeof row !== "object") continue
    if (typeof row.error === "string" && typeof row.action === "string") {
      failed++
      if (failures.length < MAX_FAILURES) failures.push({ name: `${row.action}: ${row.error}`.slice(0, 220) })
    } else if (row.action === "waitFor" && row.ok === true && (row.mode === "selector" || row.mode === "url")) passed++
  }
  // A browser click/observation is not an assertion.
  if (!passed && !failed) return
  return { id: part.id, messageID: part.messageID, runner: "webqa", status: failed ? "failed" : "passed", counts: { passed, failed }, failures }
}

export function collectTurnChecks(input: {
  userMessageID: string
  directory: string
  messages: readonly AssistantMessage[]
  parts: (messageID: string) => readonly Part[]
}) {
  const checks: TurnCheck[] = []
  for (const message of input.messages) {
    if (message.parentID !== input.userMessageID) continue
    for (const part of input.parts(message.id)) {
      if (part.type !== "tool" || part.state.status !== "completed" || part.state.metadata.blocked === true) continue
      const check = part.tool === "bash" || part.tool === "shell"
        ? shellCheck(part, part.state, input.directory)
        : part.tool === "webqa_webqa_interact" ? webCheck(part, part.state) : undefined
      if (!check) continue
      if (checks.length === MAX_RUNS) checks.shift()
      checks.push(check)
    }
  }
  return checks
}

// Form a shell command only when we can keep the original config and choose one
// exact Playwright location without executing shell text taken from a log.
export function directRerun(check: TurnCheck, failure: VerificationFailure) {
  if (check.runner === "webqa" || !check.command || !failure.path) return
  if (check.workdir && check.workdir !== ".") return
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(failure.path) || failure.path.split("/").some((segment) => !segment || segment === "." || segment === "..")) return
  const bun = check.runner === "bun"
  const start = (bun ? /^bun(?:\.exe)?\s+test\b/i : PLAYWRIGHT_START).exec(check.command)?.[0]
  if (!start) return
  const args = check.command.slice(start.length).trim().split(/\s+/).filter(Boolean)
  const withValue = bun ? /^(?:--conditions|--preload|-r)$/ : /^(?:--config|--project|--browser|--workers|-c|-j)$/
  const kept: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    // Keep only known configuration literals; replace, never broaden, the test filter.
    const equal = arg.indexOf("=")
    if (equal > 0 && withValue.test(arg.slice(0, equal)) && /^[A-Za-z0-9_.:/-]+$/.test(arg.slice(equal + 1))) kept.push(arg)
    else if (withValue.test(arg)) {
      const value = args[++i]
      if (!value || !/^[A-Za-z0-9_.:/-]+$/.test(value) || value.startsWith("-")) return
      kept.push(arg, value)
    } else if (!/^[A-Za-z0-9_.][A-Za-z0-9_./:-]*\.(?:test|spec)\.[cm]?[jt]sx?(?::\d+)?$/i.test(arg)) return
  }
  if (bun) {
    // Bun scopes first to the test file, then to its reported test title.
    if (!/^[\p{L}\p{N} ._:/ >-]+$/u.test(failure.name)) return
    const namePattern = failure.name.replaceAll(".", "[.]")
    return `!${[start, ...kept, `"./${failure.path}"`, "--test-name-pattern", `"^${namePattern}$"`].join(" ")}`
  }
  if (!failure.line) return
  // Playwright parses file filters as regexes and separates the final :line suffix.
  const selector = failure.path.replaceAll(".", "[.]")
  return `!${[start, ...kept, `"${selector}:${failure.line}"`].join(" ")}`
}
