import path from "node:path"
import { Effect } from "effect"
import type { MessageID } from "./schema"
import type { MessageV2 } from "./message-v2"
import type { SessionVerification as Verification } from "./verification"
import * as Proof from "./recovery-proof"

export function hasTask(parts: MessageV2.Part[] | undefined, active: boolean) {
  return parts?.some(
    (p) =>
      p.type === "file" ||
      (p.type === "text" && !p.ignored && (!p.synthetic || (active && p.metadata?.goal_continuation === true))),
  )
}

export const tools = ["apply_patch", "edit", "write"] as const

// Treat diagnostic text as untrusted data. Only a location and a compiler code may reach the model.
function location(line: string) {
  const match =
    /^(.{1,320}?)(?:\((\d{1,7}),(\d{1,7})\)|:(\d{1,7}):(\d{1,7})):?\s+error\b(?:\s+([A-Z]{1,5}\d{2,6})\b)?/u.exec(line)
  if (!match) return
  const row = Number(match[2] ?? match[4])
  const column = Number(match[3] ?? match[5])
  if (row && column) return { path: match[1], row, column, code: match[6] }
}

export function failureReason(stderr: string, stdout: string) {
  // Package runners often print their own banner on stderr and the compiler diagnostic on stdout.
  for (const stream of [stderr, stdout]) {
    const line = stream.split(/\r?\n/).find((line) => location(line))
    if (line) return line
  }
  return stderr || stdout
}

export function target(root: string, report: Verification.Report, edited: Set<string>) {
  if (report.status !== "failed" || report.unrelated_change_warning.length) return
  const pending = report.checks.filter((check) => check.status !== "passed")
  if (pending.length !== 1) return
  const check = pending[0]
  if (check.status !== "failed" || !check.exit_code || check.exit_code < 1 || check.exit_code >= 126) return
  const point = location(check.reason ?? "")
  if (!point) return
  const file = path.relative(root, path.resolve(root, check.cwd, point.path)).replaceAll("\\", "/")
  if (!edited.has(file) || !/^[\p{L}\p{N}_./@+-]+$/u.test(file) || file.startsWith("../") || path.isAbsolute(file))
    return
  const diagnostic = { file, line: point.row, column: point.column, code: point.code }
  // injection-registry: verification-repair
  const prompt =
    "[System notice] Verification failed in a file you edited. Location data: " +
    JSON.stringify(diagnostic) +
    ". If the original request permits it and the fix is clear, make one in-place correction to that file only. Otherwise explain the blocker. The runner handles rechecking."
  if (Buffer.byteLength(prompt) <= 1024) return { file, check, prompt }
}

export function fingerprint(root: string, file: string) {
  return Effect.promise(async () => {
    const proof = Proof.prepare(root, path.resolve(root, file), null, "")
    if (proof?.identity) return (await Proof.snapshot(root, proof))?.expected
  })
}

export type Attempt = {
  userID: MessageID
  messageID: MessageID
  changes: Verification.Changes
  report: Verification.Report
  target: NonNullable<ReturnType<typeof target>>
  before: string
  phase: "fix" | "summary"
}

export function feedback(attempt: Attempt) {
  if (attempt.phase === "fix") return attempt.target.prompt
  return (
    "[System notice] The one correction attempt is over. Recheck status: " +
    attempt.report.status +
    ". Give a brief final answer with this result and any remaining blocker. No further actions."
  )
}

export function applied(parts: MessageV2.Part[]) {
  return parts.some(
    (part) =>
      part.type === "tool" &&
      tools.some((name) => part.tool === name) &&
      part.state.status === "completed" &&
      part.state.metadata?.blocked !== true,
  )
}

export function reason(report: Verification.Report) {
  if (report.status === "failed") return "verification_failed"
  if (report.status === "partial" || report.unrelated_change_warning.length) return "verification_blocked"
}

export function reconcile(original: Verification.Report, failed: Verification.Check, retry: Verification.Report) {
  const result = retry.checks[0]
  if (retry.status === "not_run" || !result)
    return { ...original, status: "partial" as const, not_run_reason: retry.not_run_reason ?? "recheck unavailable" }
  return { ...retry, checks: original.checks.map((item) => (item === failed ? result : item)) }
}

export * as VerificationRepair from "./verification-repair"
