import { Effect, Option, Schema, SchemaGetter, Stream } from "effect"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import * as path from "path"
import { isUtf8 } from "node:buffer"
import * as Tool from "./tool"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { mediaReferenceKind } from "@redcode-ai/core/util/media-reference"
import { supportsMediaClips } from "@/provider/astra-media"
import { readMediaClip } from "./media-clip"
import DESCRIPTION from "./read.md" with { type: "text" }
import { InstanceState } from "@/effect/instance-state"
import { markMobileRead, readMobileSnippet, type MobileReadIntent } from "@/permission/mobile-read"
import { assertExternalDirectoryEffect } from "./external-directory"
import { Instruction } from "../session/instruction"
import { OfficeFile } from "./office-file"
import { onRead } from "@/session/partner-guard"
import { isPdfAttachment, sniffAttachmentMime } from "@/util/media"
import { PDF_SOURCE_BYTES, pdfRange, pdfUpload, readPdf } from "@/util/pdf"
import { Reference } from "@/reference/reference"
import { Hash } from "@redcode-ai/core/util/hash"
import * as Bom from "@/util/bom"
import { Filesystem } from "@/util/filesystem"
import { Service as SnippetService, type Snippet } from "@/session/snippet"
import { FileTime } from "@/file/time"
import { ToolJsonSchema } from "./json-schema"
import { foldVisibleLines, MAX_LINE_LENGTH, MAX_LINE_SUFFIX } from "./read-history"
export { collapseUnchanged, recoverPriorLines } from "./read-history"

// A JS string index can split an emoji. Only walk the bounded prefix of long lines.
function clipLine(text: string, suffix: string) {
  if (text.length <= MAX_LINE_LENGTH) return text
  let end = 0
  let count = 0
  for (const char of text) {
    if (++count > MAX_LINE_LENGTH) return text.slice(0, end) + suffix
    end += char.length
  }
  return text
}

const DEFAULT_READ_LIMIT = 2000
const MAX_BYTES = 50 * 1024
const MAX_BYTES_LABEL = `${MAX_BYTES / 1024} KB`
// 这份采样同时用于 mime 嗅探、二进制判定和编码嗅探。必须与 Bom.SNIFF_BYTES 相等 ——
// edit 那边用 Bom.decode 按同样长度嗅同样的头部，两边不等就会在非 UTF-8 文件上对不上
// tag。bom.test.ts 有一条测试钉住这个等式。
const SAMPLE_BYTES = Bom.SNIFF_BYTES
const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])

// 260904 cc 附件分支的两道上限。此前这里一道都没有：`fs.readFile` 读整个文件、base64 编码后
// 直接挂进 attachments，文件多大就吃多大内存（base64 再涨 4/3）。
//
// **图片和 PDF 的下游待遇完全不同，所以两道线不同**：
//   · 图片：`processor.ts` 的 tool-result 分支会对每个 `image/*` 附件跑 `Image.normalize`，
//     那里有 5MB base64 硬上限 + 总像素预算 + JPEG 质量阶梯自动降质，缩不下去就丢掉附件并
//     告诉模型「omitted」。**进模型上下文这条路本来就有上限**，这里这道纯粹是内存闸门：
//     photon 解码要吃 宽×高×4 字节，一张 32MB 的 PNG 解出来就是几百 MB。超过它连读都不读。
//   · PDF：下游不缩放，整份和按页提取后的结果都要守住 5MB base64 线。只有明确选页时
//     可以在单独的源文件上限内打开更大的文档。
//
// 两者超限都不是报错：文件仍在那里，只是不内联。output 说明情况，模型可以换别的方式取。
const MAX_IMAGE_FILE_BYTES = 32 * 1024 * 1024
// PDF 保留 5MB：图片线（image.ts MAX_BASE64_BYTES）261129 已降到 4MB，但它靠的是
// 缩放/重编码，PDF 原样透传、没有降级阶梯，两者不再同源。
const MAX_PDF_BASE64_BYTES = 5 * 1024 * 1024
const MAX_PDF_FILE_BYTES = Math.floor((MAX_PDF_BASE64_BYTES * 3) / 4)
const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`

class ReadStop extends Schema.TaggedError<ReadStop>()("ReadStop", {}) {}

// 260709 Red snippet 符号提取：正则扫描常见语言的顶层声明，返回 { name, startLine } 列表。
// 不依赖 LSP，快且普适。只提取顶层符号（行首或仅缩进 export）。
const SYMBOL_PATTERNS: Array<{ re: RegExp; exts: Set<string> }> = [
  // TS/JS: function, class, interface, type, enum, const/let/var (顶层)
  {
    re: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|class\s+(\w+)|interface\s+(\w+)|type\s+(\w+)\s*[=<{]|enum\s+(\w+)|(?:const|let|var)\s+(\w+)\s*[=:])/,
    exts: new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]),
  },
  // Python: def, class
  {
    re: /^(?:async\s+)?(?:def\s+(\w+)|class\s+(\w+))/,
    exts: new Set([".py", ".pyi"]),
  },
  // Go: func, type
  {
    re: /^(?:func\s+(?:\(\w+\s+\*?\w+\)\s+)?(\w+)|type\s+(\w+)\s)/,
    exts: new Set([".go"]),
  },
  // Rust: fn, struct, enum, trait, impl
  {
    re: /^(?:pub(?:\(crate\))?\s+)?(?:async\s+)?(?:fn\s+(\w+)|struct\s+(\w+)|enum\s+(\w+)|trait\s+(\w+)|impl(?:<[^>]*>)?\s+(\w+))/,
    exts: new Set([".rs"]),
  },
]

interface ExtractedSymbol {
  name: string
  line: number // 1-indexed
}

function extractSymbols(lines: string[], ext: string): ExtractedSymbol[] {
  const results: ExtractedSymbol[] = []
  const seen = new Set<string>()
  for (const { re, exts } of SYMBOL_PATTERNS) {
    if (!exts.has(ext)) continue
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i])
      if (!m) continue
      const name = m.slice(1).find(Boolean)
      if (!name || seen.has(name)) continue
      seen.add(name)
      results.push({ name, line: i + 1 })
    }
    break // 只匹配第一个适用的语言模式
  }
  return results
}

const pageSize = Schema.isGreaterThanOrEqualTo(1, { message: "Use a positive integer for limit or omit it." })
const WireParameters = Schema.Struct({
  filePath: Schema.String.annotate({ description: "Absolute path or supplied pdf: attachment reference" }),
  pages: Schema.optional(Schema.String.check(Schema.isMaxLength(19))).annotate({
    description: 'PDF only: "3" or "3-7" (1-based, inclusive, max 10 pages). Do not combine with line or media ranges.',
  }),
  expand: Schema.optional(Schema.Boolean).annotate({ description: "Show unchanged lines on reread" }),
  offset: Schema.optional(NonNegativeInt).annotate({
    description: "The line number to start reading from (1-indexed)",
  }),
  limit: Schema.optional(Schema.Int.check(pageSize)).annotate({
    description: "Maximum lines or entries. Use a positive integer or omit for the default of 2000.",
  }),
})

// 261123 Red 声明仍只教模型传数字；执行边界兼容无歧义的十进制整数字符串与单元素数组。
const RangeScalar = Schema.Union([Schema.Number, Schema.String.check(Schema.isPattern(/^\s*\d+\s*$/))])
const RangeInput = Schema.Union([RangeScalar, Schema.Tuple([RangeScalar])]).pipe(
  Schema.decodeTo(NonNegativeInt, {
    decode: SchemaGetter.transform((value) => Number(typeof value === "object" ? value[0] : value)),
    encode: SchemaGetter.transform((value) => value),
  }),
)
const MediaParameters = WireParameters.mapFields((fields) => ({
  ...fields,
  media: Schema.optional(
    Schema.Struct({
      start: Schema.optional(Schema.Finite),
      end: Schema.optional(Schema.Finite),
      fps: Schema.optional(Schema.Finite),
      mode: Schema.optional(Schema.Literals(["audio", "frames", "both"])),
    }).annotate({
      description: "Seconds [start,end), up to 30s video or 60s audio. Default: first clip with sound. Local: up to 8 frames at ≤8 fps. Codex video: up to 24 frames at ≤60 fps.",
    }),
  ),
}))
export const Parameters = MediaParameters.mapFields((fields) => ({
  ...fields,
  offset: Schema.optional(RangeInput),
  limit: Schema.optional(RangeInput.check(pageSize)),
}))
export const ReadJsonSchema = ToolJsonSchema.fromSchema(WireParameters)
export const MediaReadJsonSchema = ToolJsonSchema.fromSchema(MediaParameters)

type ReadMetadata = { preview: string; truncated: boolean; loaded: string[]; readPath?: string }

const pageFields = {
  path: Schema.String, offset: Schema.Int, truncated: Schema.Boolean, nextOffset: Schema.optional(Schema.Int),
}
const ProgramPage = Schema.Union([
  Schema.Struct({
    ...pageFields, type: Schema.Literal("file"), lines: Schema.Array(Schema.String),
    total: Schema.optional(Schema.Int), clippedLines: Schema.optional(Schema.Array(Schema.Int)),
  }),
  Schema.Struct({
    ...pageFields, type: Schema.Literal("directory"), entries: Schema.Array(Schema.String), total: Schema.Int,
  }),
])

// Reserve the envelope before selecting rows. Escaping can cost more than numbering the source.
function pageBytes(filepath: string) {
  const left = MAX_BYTES - Buffer.byteLength(JSON.stringify(filepath)) - 512
  if (left <= 0) throw new Error("Path exceeds the JSON read budget.")
  return left
}

// A failed classic edit may return complete target lines, never a truncated patch base.
// A versioned hashline retry is a new decision; no FileTime receipt unlocks sibling calls.
const EDIT_SOURCE_BYTES = 2 * 1024 * 1024
const EDIT_PREVIEW_BYTES = 4096

function editExcerpt(filepath: string, source: string, oldString: string) {
  const text = source.replaceAll("\r\n", "\n")
  const target = oldString.replaceAll("\r\n", "\n")
  const at = text.indexOf(target)
  if (at < 0 || text.indexOf(target, at + 1) !== -1) return
  const first = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1
  const end = text.indexOf("\n", at + target.length - 1)
  const block = text.slice(first, end < 0 ? undefined : end)
  if (block.length > EDIT_PREVIEW_BYTES || block.includes("\r")) return
  const lines = block.split("\n")
  if (lines.length > 40) return
  let start = 1
  for (let i = 0; i < first; i++) if (text[i] === "\n") start++
  const output = [
    "No edit applied. Review these current file lines. To retry without a separate read, use edit.input with this header and replace the complete lines. Classic edits still require read.",
    `[${filepath}#${Hash.fileTag(source)}]`,
    "<content>",
    ...lines.map((line, i) => `${start + i}: ${line}`),
    "</content>",
  ].join("\n")
  if (Buffer.byteLength(output) <= EDIT_PREVIEW_BYTES) return output
}

export const ReadTool = Tool.define(
  "read",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const instruction = yield* Instruction.Service
    const reference = yield* Reference.Service
    const snippetService = yield* SnippetService

    const miss = Effect.fn("ReadTool.miss")(function* (filepath: string) {
      const dir = path.dirname(filepath)
      const base = path.basename(filepath)
      const items = yield* fs.readDirectory(dir).pipe(
        Effect.map((items) =>
          items
            .filter(
              (item) =>
                item.toLowerCase().includes(base.toLowerCase()) || base.toLowerCase().includes(item.toLowerCase()),
            )
            .map((item) => path.join(dir, item))
            .slice(0, 3),
        ),
        Effect.catch(() => Effect.succeed([] as string[])),
      )

      if (items.length > 0) {
        return yield* Effect.fail(
          new Error(`File not found: ${filepath}\n\nDid you mean one of these?\n${items.join("\n")}`),
        )
      }

      return yield* Effect.fail(new Error(`File not found: ${filepath}`))
    })

    const list = Effect.fn("ReadTool.list")(function* (filepath: string) {
      const items = yield* fs.readDirectoryEntries(filepath)
      return yield* Effect.forEach(
        items,
        Effect.fnUntraced(function* (item) {
          if (item.type === "Directory") return item.name + "/"
          if (item.type !== "SymbolicLink") return item.name

          const target = yield* fs.stat(path.join(filepath, item.name)).pipe(Effect.catch(() => Effect.void))
          if (target?.type === "Directory") return item.name + "/"
          return item.name
        }),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((items: string[]) => items.sort((a, b) => a.localeCompare(b))))
    })

    const readSample = Effect.fn("ReadTool.readSample")(function* (
      filepath: string,
      fileSize: number,
      sampleSize: number,
    ) {
      if (fileSize === 0) return new Uint8Array()

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(filepath, { flag: "r" })
          return Option.getOrElse(yield* file.readAlloc(Math.min(sampleSize, fileSize)), () => new Uint8Array())
        }),
      )
    })

    const lines = Effect.fn("ReadTool.lines")(function* (
      filepath: string,
      opts: { limit: number; offset: number; encoding: string; size: number; rule: boolean; json: boolean },
    ) {
      const start = opts.offset - 1
      const raw: string[] = []
      const clippedLines: number[] = []
      const budget = opts.json ? pageBytes(filepath) : opts.rule ? MAX_BYTES - 1024 : MAX_BYTES
      const flags = { bytes: 0, count: 0, cut: false, clipped: false, more: false, done: false }

      // Note: prefer manual TextDecoder over Stream.decodeText — when the source stream
      // ends without flushing, decodeText drops the final unterminated line. We also
      // avoid Stream.runForEachWhile (it currently swallows the final unterminated
      // line of the upstream splitLines pipeline) and use a tagged error to stop the
      // upstream file stream as soon as the byte cap is reached.
      const decoder = new TextDecoder(opts.encoding)
      // 260728 Karina 顺路把文件指纹算了：只要这趟流没被 ReadStop 掐断，读到的就是全文，
      // 指纹直接可用，省掉此前为了 4 个字符的 tag 再把整个文件全量读进内存一遍那趟。
      // 被掐断时指纹只覆盖了前半截，作废，由调用方走 fingerprint() 重算。
      const hasher = Hash.fileTagStream()
      // Capture the same bytes as the displayed read, before BOM removal, line slicing and folding.
      // Never retain a partial or unbounded file as the version for a later save.
      let snapshot =
        opts.encoding === "utf-8" &&
        opts.size <= MAX_BYTES &&
        /[\\/]\.red(?:code|space)[\\/]RedSpace\.md$/i.test(filepath)
          ? Buffer.alloc(opts.size)
          : undefined
      let received = 0
      yield* fs.stream(filepath).pipe(
        Stream.map((bytes) => {
          if (snapshot) {
            if (received + bytes.length > snapshot.length) snapshot = undefined
            else snapshot.set(bytes, received)
            received += bytes.length
          }
          const text = decoder.decode(bytes, { stream: true })
          hasher.update(text)
          return text
        }),
        Stream.splitLines,
        Stream.runForEach((text) =>
          Effect.gen(function* () {
            if (flags.done) return yield* new ReadStop()
            flags.count += 1
            if (flags.count <= start) return

            if (raw.length >= opts.limit) {
              flags.more = true
              return
            }

            // Explicitly expanded rules must remain verifiable. Keep room for
            // line numbers and the read footer within the tool result budget.
            const line = opts.rule ? text : clipLine(text, opts.json ? "" : MAX_LINE_SUFFIX)
            const clipped = line !== text
            const size = opts.json
              ? Buffer.byteLength(JSON.stringify(line)) + 1 + (clipped ? String(flags.count).length + 1 : 0)
              : Buffer.byteLength(line, "utf-8") + (raw.length > 0 ? 1 : 0)
            if (opts.rule && !raw.length && size > budget)
              return yield* Effect.die(new Error("Project rule line " + flags.count + " exceeds the read budget. Split this line before retrying."))
            if (flags.bytes + size <= budget) {
              flags.clipped ||= clipped
              if (opts.json && clipped) clippedLines.push(flags.count)
              raw.push(line)
              flags.bytes += size + (opts.rule && !opts.json ? String(flags.count).length + 2 : 0)
              return
            }

            if (!raw.length) return yield* Effect.die(new Error("The first line exceeds the read page budget."))
            flags.cut = true
            flags.more = true
            flags.done = true
            return yield* new ReadStop()
          }),
        ),
        Effect.catchTag("ReadStop", () => Effect.void),
      )

      if (!flags.done) hasher.update(decoder.decode())
      return {
        raw,
        count: flags.count,
        cut: flags.cut,
        clipped: flags.clipped,
        clippedLines,
        more: flags.more,
        offset: opts.offset,
        tag: flags.done ? undefined : hasher.digest(),
        original:
          !flags.done && snapshot && received === snapshot.length && isUtf8(snapshot)
            ? snapshot.toString("utf8")
            : undefined,
      }
    })

    // 260728 Karina 流式补算文件指纹，只在 lines() 提前掐断时才用得上。
    // 此前 read 无条件走 Bom.readFile + Hash.fileTag，为了 4 个字符的 tag 把整个文件读进
    // 内存再全量解码一遍，把 lines() 的 50KB/2000 行截断白白抵消（300MB 日志照样吃满内存）。
    // tag 必须覆盖全文 —— edit 用全文算 currentHash 校验陈旧度 —— 所以这趟读省不掉，但可以不驻留。
    // TextDecoder 默认 ignoreBOM=false 会自动吃掉 BOM，与 Bom.readFile 的 split() 一致。
    const fingerprint = Effect.fn("ReadTool.fingerprint")(function* (filepath: string, encoding: string) {
      const decoder = new TextDecoder(encoding)
      const hasher = Hash.fileTagStream()
      yield* fs
        .stream(filepath)
        .pipe(Stream.runForEach((bytes) => Effect.sync(() => hasher.update(decoder.decode(bytes, { stream: true })))))
      hasher.update(decoder.decode())
      return hasher.digest()
    })

    const run = Effect.fn("ReadTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const instance = yield* InstanceState.context
      const editTarget = ctx.extra?.editTarget
      const json = ctx.extra?.programFormat === "json"
      const unsupported = "JSON read supports text files and directories only. Use a direct read for attachments."
      if (json && (params.pages || params.media || params.filePath.startsWith("pdf:")))
        return yield* Effect.fail(new Error(unsupported))
      const range = params.pages === undefined ? undefined : pdfRange(params.pages)
      if (params.pages !== undefined && (!range || params.offset !== undefined || params.limit !== undefined || params.media))
        return yield* Effect.fail(new Error('Use PDF pages such as "3" or "3-7" (max 10), without offset, limit or media.'))
      let filepath = params.filePath
      if (filepath.startsWith("pdf:")) {
        // A reference only selects bytes already present in this session's visible user messages.
        const part = ctx.messages
          .filter((m) => m.info.role === "user" && m.info.sessionID === ctx.sessionID)
          .flatMap((m) => m.parts)
          .find((p) => p.sessionID === ctx.sessionID && `pdf:${p.id}` === filepath)
        if (ctx.extra?.bypassCwdCheck || part?.type !== "file" || !isPdfAttachment(part.mime) ||
            !/^pdf:prt[\w-]{1,96}$/.test(filepath))
          return yield* Effect.fail(new Error("PDF reference unavailable in this session."))
        if (!range) return yield* Effect.fail(new Error("Specify pages for a PDF reference."))
        yield* ctx.ask({ permission: "read", patterns: [filepath], always: [filepath], metadata: {} })
        ctx.abort.throwIfAborted()
        const bytes = pdfUpload(part.url)
        if (!bytes) return yield* Effect.fail(new Error("PDF upload unavailable."))
        const pdf = yield* Effect.tryPromise({ try: () => readPdf(bytes, range), catch: (e) => e })
        return {
          title: filepath,
          output: pdf.message,
          metadata: { preview: pdf.message, truncated: false, loaded: [] as string[] },
          attachments: [{
            type: "file" as const,
            mime: "application/pdf",
            metadata: { pdfPages: pdf.pages },
            url: `data:application/pdf;base64,${Buffer.from(pdf.bytes).toString("base64")}`,
          }],
        }
      }
      if (!path.isAbsolute(filepath)) {
        filepath = path.resolve(instance.directory, filepath)
      } else if (process.platform === "win32" && !/^[A-Za-z]:/.test(filepath) && !filepath.startsWith("\\\\")) {
        // 260811 cc: Windows 盘符缺失的"根相对"路径（/users/foo）——isAbsolute 判 true，
        // 但真正落在哪个盘取决于进程 cwd；这类路径应锚定实例目录所在盘（path.resolve
        // 会取 base 的盘符），否则仓库不在 C 盘的机器必然 File not found。CI runner 的
        // cwd 恰在 C 盘，一直掩盖着这个岔。UNC (\\server\share) 不受影响。
        filepath = path.resolve(instance.directory, filepath)
      }
      const source = filepath
      // A prompt expansion may use a no-op permission callback. Only a normal tool call can decode media.
      const recording = !ctx.extra?.bypassCwdCheck && !!mediaReferenceKind(source) && supportsMediaClips(ctx.extra?.model)
      const physical = recording || !!range || /\.pdf$/i.test(source) || OfficeFile.extensions.test(source)
      if (ctx.codexVideo && !recording) return yield* Effect.fail(new Error("Codex video requires OpenAI GPT-6.3 Astra."))
      if (recording && /^[\\/]{2}/.test(source)) return yield* Effect.fail(new Error("Media requires a local file."))
      if (process.platform === "win32") {
        filepath = AppFileSystem.normalizePath(filepath)
      }
      yield* reference.ensure(filepath)
      const title = path.relative(instance.worktree, filepath)

      const stat = yield* fs.stat(filepath).pipe(
        Effect.catchIf(
          (err) => "reason" in err && err.reason._tag === "NotFound",
          () => Effect.succeed(undefined),
        ),
      )

      if (physical && stat?.type === "File") filepath = yield* fs.realPath(filepath)
      yield* assertExternalDirectoryEffect(ctx, filepath, {
        bypass: Boolean(ctx.extra?.["bypassCwdCheck"]) || (yield* reference.contains(filepath)),
        kind: stat?.type === "Directory" ? "directory" : "file",
      })

      const mobile: MobileReadIntent | undefined =
        !physical && !editTarget && stat?.type === "File"
          ? { directory: instance.directory, file: filepath, offset: params.offset || 1, limit: params.limit }
          : undefined
      yield* ctx.ask(
        markMobileRead(
          {
            permission: "read",
            patterns: physical
              ? [...new Set([source, filepath].map((file) => path.relative(instance.worktree, file)))]
              : [path.relative(instance.worktree, filepath)],
            always: ["*"],
            metadata: {},
          },
          mobile,
        ),
      )
      if (mobile?.approved) {
        if (json) return yield* Effect.fail(new Error("Mobile-approved excerpts require a direct read."))
        ctx.abort.throwIfAborted()
        const approved = mobile.approved
        const snippet = yield* Effect.tryPromise(() => readMobileSnippet(approved))
        return {
          title,
          output:
            "Read-only mobile-approved source excerpt: " +
            approved.relative +
            "\nBefore editing, request a regular read on the desktop. Mobile approval does not authorize edits." +
            (snippet.next ? "\nUse offset=" + snippet.next + " to continue with a new approval." : "") +
            "\n<content>\n" +
            snippet.content +
            "\n</content>",
          metadata: { preview: snippet.content, truncated: snippet.truncated, loaded: [] as string[] },
        }
      }

      if (!stat) return yield* miss(filepath)
      if (typeof editTarget === "string") {
        const skip = { title, output: "", metadata: { preview: "", truncated: false, loaded: [] as string[] } }
        if (
          physical || stat.type !== "File" || Number(stat.size) > EDIT_SOURCE_BYTES ||
          editTarget.length > EDIT_PREVIEW_BYTES || /[\r\n]/.test(filepath) ||
          /[\\/]\.red(?:code|space)[\\/]/i.test(filepath) || path.relative(filepath, yield* fs.realPath(filepath))
        ) return skip
        ctx.abort.throwIfAborted()
        const chunks = yield* fs.stream(filepath, { bytesToRead: EDIT_SOURCE_BYTES + 1 }).pipe(Stream.runCollect)
        const bytes = Buffer.concat(chunks)
        if (
          bytes.length !== Number(stat.size) || bytes.includes(0) || !isUtf8(bytes) ||
          Filesystem.isBinaryFile(filepath, bytes.subarray(0, SAMPLE_BYTES)) || path.relative(filepath, yield* fs.realPath(filepath))
        ) return skip
        const output = editExcerpt(filepath, Bom.decode(bytes).text, editTarget)
        if (!output) return skip
        return { title, output, metadata: { ...skip.metadata, editPreview: true } }
      }
      if (range && (stat.type !== "File" || recording))
        return yield* Effect.fail(new Error("pages requires a PDF file."))
      if (!recording && physical && stat.type === "File" && (yield* fs.realPath(filepath)) !== filepath)
        return yield* Effect.fail(new Error("File path changed during approval. Retry the read."))

      if (stat.type === "Directory") {
        const items = yield* list(filepath)
        const limit = params.limit ?? DEFAULT_READ_LIMIT
        const offset = params.offset || 1
        const start = offset - 1
        if (json) {
          const entries: string[] = []
          let left = pageBytes(filepath)
          for (let i = start; i < Math.min(items.length, start + limit); i++) {
            if ((left -= Buffer.byteLength(JSON.stringify(items[i])) + 1) < 0) break
            entries.push(items[i])
          }
          const truncated = start + entries.length < items.length
          if (truncated && !entries.length) return yield* Effect.fail(new Error("Directory entry exceeds the read budget."))
          return {
            title,
            output: JSON.stringify({
              path: filepath, type: "directory", entries, offset, total: items.length, truncated,
              nextOffset: truncated ? offset + entries.length : undefined,
            } satisfies typeof ProgramPage.Type),
            metadata: { preview: entries.slice(0, 20).join("\n"), truncated, loaded: [] as string[] },
          }
        }
        const sliced = items.slice(start, start + limit)
        const truncated = start + sliced.length < items.length

        return {
          title,
          output: [
            `<path>${filepath}</path>`,
            `<type>directory</type>`,
            `<entries>`,
            sliced.join("\n"),
            truncated
              ? `\n(Showing ${sliced.length} of ${items.length} entries. Use offset=${offset + sliced.length} to continue.)`
              : `\n(${items.length} entries)`,
            `</entries>`,
          ].join("\n"),
          metadata: {
            preview: sliced.slice(0, 20).join("\n"),
            truncated,
            loaded: [] as string[],
          },
        }
      }

      // Only claim a rule when its text will actually be delivered. An unreadable
      // file or a rejected attachment must not suppress a later successful read.
      const withInstructions = Effect.fnUntraced(function* (text: string) {
        const items = yield* instruction.resolve(ctx.messages, filepath, ctx.messageID)
        return Instruction.attach(text, items)
      })
      if (recording) {
        if (json) return yield* Effect.fail(new Error(unsupported))
        // Approval can outlive the link that was checked. Decode only the approved physical file.
        if (stat.type !== "File" || !mediaReferenceKind(filepath) || (yield* fs.realPath(filepath)) !== filepath)
          return yield* Effect.fail(new Error("Media requires an unchanged, regular local file."))
        if (params.offset !== undefined || params.limit !== undefined)
          return yield* Effect.fail(new Error("Use media.start and media.end in seconds, not line offsets."))
        const clip = yield* Effect.tryPromise({
          try: (cancel) => {
            const signal = AbortSignal.any([ctx.abort, cancel])
            return ctx.codexVideo
              ? ctx.codexVideo({ file: filepath, range: params.media, signal })
              : readMediaClip(filepath, params.media, signal)
          },
          catch: (error) => (error instanceof Error ? error : new Error("Could not decode local recording.")),
        })
        const result = yield* withInstructions(clip.output)
        return {
          title,
          output: result.output,
          metadata: { mediaClip: true, preview: clip.output, truncated: false, loaded: result.loaded },
          attachments: clip.attachments,
        }
      }
      if (params.media) return yield* Effect.fail(new Error("Media ranges require a supported recording and GPT-6.3 Astra."))
      const sample = yield* readSample(filepath, Number(stat.size), SAMPLE_BYTES)

      const mime = sniffAttachmentMime(sample, AppFileSystem.mimeType(filepath))
      const isImage = SUPPORTED_IMAGE_MIMES.has(mime)
      if (json && (isImage || isPdfAttachment(mime) || OfficeFile.extensions.test(filepath)))
        return yield* Effect.fail(new Error(unsupported))
      if (range && !isPdfAttachment(mime)) return yield* Effect.fail(new Error("pages requires a PDF file."))

      if (isImage || isPdfAttachment(mime)) {
        const isPdf = isPdfAttachment(mime)
        const size = Number(stat.size)
        const cap = isPdf ? (range ? PDF_SOURCE_BYTES : MAX_PDF_FILE_BYTES) : MAX_IMAGE_FILE_BYTES
        if (size > cap) {
          const kind = isPdf ? "PDF" : "Image"
          // 在 readFile 之前返回：超限的文件一个字节都不读进内存。
          const why = isPdf
            ? range || size > PDF_SOURCE_BYTES
              ? `the ${mb(PDF_SOURCE_BYTES)} PDF source limit`
              : `the ${mb(MAX_PDF_BASE64_BYTES)} attachment budget (PDFs cannot be downscaled; use pages to extract a range)`
            : `the ${mb(cap)} limit for inlining an image`
          const output = `${kind} not attached: ${filepath} is ${mb(size)}, over ${why}. The file is unchanged on disk.`
          yield* FileTime.record(ctx.sessionID, filepath)
          return {
            title,
            output,
            metadata: {
              preview: output,
              truncated: true,
              loaded: [] as string[],
            },
          }
        }
        const bytes = yield* fs.readFile(filepath)
        if (bytes.byteLength > cap) return yield* Effect.fail(new Error("File grew beyond the read budget."))
        const pdf = isPdf ? yield* Effect.tryPromise({ try: () => readPdf(bytes, range), catch: (e) => e }) : undefined
        const readPath = yield* FileTime.record(ctx.sessionID, filepath)
        const msg = pdf?.message ?? "Image read successfully"
        const result = yield* withInstructions(msg)
        return {
          title,
          output: result.output,
          metadata: {
            readPath,
            preview: msg,
            truncated: false,
            loaded: result.loaded,
          },
          attachments: [
            {
              type: "file" as const,
              mime,
              ...(pdf?.pages ? { metadata: { pdfPages: pdf.pages } } : {}),
              url: `data:${mime};base64,${Buffer.from(pdf?.bytes ?? bytes).toString("base64")}`,
            },
          ],
        }
      }

      if (OfficeFile.extensions.test(filepath) && !ctx.extra?.bypassCwdCheck) {
        if (Number(stat.size) > 64 * 1024 * 1024) return yield* Effect.fail(new Error("Office file exceeds 64 MiB"))
        const bytes = yield* fs.readFile(filepath)
        const doc = yield* Effect.try({
          try: () => OfficeFile.open(bytes, filepath).inspect({ offset: params.offset || 1, limit: Math.min(params.limit || 50, 100) }),
          catch: (cause) => new Error("Could not read Office document: " + String(cause)),
        })
        const output = JSON.stringify(doc)
        return { title, output, metadata: { preview: output.slice(0, 2048), truncated: !!doc.next, loaded: [] as string[] } }
      }

      if (Filesystem.isBinaryFile(filepath, sample)) {
        return yield* Effect.fail(new Error(`Cannot read binary file: ${filepath}`))
      }

      // 260730 Karina 编码检测：拿上面那份采样嗅一次，整趟流和补算指纹都用它。
      // 判定规则与 Bom.sniff 共用 —— read 产 [path#TAG]、edit 用 Bom.decode 算
      // currentHash，两边解码方式只要不一致，非 UTF-8 文件就会次次 hash mismatch。
      const encoding = Bom.sniff(sample)
      const rule = !!params.expand && Instruction.isRuleFile(filepath)
      const file = yield* lines(filepath, {
        rule, json,
        limit: rule ? Math.min(params.limit ?? DEFAULT_READ_LIMIT, 1000) : params.limit ?? DEFAULT_READ_LIMIT,
        offset: params.offset || 1,
        encoding,
        size: Number(stat.size),
      })
      if (file.count < file.offset && !(file.count === 0 && file.offset === 1)) {
        return yield* Effect.fail(
          new Error(`Offset ${file.offset} is out of range for this file (${file.count} lines)`),
        )
      }

      // A clipped row is not a complete base for a hashline replacement.
      const fileTag = file.clipped || json ? undefined : file.tag ?? (yield* fingerprint(filepath, encoding))
      // 260810 cc audit R2: 记录本会话读过此文件（含当前 mtime），write/edit 写前据此断言
      const readPath = yield* FileTime.record(ctx.sessionID, filepath)
      const last = file.offset + file.raw.length - 1
      const next = last + 1
      const truncated = file.more || file.cut || file.clipped
      if (json) {
        // An intermediate page is not a model-visible receipt for nearby instructions.
        if (file.original !== undefined) yield* onRead(ctx, filepath, file.original)
        return {
          title,
          output: JSON.stringify({
            path: filepath, type: "file", offset: file.offset, lines: file.raw, truncated,
            nextOffset: file.more ? next : undefined, total: file.cut ? undefined : file.count,
            clippedLines: file.clipped ? file.clippedLines : undefined,
          } satisfies typeof ProgramPage.Type),
          metadata: { readPath, preview: file.raw.slice(0, 20).join("\n"), truncated, loaded: [] as string[] },
        }
      }

      const header = fileTag ? `[${filepath}#${fileTag}]\n` : ""
      let output = `<path>${filepath}</path>\n<type>file</type>\n${header}<content>\n`
      const numbered = file.raw.map((line, i) => `${i + file.offset}: ${line}`).join("\n")
      const folded =
        !params.expand &&
        !file.cut &&
        fileTag &&
        readPath &&
        foldVisibleLines(ctx, filepath, readPath, fileTag, file, numbered, "read")
      output += folded || numbered

      if (file.cut) {
        output += `\n\n(Output capped at ${MAX_BYTES_LABEL}. Showing lines ${file.offset}-${last}. Use offset=${next} to continue.)`
      } else if (file.more) {
        output += `\n\n(Showing lines ${file.offset}-${last} of ${file.count}. Use offset=${next} to continue.)`
      } else {
        output += `\n\n(End of file - total ${file.count} lines)`
      }
      if (file.clipped) {
        output += "\n(Long lines are partial. Use grep on this file with literal=true to locate text. Do not replace a whole line from a fragment.)"
      }
      output += "\n</content>"

      // 260709 Red snippet 注册：从读到的行提取符号，注册为 snippet，附索引到输出
      const ext = path.extname(filepath).toLowerCase()
      const symbols = extractSymbols(file.raw, ext)
      if (symbols.length > 0) {
        const snippets: Snippet[] = symbols.map((sym, idx) => {
          const nextStart = idx + 1 < symbols.length ? symbols[idx + 1].line - 1 : file.raw.length
          const startLine = sym.line + (file.offset - 1)
          const endLine = nextStart + (file.offset - 1)
          return {
            id: `${sym.name}_L${startLine}`,
            name: sym.name,
            file: filepath,
            startLine,
            endLine,
          }
        })
        yield* Effect.forEach(snippets, (s) => snippetService.register(ctx.messageID, s))
        output += "\n<snippets>\n"
        output += snippets.map((s) => `  ${s.id}  L${s.startLine}-${s.endLine}  ${s.name}`).join("\n")
        output += "\n</snippets>"
      }

      const result = yield* withInstructions(output)
      const notice = file.original === undefined ? "" : yield* onRead(ctx, filepath, file.original)
      return {
        title,
        output: result.output + notice,
        metadata: {
          readPath,
          preview: file.raw.slice(0, 20).join("\n"),
          truncated,
          loaded: result.loaded,
        },
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      jsonSchema: ReadJsonSchema,
      programResult: ProgramPage,
      execute: (
        params: Schema.Schema.Type<typeof Parameters>,
        ctx: Tool.Context,
      ): Effect.Effect<Tool.ExecuteResult<ReadMetadata>> => run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
