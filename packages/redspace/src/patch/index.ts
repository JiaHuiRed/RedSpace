import { Effect, Schema } from "effect"
import * as path from "path"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import * as Log from "@redcode-ai/core/util/log"
import * as Bom from "../util/bom"

const log = Log.create({ service: "patch" })

// Core types matching the Rust implementation
export interface ApplyPatchArgs {
  patch: string
  hunks: Hunk[]
  workdir?: string
}

export type Hunk =
  | { type: "add"; path: string; contents: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; move_path?: string; chunks: UpdateFileChunk[] }

export interface UpdateFileChunk {
  old_lines: string[]
  new_lines: string[]
  context?: [number, number][]
  change_context?: string
  is_end_of_file?: boolean
}

export interface ApplyPatchAction {
  changes: Map<string, ApplyPatchFileChange>
  patch: string
  cwd: string
}

export type ApplyPatchFileChange =
  | { type: "add"; content: string }
  | { type: "delete"; content: string }
  | { type: "update"; unified_diff: string; move_path?: string; new_content: string }

export interface AffectedPaths {
  added: string[]
  modified: string[]
  deleted: string[]
}

export enum ApplyPatchError {
  ParseError = "ParseError",
  IoError = "IoError",
  ComputeReplacements = "ComputeReplacements",
  ImplicitInvocation = "ImplicitInvocation",
}

export enum MaybeApplyPatch {
  Body = "Body",
  ShellParseError = "ShellParseError",
  PatchParseError = "PatchParseError",
  NotApplyPatch = "NotApplyPatch",
}

export enum MaybeApplyPatchVerified {
  Body = "Body",
  ShellParseError = "ShellParseError",
  CorrectnessError = "CorrectnessError",
  NotApplyPatch = "NotApplyPatch",
}

function invalid(line: number, reason: string): never {
  throw new Error(`Invalid patch format at line ${line + 1}: ${reason}. No files written.`)
}

function unwrapPatch(input: string) {
  const fenced = input.match(/^```(?:diff|patch)?[ \t]*\n([\s\S]+)\n```$/)
  const body = fenced?.[1] ?? input
  const heredoc = body.match(/^(?:(?:cat|apply_?patch)\s+)?<<(['"]?)(\w+)\1[ \t]*\n([\s\S]*?)\n\2$/)
  return heredoc?.[3] ?? body
}

export function parsePatch(patchText: string): { hunks: Hunk[] } {
  const lines = unwrapPatch(patchText.replaceAll("\r\n", "\n").trim()).trim().split("\n")
  const end = lines.length - 1
  if (lines[0].trim() !== "*** Begin Patch" || lines[end].trim() !== "*** End Patch") {
    throw new Error("Invalid patch format: expected *** Begin Patch and *** End Patch around the entire patch")
  }

  const hunks: Hunk[] = []
  let i = 1
  while (i < end) {
    if (!lines[i].trim()) {
      i++
      continue
    }
    const start = i
    const header = /^\*\*\* (Add|Delete|Update) File:(.*)$/.exec(lines[i])
    if (!header) invalid(i, "expected an Add, Update or Delete File header")
    const file = header[2].trim()
    if (!file) invalid(i, "missing file path")
    i++
    if (header[1] === "Delete") {
      hunks.push({ type: "delete", path: file })
      continue
    }
    if (header[1] === "Add") {
      const added: string[] = []
      while (i < end && !lines[i].startsWith("***")) {
        if (lines[i].startsWith("+")) added.push(lines[i].slice(1))
        else if (lines[i].trim()) invalid(i, "prefix each new file line with +")
        i++
      }
      if (!added.length) invalid(start, "expected at least one + line for Add File")
      hunks.push({ type: "add", path: file, contents: added.join("\n") })
      continue
    }

    let move: string | undefined
    if (lines[i].startsWith("*** Move to:")) {
      move = lines[i].slice("*** Move to:".length).trim()
      if (!move) invalid(i, "missing Move to destination")
      i++
    }
    const chunks: UpdateFileChunk[] = []
    let changed = false
    while (i < end && !lines[i].startsWith("***")) {
      if (!lines[i]) {
        i++
        continue
      }
      // Freeform calls may omit the first @@. Keep each subsequent anchor distinct.
      const marker = lines[i].startsWith("@@")
      if (marker && !/^@@(?:\s|$)/.test(lines[i])) invalid(i, "expected a space after @@")
      if (!marker && chunks.length) invalid(i, "expected @@ before another section")
      const context = marker ? lines[i++].slice(2).trim() : ""
      const old_lines: string[] = []
      const new_lines: string[] = []
      const preserved: [number, number][] = []
      while (i < end && !lines[i].startsWith("@@") && !lines[i].startsWith("***")) {
        const line = lines[i]
        if (line && !/^[ +-]/.test(line)) {
          invalid(i, "prefix added lines with +, removed lines with - and context with a space")
        }
        if (line.startsWith("+") || line.startsWith("-")) changed = true
        if (line.startsWith(" ")) preserved.push([old_lines.length, new_lines.length])
        if (line && !line.startsWith("+")) old_lines.push(line.slice(1))
        if (line && !line.startsWith("-")) new_lines.push(line.slice(1))
        i++
      }
      const eof = lines[i]?.trimEnd() === "*** End of File"
      if (eof) i++
      if (context || old_lines.length || new_lines.length) {
        chunks.push({ old_lines, new_lines, context: preserved, change_context: context || undefined, is_end_of_file: eof || undefined })
      }
    }
    if (!changed && !move) invalid(start, "expected + or - lines for Update File")
    hunks.push({ type: "update", path: file, move_path: move, chunks })
  }
  return { hunks }
}

export function addContents(content: string) {
  return !content || content.endsWith("\n") ? content : content + "\n"
}

export type FilePlan =
  | Exclude<Hunk, { type: "update" }>
  | { type: "update"; path: string; move_path?: string; groups: UpdateFileChunk[][] }

// Each header sees the result of the last one. Sections within a header still share
// one source and one ambiguity check. Never combine a replacement, move or deletion.
export function planFiles(hunks: Hunk[], resolve: (file: string) => string) {
  const files: FilePlan[] = []
  const used = new Map<string, FilePlan>()
  for (const [index, hunk] of hunks.entries()) {
    const file = resolve(hunk.path)
    const move = hunk.type === "update" && hunk.move_path ? resolve(hunk.move_path) : undefined
    if (move === file) throw new Error("Move source and destination refer to the same file.")
    const prior = used.get(file)
    if (prior?.type === "update" && !prior.move_path && hunk.type === "update" && !move) {
      prior.groups.push(hunk.chunks)
      continue
    }
    if (prior || (move && used.has(move))) {
      throw new Error(
        `Conflicting operations at file header ${index + 1} for ${prior ? file : move}. Split the patch. No files written.`,
      )
    }
    const next: FilePlan = hunk.type === "update"
      ? { type: "update", path: file, move_path: move, groups: [hunk.chunks] }
      : { ...hunk, path: file }
    used.set(file, next)
    if (move) used.set(move, next)
    files.push(next)
  }
  return files
}

export function maybeParseApplyPatch(
  argv: string[],
):
  | { type: MaybeApplyPatch.Body; args: ApplyPatchArgs }
  | { type: MaybeApplyPatch.PatchParseError; error: Error }
  | { type: MaybeApplyPatch.NotApplyPatch } {
  const APPLY_PATCH_COMMANDS = ["apply_patch", "applypatch"]

  // Direct invocation: apply_patch <patch>
  if (argv.length === 2 && APPLY_PATCH_COMMANDS.includes(argv[0])) {
    try {
      const { hunks } = parsePatch(argv[1])
      return {
        type: MaybeApplyPatch.Body,
        args: {
          patch: argv[1],
          hunks,
        },
      }
    } catch (error) {
      return {
        type: MaybeApplyPatch.PatchParseError,
        error: error as Error,
      }
    }
  }

  // Bash heredoc form: bash -lc 'apply_patch <<"EOF" ...'
  if (argv.length === 3 && argv[0] === "bash" && argv[1] === "-lc") {
    // Simple extraction - in real implementation would need proper bash parsing
    const script = argv[2]
    const heredocMatch = script.match(/apply_patch\s*<<['"](\w+)['"]\s*\n([\s\S]*?)\n\1/)

    if (heredocMatch) {
      const patchContent = heredocMatch[2]
      try {
        const { hunks } = parsePatch(patchContent)
        return {
          type: MaybeApplyPatch.Body,
          args: {
            patch: patchContent,
            hunks,
          },
        }
      } catch (error) {
        return {
          type: MaybeApplyPatch.PatchParseError,
          error: error as Error,
        }
      }
    }
  }

  return { type: MaybeApplyPatch.NotApplyPatch }
}

// File content manipulation
interface ApplyPatchFileUpdate {
  unified_diff: string
  content: string
  bom: boolean
}

export function deriveNewContentsFromChunks(
  filePath: string,
  chunks: UpdateFileChunk[],
  originalText: string,
): ApplyPatchFileUpdate {
  return deriveUpdates(filePath, [chunks], originalText)
}

export function deriveUpdates(filePath: string, groups: UpdateFileChunk[][], originalText: string): ApplyPatchFileUpdate {
  const original = Bom.split(originalText)
  let content = original.text
  let bom = original.bom
  for (const chunks of groups) {
    if (!chunks.length) continue
    const lines = content.split("\n")
    if (lines.at(-1) === "") lines.pop()
    // Updates already terminate a missing final newline. Follow the preceding separator.
    else if (lines.at(-2)?.endsWith("\r")) lines[lines.length - 1] += "\r"
    const next = applyReplacements(lines, computeReplacements(lines, filePath, chunks))
    // The split sentinel was removed above. Every remaining blank line is real.
    if (next.length) next.push("")
    const updated = Bom.split(next.join("\n"))
    content = updated.text
    bom ||= updated.bom
  }
  return { content, bom, unified_diff: generateUnifiedDiff(original.text, content) }
}

function computeReplacements(
  raw: string[],
  filePath: string,
  chunks: UpdateFileChunk[],
): Array<[number, number, string[]]> {
  const replacements: Array<[number, number, string[]]> = []
  const matches: Match[] = []
  // Match the text, then copy context verbatim. Keep CR on each source line
  // separately so a mixed-ending file never needs a whole-file conversion.
  const originalLines = raw.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line)
  function replace(index: number, length: number, lines: string[], context?: [number, number][]) {
    const next = lines.map((line, i) => {
      const source = length ? index + Math.min(i, length - 1) : Math.max(0, index - 1)
      return raw[source]?.endsWith("\r") ? line + "\r" : line
    })
    for (const [from, to] of context ?? []) {
      if (from < length && to < next.length) next[to] = raw[index + from]
    }
    replacements.push([index, length, next])
  }

  let lineIndex = 0

  for (const chunk of chunks) {
    // Handle context-based seeking
    if (chunk.change_context) {
      const context = seekSequence(originalLines, [chunk.change_context], lineIndex)
      if (!context) {
        throw new Error(`Failed to find context '${chunk.change_context}' in ${filePath}`)
      }
      lineIndex = context.index + 1
      // With only + lines, the header itself locates the insertion.
      if (chunk.old_lines.length === 0 && chunk.new_lines.length > 0 && !chunk.is_end_of_file) {
        matches.push(context)
        replace(lineIndex, 0, chunk.new_lines)
        continue
      }
      matches.push({ ...context, anchor: true })
    }

    // Handle pure addition (no old lines)
    if (chunk.old_lines.length === 0) {
      replace(originalLines.length, 0, chunk.new_lines)
      continue
    }

    // Try to match old lines in the file
    let pattern = chunk.old_lines
    let newSlice = chunk.new_lines
    let found = seekSequence(originalLines, pattern, lineIndex, chunk.is_end_of_file)

    // Retry without trailing empty line if not found
    if (!found && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1)
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === "") {
        newSlice = newSlice.slice(0, -1)
      }
      found = seekSequence(originalLines, pattern, lineIndex, chunk.is_end_of_file)
    }

    if (!found) {
      const location = chunk.is_end_of_file ? "at the end of" : "in"
      throw new Error(`Failed to find expected lines ${location} ${filePath}:\n${chunk.old_lines.join("\n")}`)
    }
    matches.push(found)
    replace(found.index, pattern.length, newSlice, chunk.context)
    lineIndex = found.index + pattern.length
  }

  checkLocations(originalLines, filePath, matches)

  // Sort replacements by index to apply in order
  replacements.sort((a, b) => a[0] - b[0])

  return replacements
}

function applyReplacements(lines: string[], replacements: Array<[number, number, string[]]>): string[] {
  // Apply replacements in reverse order to avoid index shifting
  const result = [...lines]

  for (let i = replacements.length - 1; i >= 0; i--) {
    const [startIdx, oldLen, newSegment] = replacements[i]

    // Remove old lines
    result.splice(startIdx, oldLen)

    // Insert new lines
    for (let j = 0; j < newSegment.length; j++) {
      result.splice(startIdx + j, 0, newSegment[j])
    }
  }

  return result
}

// Normalize Unicode punctuation to ASCII equivalents (like Rust's normalize_unicode)
function normalizeUnicode(str: string): string {
  return str
    .replace(/[‘’‚‛]/g, "'") // single quotes
    .replace(/[“”„‟]/g, '"') // double quotes
    .replace(/[‐‑‒–—―]/g, "-") // dashes
    .replace(/…/g, "...") // ellipsis
    .replace(/ /g, " ") // non-breaking space
}

type Comparator = (a: string, b: string) => boolean
type Match = { index: number; pattern: string[]; compare: Comparator; anchor?: boolean }

const comparators: Comparator[] = [
  (a, b) => a === b,
  (a, b) => a.normalize("NFC") === b.normalize("NFC"),
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => normalizeUnicode(a.trim()) === normalizeUnicode(b.trim()),
]

function tryMatch(lines: string[], pattern: string[], startIndex: number, compare: Comparator, end = lines.length) {
  if (startIndex + pattern.length > end) return -1

  // KMP keeps the uniqueness check linear even for long runs of identical lines.
  const prefix = new Uint32Array(pattern.length)
  function advance(length: number, line: string): number {
    while (!compare(line, pattern[length])) {
      if (length === 0) return 0
      length = prefix[length - 1]
    }
    return length + 1
  }
  for (let i = 1; i < pattern.length; i++) prefix[i] = advance(prefix[i - 1], pattern[i])
  let length = 0
  for (let i = startIndex; i < end; i++) {
    length = advance(length, lines[i])
    if (length === pattern.length) return i + 1 - length
  }
  return -1
}

function seekSequence(lines: string[], pattern: string[], startIndex: number, eof = false): Match | undefined {
  const start = eof ? lines.length - pattern.length : startIndex
  if (!pattern.length || start < startIndex) return
  for (const compare of comparators) {
    const index = tryMatch(lines, pattern, start, compare)
    if (index !== -1) return { index, pattern, compare }
  }
}

function checkLocations(lines: string[], filePath: string, matches: Match[]) {
  // The forward pass picked the earliest positions. Any alternative must move
  // its last differing edit within the gap before the next fixed edit.
  let end = lines.length
  for (let i = matches.length - 1; i >= 0; i--) {
    const { index, pattern, compare, anchor } = matches[i]
    if (anchor) {
      // An @@ line can move without changing the edit. Keep its latest legal position.
      if (i === 0) break
      while (end > index + 1 && !compare(lines[end - 1], pattern[0])) end--
      end--
      continue
    }
    const other = tryMatch(lines, pattern, index + 1, compare, end)
    if (other !== -1) {
      throw new Error(
        `Multiple matches in ${filePath}, including lines ${index + 1}, ${other + 1}. Include distinguishing context or narrow the search with an @@ header.`,
      )
    }
    end = index
  }
}

function generateUnifiedDiff(oldContent: string, newContent: string): string {
  const oldLines = oldContent.split("\n")
  const newLines = newContent.split("\n")

  // Simple diff generation - in a real implementation you'd use a proper diff algorithm
  let diff = "@@ -1 +1 @@\n"

  // Find changes (simplified approach)
  const maxLen = Math.max(oldLines.length, newLines.length)
  let hasChanges = false

  for (let i = 0; i < maxLen; i++) {
    const oldLine = oldLines[i] || ""
    const newLine = newLines[i] || ""

    if (oldLine !== newLine) {
      if (oldLine) diff += `-${oldLine}\n`
      if (newLine) diff += `+${newLine}\n`
      hasChanges = true
    } else if (oldLine) {
      diff += ` ${oldLine}\n`
    }
  }

  return hasChanges ? diff : ""
}

class CreateConflict extends Schema.TaggedError<CreateConflict>()("CreateConflict", {
  message: Schema.String,
}) {}

export function moveConflict(target: string) {
  return new CreateConflict({
    message: `Move destination already exists: ${target}. Choose a new name or review both files before merging.`,
  })
}

// A different writer may create the destination after the batch preflight.
export const createTarget = Effect.fnUntraced(function* (
  fs: AppFileSystem.Interface,
  target: string,
  content: string,
  kind: "add" | "move",
) {
  yield* fs.ensureDir(path.dirname(target))
  yield* fs.writeFileString(target, content, { flag: "wx" }).pipe(
    Effect.catchReason("PlatformError", "AlreadyExists", () =>
      Effect.fail(kind === "move"
        ? moveConflict(target)
        : new CreateConflict({ message: `File already exists: ${target}. Read it before retrying.` })),
    ),
  )
})

// Apply hunks to filesystem
export const applyHunksToFiles = Effect.fn("Patch.applyHunksToFiles")(function* (hunks: Hunk[]) {
  if (hunks.length === 0) {
    return yield* Effect.fail(new Error("No files were modified."))
  }

  const fs = yield* AppFileSystem.Service

  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  const files = planFiles(hunks, (file) => path.resolve(file))
  const overwrites = new Set<string>()
  for (const hunk of files) {
    if (hunk.type === "add" && (yield* fs.exists(hunk.path))) overwrites.add(hunk.path)
    if (hunk.type === "update" && hunk.move_path && (yield* fs.exists(hunk.move_path)))
      return yield* Effect.fail(moveConflict(hunk.move_path))
  }
  for (const hunk of files) {
    switch (hunk.type) {
      case "add": {
        if (overwrites.has(hunk.path)) yield* fs.writeWithDirs(hunk.path, hunk.contents)
        else yield* createTarget(fs, hunk.path, hunk.contents, "add")
        added.push(hunk.path)
        log.info(`Added file: ${hunk.path}`)
        break
      }

      case "delete": {
        yield* fs.remove(hunk.path)
        deleted.push(hunk.path)
        log.info(`Deleted file: ${hunk.path}`)
        break
      }

      case "update": {
        const originalText = yield* fs.readFileString(hunk.path)
        const fileUpdate = deriveUpdates(hunk.path, hunk.groups, originalText)

        if (hunk.move_path) {
          yield* createTarget(fs, hunk.move_path, Bom.join(fileUpdate.content, fileUpdate.bom), "move")
          yield* fs.remove(hunk.path)
          modified.push(hunk.move_path)
          log.info(`Moved file: ${hunk.path} -> ${hunk.move_path}`)
        } else {
          yield* fs.writeWithDirs(hunk.path, Bom.join(fileUpdate.content, fileUpdate.bom))
          modified.push(hunk.path)
          log.info(`Updated file: ${hunk.path}`)
        }
        break
      }
    }
  }

  return { added, modified, deleted } satisfies AffectedPaths
})

// Main patch application function
export const applyPatch = Effect.fn("Patch.applyPatch")(function* (patchText: string) {
  const { hunks } = parsePatch(patchText)
  return yield* applyHunksToFiles(hunks)
})

type MaybeApplyPatchVerifiedResult =
  | { type: MaybeApplyPatchVerified.Body; action: ApplyPatchAction }
  | { type: MaybeApplyPatchVerified.CorrectnessError; error: Error }
  | { type: MaybeApplyPatchVerified.NotApplyPatch }

// Effectful verified-parse: needs AppFileSystem.Service to read existing files
export const maybeParseApplyPatchVerified = Effect.fn("Patch.maybeParseApplyPatchVerified")(function* (
  argv: string[],
  cwd: string,
) {
  // Detect implicit patch invocation (raw patch without apply_patch command)
  if (argv.length === 1) {
    try {
      parsePatch(argv[0])
      return {
        type: MaybeApplyPatchVerified.CorrectnessError,
        error: new Error(ApplyPatchError.ImplicitInvocation),
      } satisfies MaybeApplyPatchVerifiedResult
    } catch {
      // Not a patch, continue
    }
  }

  const result = maybeParseApplyPatch(argv)

  switch (result.type) {
    case MaybeApplyPatch.Body: {
      const fs = yield* AppFileSystem.Service
      const args = result.args
      const effectiveCwd = args.workdir ? path.resolve(cwd, args.workdir) : cwd
      const changes = new Map<string, ApplyPatchFileChange>()

      let files: FilePlan[]
      try {
        files = planFiles(args.hunks, (file) => path.resolve(effectiveCwd, file))
      } catch (error) {
        return { type: MaybeApplyPatchVerified.CorrectnessError, error: error as Error } satisfies MaybeApplyPatchVerifiedResult
      }
      for (const hunk of files) {
        const resolvedPath = hunk.type === "update" ? hunk.move_path ?? hunk.path : hunk.path
        if (hunk.type === "update" && hunk.move_path && (yield* fs.exists(resolvedPath))) {
          return {
            type: MaybeApplyPatchVerified.CorrectnessError,
            error: moveConflict(resolvedPath),
          } satisfies MaybeApplyPatchVerifiedResult
        }

        switch (hunk.type) {
          case "add":
            changes.set(resolvedPath, {
              type: "add",
              content: hunk.contents,
            })
            break

          case "delete": {
            const deletePath = hunk.path
            const content = yield* fs.readFileString(deletePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (content === undefined) {
              return {
                type: MaybeApplyPatchVerified.CorrectnessError,
                error: new Error(`Failed to read file for deletion: ${deletePath}`),
              } satisfies MaybeApplyPatchVerifiedResult
            }
            changes.set(resolvedPath, {
              type: "delete",
              content,
            })
            break
          }

          case "update": {
            const updatePath = hunk.path
            const originalText = yield* fs
              .readFileString(updatePath)
              .pipe(
                Effect.catch((cause) =>
                  Effect.succeed(new Error(`Failed to read file ${updatePath}: ${cause}`, { cause })),
                ),
              )
            if (originalText instanceof Error) {
              return {
                type: MaybeApplyPatchVerified.CorrectnessError,
                error: originalText,
              } satisfies MaybeApplyPatchVerifiedResult
            }
            try {
              const fileUpdate = deriveUpdates(updatePath, hunk.groups, originalText)
              changes.set(resolvedPath, {
                type: "update",
                unified_diff: fileUpdate.unified_diff,
                move_path: hunk.move_path,
                new_content: fileUpdate.content,
              })
            } catch (error) {
              return {
                type: MaybeApplyPatchVerified.CorrectnessError,
                error: error as Error,
              } satisfies MaybeApplyPatchVerifiedResult
            }
            break
          }
        }
      }

      return {
        type: MaybeApplyPatchVerified.Body,
        action: {
          changes,
          patch: args.patch,
          cwd: effectiveCwd,
        },
      } satisfies MaybeApplyPatchVerifiedResult
    }

    case MaybeApplyPatch.PatchParseError:
      return {
        type: MaybeApplyPatchVerified.CorrectnessError,
        error: result.error,
      } satisfies MaybeApplyPatchVerifiedResult

    case MaybeApplyPatch.NotApplyPatch:
      return { type: MaybeApplyPatchVerified.NotApplyPatch } satisfies MaybeApplyPatchVerifiedResult
  }
})

export * as Patch from "."
