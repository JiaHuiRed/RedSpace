import { tool, type ToolContext } from "@redcode-ai/plugin"
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"

// Memory V4.1 pilot. Load from the project's .redcode/tool directory.
// docs/notes/proposed/architecture/2026-12-01-memory-v4-1.md
const MAX_QUERY_BYTES = 256
const MAX_OUTPUT_BYTES = 2048
const MAX_SOURCE_BYTES = 1024 * 1024
const MAX_HITS = 3
const PROJECT_DOCS = ["docs/notes", "specs"]
const PROJECT_ENTRIES = ["README.md", "MANUAL.md"]
const EFFECT_FILES = ["dist/Effect.d.ts", "dist/Scope.d.ts"]
const NOTE_STATUS = /^(?:docs\/notes\/)(implemented|proposed|rejected|archived)\//
const HISTORY_QUERY = /历史|旧版|旧方案|否决|histor(?:y|ical)|archived|rejected/iu
const RETIREMENT = /退役|停用|撤回|弃用|已下线|\b(?:retired|deprecated|superseded)\b/iu

type Candidate = { file: string; label: string; status?: string }
type Hit = Candidate & {
  heading: string
  line: number
  end: number
  text: string
  score: number
  versionMatch?: boolean
}

const slash = (value: string) => value.split(path.sep).join("/")
const exists = (file: string) =>
  realpath(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
    throw error
  })

async function inside(root: string, file: string) {
  const actual = await exists(file)
  if (!actual) return false
  const relative = path.relative(root, actual)
  // The spelling must resolve to the approved path even for an inside-workspace junction.
  return path.relative(file, actual) === "" && !path.isAbsolute(relative) && !relative.split(path.sep).includes("..")
}

async function projectFiles(root: string, signal: AbortSignal) {
  async function walk(directory: string): Promise<string[]> {
    signal.throwIfAborted()
    if (!(await inside(root, directory))) return []
    const entries = await readdir(directory, { withFileTypes: true })
    const files = entries.filter((entry) => entry.isFile() && /\.mdx?$/iu.test(entry.name))
    const folders = entries.filter((entry) => entry.isDirectory())
    return [
      ...files.map((entry) => path.join(directory, entry.name)),
      ...(await Promise.all(folders.map((entry) => walk(path.join(directory, entry.name))))).flat(),
    ]
  }

  return [
    ...PROJECT_ENTRIES.map((name) => path.join(root, name)),
    ...(await Promise.all(PROJECT_DOCS.map((name) => walk(path.join(root, name))))).flat(),
  ]
}

async function checkCandidates(root: string, files: string[]) {
  const candidates = await Promise.all(
    files.map(async (file) => {
      if (!(await inside(root, file))) return undefined
      const label = slash(path.relative(root, file))
      return { file, label, status: NOTE_STATUS.exec(label)?.[1] }
    }),
  )
  return candidates.filter((entry) => entry !== undefined).sort((a, b) => a.label.localeCompare(b.label))
}

function authorize(ctx: ToolContext, files: string[]) {
  // Use the native read tool's worktree-relative permission patterns.
  const patterns = files.map((file) => path.relative(ctx.worktree, file))
  return ctx.ask({ permission: "read", patterns, always: patterns, metadata: {} })
}

async function effectSource(ctx: ToolContext, root: string) {
  const lockPath = path.join(root, "bun.lock")
  const consumer = path.join(root, "packages/redspace/package.json")
  const missing = (error: string) => ({ error, version: undefined, files: [] })
  if (!(await inside(root, lockPath)) || !(await inside(root, consumer))) {
    return missing("Cannot locate the RedSpace consumer and Bun lockfile in this worktree.")
  }
  await authorize(ctx, [consumer, lockPath])
  const errors: ParseError[] = []
  const lock = parse(await readFile(lockPath, "utf8"), errors, { allowTrailingComma: true }) as {
    packages?: Record<string, unknown[]>
  } | null
  const locked = lock?.packages?.["packages/redspace/effect"] ?? lock?.packages?.effect
  const version = typeof locked?.[0] === "string" && /^effect@([\w.+-]{1,64})$/u.exec(locked[0])?.[1]
  if (errors.length || !version) return missing("Cannot determine the locked version of Effect for packages/redspace.")

  const packageFile = (() => {
    try {
      return createRequire(consumer).resolve("effect/package.json")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined
      throw error
    }
  })()
  if (!packageFile || !(await inside(root, packageFile))) {
    return missing(`Effect is locked at ${version}; its installed package is unavailable in this worktree.`)
  }
  await authorize(ctx, [packageFile])
  const installed = JSON.parse(await readFile(packageFile, "utf8")) as { name?: string; version?: string }
  if (installed.name !== "effect" || installed.version !== version) {
    return missing(`Effect version mismatch: locked ${version}, installed ${installed.version ?? "unknown"}.`)
  }

  const files = EFFECT_FILES.map((name) => path.join(path.dirname(packageFile), name))
  return { version, files, error: undefined }
}

function queryTerms(query: string) {
  const terms = new Set<string>()
  // Split before making bigrams: “当前记忆” should not match “前记”,
  // and the Unicode letter class would swallow the Han suffix in “name支持什么”.
  const words = query.replace(/现在|当前/gu, " ").replace(/\p{Script=Han}+/gu, " $& ")
  for (const match of words.matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}_-]{2,}/gu)) {
    const word = match[0]
    if (!/^\p{Script=Han}/u.test(word)) {
      terms.add(word)
      continue
    }
    const characters = Array.from(word)
    if (characters.length === 1) terms.add(word)
    for (let i = 1; i < characters.length; i++) terms.add(characters[i - 1] + characters[i])
  }
  return [...terms].filter((term) => terms.size === 1 || !/^[的吗呢]$/u.test(term))
}

function scoreText(value: string, phrase: string, terms: string[]) {
  const lower = value.toLowerCase()
  if (lower.includes(phrase)) return 16 + terms.length
  return terms.reduce((total, word) => total + (lower.includes(word) ? (/^[a-z]/u.test(word) ? 3 : 1) : 0), 0)
}

// A version named in the query must beat a filename that merely sorts first. Boundaries keep
// 7.20 from being read as 7.2, and unversioned queries keep their current order untouched.
const VERSION = /\d+(?:\.\d+)+/gu

function requestedVersions(query: string) {
  return [...new Set(query.match(VERSION) ?? [])]
}

function mentionsVersion(text: string, version: string) {
  return new RegExp(`(?<![\\d.])${version.replaceAll(".", "\\.")}(?![\\d.])`, "u").test(text)
}

function excerptAt(lines: string[], index: number, declaration: boolean) {
  const excerpt = [lines[index].trim()]
  for (const line of lines.slice(index + 1, index + 3)) {
    if (!line.trim() || /^\s*(?:#|`{3,}|~{3,}|\/\*\*)/u.test(line)) break
    excerpt.push(line.trim())
  }
  const end = index + excerpt.length
  if (!declaration || lines[index - 1]?.trim() !== "*/") return { end, text: excerpt.join("\n") }

  const leading = lines.slice(Math.max(0, index - 128), index - 1)
  const open = leading.findLastIndex((line) => line.trim() === "/**")
  if (open === -1) return { end, text: excerpt.join("\n") }
  const summary: string[] = []
  for (const line of leading.slice(open + 1)) {
    const prose = line.trim().replace(/^\*\s*/u, "")
    if (!prose || prose.startsWith("@") || prose.startsWith("**")) break
    summary.push(prose)
  }
  return { end, text: [...summary, ...excerpt].join("\n") }
}

function bestHit(candidate: Candidate, text: string, query: string, terms: string[], symbol: string | undefined) {
  const lines = text.split(/\r?\n/u)
  let contextScore = scoreText(candidate.label, query, terms)
  const declaration = symbol && new RegExp(`^export declare (?:const|function|class|interface|type) ${symbol}\\b`, "iu")
  const identifiers = terms.filter((term) => /^[a-z]\w*_\w+$/u.test(term))
  let best: Hit | undefined
  let heading = ""
  let awaitingSectionBody = false
  let fence = ""
  let notice: number | undefined

  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    if (marker && (!fence || (fence[0] === marker[0] && marker.length >= fence.length))) {
      fence = fence ? "" : marker
      continue
    }
    if (!fence && index < 8 && candidate.status === "implemented" && line.startsWith("> ") && RETIREMENT.test(line))
      notice = index
    const section = !fence && /^#{1,6}\s+(.*)/u.exec(line)?.[1]
    if (section) {
      heading = section
      // A term repeated in the path and heading is one signal.
      contextScore = scoreText(candidate.label + "\n" + heading, query, terms)
      awaitingSectionBody = scoreText(heading, query, terms) > 0
      continue
    }
    if (!line.trim() || /^(?:状态|status)\s*[:：]/iu.test(line.trim())) continue
    if (declaration && !declaration.test(line)) continue
    if (identifiers.length && !identifiers.some((term) => line.toLowerCase().includes(term))) continue
    const lineScore = declaration ? 16 : scoreText(line, query, terms)
    const sectionHit = awaitingSectionBody
    awaitingSectionBody = false
    if (!lineScore && !sectionHit) continue
    const score = contextScore * 2 + lineScore * (fence ? 1 : 3)
    if (best && best.score >= score) continue
    best = {
      ...candidate,
      ...excerptAt(lines, index, !!declaration),
      heading: heading || symbol || "",
      line: index + 1,
      score,
    }
  }
  // A mixed note can retire one feature but still document others. Keep the correction
  // only when its subject also appears in the selected passage, within the excerpt budget.
  if (best && notice !== undefined && best.line > notice + 1 && !RETIREMENT.test(best.text)) {
    const note = bounded(lines[notice], 210)
    const clause = note.split(/[。，,;；]/u).find((part) => RETIREMENT.test(part))
    if (clause && scoreText(best.text, clause, queryTerms(clause.toLowerCase()))) {
      best.text = `L${notice + 1} ${note}\nL${best.line} ${best.text}`
    }
  }
  return best
}

function bounded(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
  let length = Buffer.byteLength("…")
  let result = ""
  for (const char of text) {
    length += Buffer.byteLength(char)
    if (length > limit) break
    result += char
  }
  return result + "…"
}

function render(hits: Hit[], version: string | undefined, partial: boolean) {
  const source = version ? `Effect ${version} · installed declarations` : "Project documentation · working tree"
  const header = partial ? source + " (oversized sources skipped)" : source
  let output = header
  let count = 0
  for (const hit of hits.slice(0, MAX_HITS)) {
    const location = `${hit.label}:${hit.line}${hit.end > hit.line ? `-${hit.end}` : ""}`
    const label = [location, hit.status, bounded(hit.heading, 120)].filter(Boolean).join(" · ")
    const next = `\n\n${label}\n${bounded(hit.text, 420)}`
    if (Buffer.byteLength(output + next) > MAX_OUTPUT_BYTES) continue
    output += next
    count++
  }
  return { output: count ? output : header + "\nNo matching excerpt in this scope.", count }
}

export default tool({
  description:
    "Find source-linked project decisions or version-matched local Effect declarations when the path is unknown.",
  args: {
    query: tool.schema.string().min(1).max(MAX_QUERY_BYTES),
    source: tool.schema.enum(["project", "effect"]).optional(),
  },
  async execute(args, ctx) {
    const query = args.query.trim().toLowerCase()
    if (!query || Buffer.byteLength(args.query) > MAX_QUERY_BYTES) {
      return "Provide a query of 1–256 UTF-8 bytes."
    }
    const start = performance.now()
    const workspace = ctx.worktree === path.parse(ctx.worktree).root ? ctx.directory : ctx.worktree
    const root = await realpath(workspace)
    const source = args.source ?? "project"
    const selected =
      source === "effect"
        ? await effectSource(ctx, root)
        : { files: await projectFiles(root, ctx.abort), version: undefined, error: undefined }
    if (selected.error) return bounded(selected.error, MAX_OUTPUT_BYTES)
    const qualified = source === "effect" ? /\b(Effect|Scope)\.([A-Za-z][\w]*)/iu.exec(args.query) : undefined
    const files = await checkCandidates(
      root,
      qualified
        ? selected.files.filter((file) => path.basename(file).toLowerCase() === `${qualified[1].toLowerCase()}.d.ts`)
        : selected.files,
    )
    if (!files.length && selected.version) return `No declarations installed for Effect ${selected.version}.`

    if (files.length)
      await authorize(
        ctx,
        files.map((candidate) => candidate.file),
      )
    const hits: Hit[] = []
    const terms = queryTerms(query)
    let partial = false
    const wanted = source === "project" ? requestedVersions(query) : []
    for (const candidate of files) {
      ctx.abort.throwIfAborted()
      const info = await stat(candidate.file)
      if (!info.isFile() || info.size > MAX_SOURCE_BYTES) {
        partial = true
        continue
      }
      const text = await readFile(candidate.file, { encoding: "utf8", signal: ctx.abort })
      const hit = bestHit(candidate, text, query, terms, qualified?.[2])
      if (hit)
        hits.push(wanted.some((version) => mentionsVersion(text, version)) ? { ...hit, versionMatch: true } : hit)
    }

    const history = HISTORY_QUERY.test(query)
    const rank = (hit: Hit) => {
      if (hit.status === "archived" || hit.status === "rejected") return hit.score + (history ? 12 : -12)
      return hit.score + (!history && hit.status === "implemented" ? 12 : 0)
    }
    hits.sort(
      (a, b) =>
        Number(b.versionMatch === true) - Number(a.versionMatch === true) ||
        rank(b) - rank(a) ||
        a.label.localeCompare(b.label),
    )
    const { output, count } = render(hits, selected.version, partial)
    return {
      title: source === "effect" ? `Effect ${selected.version}` : "Project documentation",
      output,
      metadata: {
        source,
        version: selected.version,
        matches: count,
        bytes: Buffer.byteLength(output),
        durationMs: Math.round(performance.now() - start),
      },
    }
  },
})
