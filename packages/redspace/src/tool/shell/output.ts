import { Effect, Stream } from "effect"
import * as Log from "@redcode-ai/core/util/log"
import { appendFile, stat } from "node:fs/promises"
import type { Truncate } from "../truncate"
import type { Limits } from "./prompt"
import { bunTest } from "./bun-test"
import { JSON_LIMIT, jsonPreview } from "./json-preview"

export const PREVIEW_BYTES = 8 * 1024
const APPEND_BYTES = 64 * 1024
const log = Log.create({ service: "shell-output" })

// The window may start in a multi-byte character. Never introduce a replacement
// character at that boundary, including for a single line without a newline.
export function suffix(text: string, bytes: number) {
  if (Buffer.byteLength(text) <= bytes) return text
  const buf = Buffer.from(text.slice(-bytes))
  let start = buf.length - bytes
  while ((buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString("utf8")
}

const diagnostic =
  /\b(?:\w*error\w*|warn(?:ing)?s?|fail(?:ed|ure|ures)?|fatal|panic|exception|traceback|conflict|denied|not found)\b|错误|失败|警告|异常|冲突|^diff --git |^(?:UU|AA|DD|AU|UA|DU|UD) /i

function successPreview(lines: string[], command: string) {
  const head = /^\s*git(?:\.exe)?\s+(?:diff|show)\b/i.test(command) ? 20 : 12
  const end = lines.length - (lines.at(-1) === "" ? 1 : 0) - 10
  if (end <= head) return

  // Keep two lines around diagnostics and merge overlapping ranges. Only
  // replace whole gaps, so the counts refer directly to the saved file.
  const kept = lines.slice(0, head)
  let start = head
  function keep(from: number, to: number) {
    if (from - start >= 4) {
      kept.push(`... (${from - start} lines omitted)`)
      start = from
    }
    while (start < to) kept.push(lines[start++])
  }
  for (let i = head - 2; i < end + 2; i++) {
    if (diagnostic.test(lines[i])) keep(i - 2, i + 3)
  }
  keep(end, lines.length)
  if (kept.length < lines.length) return kept.join("\n")
}

export function capture(
  limits: Limits,
  truncate: Pick<Truncate.Interface, "write">,
  progress: (preview: string) => Effect.Effect<void>,
  command = "",
  consumer: "model" | "program" = "model",
) {
  const tests = bunTest(command, Math.min(PREVIEW_BYTES, limits.maxBytes))
  let json: boolean | undefined = tests || consumer === "program" || !command ? false : undefined
  let recent = ""
  let size = 0
  let total = 0
  let file: string | undefined
  let failed = false
  let incomplete = false
  let pending = ""
  let pendingBytes = 0
  let dirty = false
  let previous = ""
  let progressBytes = 0
  let updates = 0
  let savedBytes = 0
  const budget = Math.min(PREVIEW_BYTES, limits.maxBytes)

  const preview = () =>
    total <= budget || budget < 6 ? suffix(recent, budget) : "...\n\n" + suffix(recent, budget - 5)

  const publish = Effect.fnUntraced(function* () {
    if (!dirty) return
    dirty = false
    const next = preview()
    if (next === previous) return
    yield* progress(next)
    previous = next
    progressBytes += Buffer.byteLength(next)
    updates++
  })

  // Only one batch in flight. Failure is sticky: never retry a partial write or
  // advertise the surviving prefix as a complete log. Keep draining the pipe.
  const flush = Effect.fnUntraced(function* () {
    if (!pendingBytes) return
    const target = file
    const batch = pending
    const bytes = pendingBytes
    pending = ""
    pendingBytes = 0
    const saved = yield* (
      target ? Effect.promise(() => appendFile(target, batch)).pipe(Effect.as(target)) : truncate.write(batch)
    ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    file = saved
    if (saved) savedBytes += bytes
    failed = !saved
  }, Effect.uninterruptible)

  const push = Effect.fnUntraced(function* (chunk: string) {
    if (!chunk) return
    tests?.push(chunk)
    const first = total === 0
    const bytes = Buffer.byteLength(chunk)
    total += bytes
    size += bytes
    recent += chunk
    dirty = true
    if (!failed && !file && total > limits.maxBytes) {
      pending = recent
      pendingBytes = size
      yield* flush()
    } else if (file) {
      pending += chunk
      pendingBytes += bytes
      if (pendingBytes >= APPEND_BYTES) yield* flush()
    }
    // Keep a bounded JSON candidate in the existing window. Never reopen a spill to build a preview.
    if (total > JSON_LIMIT || failed) json = false
    // Inspect the prefix once, after small writes have coalesced. Ordinary [INFO] logs keep the short window.
    if (json === undefined && total >= 2048) json = /^\s*(?:\{\s*"|\[\s*(?:[{"\[\d-]|true|false|null))/.test(recent)
    if (!json && size > limits.maxBytes * 2) {
      json = false
      recent = suffix(recent, limits.maxBytes)
      size = Buffer.byteLength(recent)
    }
    if (!first) return
    yield* publish()
    // A trailing tick also shows the last burst before a long, silent build.
    yield* Effect.forkScoped(Effect.forever(Effect.sleep("1 second").pipe(Effect.andThen(publish()))))
  })

  const read = <E>(stream: Stream.Stream<string, E>) =>
    Stream.runForEach(stream, push).pipe(
      Effect.scoped,
      Effect.onExit((exit) => {
        incomplete = exit._tag === "Failure"
        return flush()
      }),
    )

  const finish = Effect.fnUntraced(function* (exit?: number | null) {
    const window = suffix(recent, limits.maxBytes)
    const lines = window.split("\n")
    const text = lines.length <= limits.maxLines ? window : lines.slice(-limits.maxLines).join("\n")
    const hard = total > limits.maxBytes || text !== recent
    const eligible = !hard && !incomplete && exit === 0 && total >= 2048
    const candidate = eligible ? (tests ? tests.summary(exit) : successPreview(lines, command)) : undefined
    // Reserve room for the recovery notice before writing; check the actual path below.
    const target = total * 0.75
    const worthSaving = candidate && Buffer.byteLength(candidate) + 128 <= target
    if ((hard || worthSaving) && !file && !failed) {
      pending = recent
      pendingBytes = size
      yield* flush()
    }
    if (file) {
      // An external cleanup or a rotation between appends can remove the prefix.
      const path = file
      const written = yield* Effect.promise(() =>
        stat(path).then(
          (info) => info.size,
          () => -1,
        ),
      )
      if (written !== total) {
        file = undefined
        failed = true
      }
    }
    const summary = hard && file && !incomplete ? tests?.summary(exit) : undefined
    const compact =
      summary &&
      summary.split("\n").length <= limits.maxLines &&
      Buffer.byteLength(summary) + 64 < Buffer.byteLength(text)
        ? summary
        : undefined
    const notice = !file
      ? "The full output could not be saved to disk."
      : incomplete
        ? "Partial output saved to: " + file
        : "Full output saved to: " + file
    const bun = "Bun test (passing cases omitted). "
    const sample = hard && json && file && !incomplete && exit === 0 ? jsonPreview(recent) : undefined
    const optional = sample
      ? `JSON sample (first, last and up to 3 error-like rows per array, not exhaustive). ${notice}\n${sample}`
      : file && worthSaving
        ? (tests ? bun : "") + notice + "\n\n" + candidate
        : undefined
    // A JSON sample competes with the tail the model would otherwise see, not the full file.
    const previewLimit = sample ? Math.min(4096, Buffer.byteLength(text) * 0.75) : target
    const shortened =
      optional && Buffer.byteLength(optional) <= previewLimit && optional.split("\n").length <= limits.maxLines
        ? optional
        : undefined
    if (hard || worthSaving) {
      // Logical payload counts, not physical disk I/O. Never log command contents.
      log.info("shell.output", {
        outputBytes: total,
        savedBytes,
        progressBytes,
        updates,
        failed,
        incomplete,
        ...(sample && shortened && { jsonPreviewBytes: Buffer.byteLength(shortened) }),
      })
    }
    const truncated = hard || !!shortened
    return {
      output:
        shortened ??
        (compact
          ? bun + notice + "\n\n" + compact
          : hard
            ? "...output truncated...\n\n" + notice + "\n\n" + text
            : text),
      metadata: {
        output: preview(),
        truncated,
        ...((hard && failed) || incomplete ? { outputSaveFailed: true } : {}),
        ...(incomplete ? { interrupted: true } : {}),
        ...(truncated && file && !incomplete ? { outputPath: file } : {}),
        ...(file && incomplete ? { partialOutputPath: file } : {}),
      },
    }
  })

  return { read, publish, finish }
}

export * as ShellOutput from "./output"
