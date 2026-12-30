import { Token, CHARS_PER_TOKEN } from "@/util/token"
import { imageHeaderSize } from "@/util/media"

type Route = { providerID: string; id?: string; modelID?: string; api?: { id: string } }
type Size = { width: number; height: number }
const DEFAULT_IMAGE_TOKENS = 384
const FLASH_LIMIT = 1024

// 仅解码至多 6 KiB 文件头，不展开像素、不取远端 URL。超长 EXIF 等读不到尺寸时按上限估。
function sentSize(value: string): Size | undefined {
  if (/^https?:/i.test(value)) return
  const start = value.startsWith("data:") ? value.slice(0, 128).indexOf(",") + 1 : 0
  const size = imageHeaderSize(Buffer.from(value.slice(start, start + 8192), "base64"))
  if (!size || size.width <= 0 || size.height <= 0 || size.width > 8192 || size.height > 8192) return
  return size
}

// DeepSeek V4.1 官方图像计算器（https://api-docs.deepseek.com/zh-cn/guides/vision/）。
// 欠采样的小图先放大，14px 的 patch 每轴三合一。每行一个分隔符，整图再加两个标记。
// 超预算时解 rows * (columns + 1) <= 1022，保持宽高比，再对投影后的尺寸迭代到稳定。
function flashTokens(size: Size) {
  let { width, height } = size
  for (let pass = 0; pass < 10; pass++) {
    const scale = Math.max(1, Math.sqrt(544 ** 2 / (width * height)))
    const w = Math.floor(width * scale)
    const h = Math.floor(height * scale)
    const tokens = Math.ceil(h / 42) * (Math.ceil(w / 42) + 1) + 2
    if (tokens <= FLASH_LIMIT) {
      const paddedWidth = Math.ceil(w / 14) * 14
      const paddedHeight = Math.ceil(h / 14) * 14
      if (scale === 1 || (paddedWidth === width && paddedHeight === height)) return tokens
      width = paddedWidth
      height = paddedHeight
      continue
    }
    const ratio = h / w
    const cols = Math.sqrt((FLASH_LIMIT - 2) / ratio + 0.25) - 0.5
    const rows = cols * ratio
    if (cols < 1 || rows < 1) return FLASH_LIMIT
    const fit = Math.min((Math.floor(cols) * 42) / w, (Math.floor(rows) * 42) / h)
    width = Math.floor((w * fit) / 14) * 14
    height = Math.floor((h * fit) / 14) * 14
  }
  return FLASH_LIMIT
}

export function imageRequestTokens(model: Route, size?: Size) {
  const id = model.api?.id ?? model.modelID ?? model.id
  const flash = id ? /(?:^|\/)deepseek-(?:v4(?:\.1)?-)?flash(?:-|$)/i.test(id) : model.providerID === "deepseek"
  if (!flash) return DEFAULT_IMAGE_TOKENS
  return size ? flashTokens(size) : FLASH_LIMIT
}

// 内联载荷被换成一个短占位再计长度。留一点长度是因为 file part 的其余字段
// （type/mediaType/filename）本来就要占位置，占位串本身的贡献可以忽略。
const PLACEHOLDER = "data:image/*;base64,<image>"

// 261230 Red&Qiu PDF 的编码长度不是模型输入长度。按每页图像及正文预留上下文，
// 不明页数按一次 read 的整批预算估算。实际用量仍以上游回执为准。
export const PDF_PAGE_LIMIT = 10
const PDF_PAGE_TOKENS = 4096
const pdfPages = new WeakMap<object, number>()

// Only annotate the SDK projection. Never put accounting fields in the request or retain the file.
export function notePdfPages(part: object, pages: number | undefined) {
  if (pages !== undefined && Number.isSafeInteger(pages) && pages > 0 && pages <= PDF_PAGE_LIMIT)
    pdfPages.set(part, pages)
}

function inlinePdf(part: object, key: string, value: string) {
  if (key !== "url" && key !== "data") return false
  if (!("type" in part) || (part.type !== "file" && part.type !== "file-data" && part.type !== "url")) return false
  if (/^data:application\/pdf(?:;[^,]*)?;base64,/i.test(value.slice(0, 256))) return true
  // SDK tool outputs use bare base64. Links and references are ordinary strings.
  return key === "data" && "mediaType" in part && part.mediaType === "application/pdf" &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value.slice(0, 64))
}

// Local clips are mono 16 kHz PCM16. Count 10 context tokens/s rather
// than treating every four characters of the encoded WAV as a text token.
function clipTokens(value: string) {
  return Math.ceil((value.length * 0.75) / 3200)
}

function isImagePayload(container: unknown, key: string, value: string): boolean {
  const record = container as Record<string, unknown> | undefined
  if (key === "image" && record?.type === "image") return true
  if (key !== "url" && key !== "data") return false
  if (value.startsWith("data:image/")) return true
  const mediaType = record?.["mediaType"] ?? record?.["mime"]
  return typeof mediaType === "string" && mediaType.startsWith("image/")
}

/**
 * 数出一段模型消息里的**路由无关事实**：文本 token 数（chars/4）与各图发送尺寸。
 *
 * 内联载荷在计长度前换成占位串；远程图片 URL 原样保留（它本来就只占自己那点长度），
 * 但**同样计入一张图**——否则就成了反方向的失真：上游正是因为把图按结构 JSON 算成
 * 约 40 token 而让压缩迟到溢出。
 *
 * 之所以把"事实"和"定价"分开：调用方可以按对象引用缓存事实，等到真正要出数时再按
 * **当前路由**定价。缓存里存价钱的话，换模型之后留下的是上一条路由的价。
 */
export function countModelMessageContent(value: unknown) {
  const images: (Size | undefined)[] = []
  let media = 0
  const text = JSON.stringify(value, function (this: object, key: string, item: unknown) {
    if (typeof item !== "string") {
      // SDK v7 puts a URL object under data. Only the parent file part carries mediaType.
      // Inline data URLs are handled once below, when JSON visits the nested url string.
      if (
        key === "data" &&
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "url" &&
        "url" in item &&
        (item.url instanceof URL || typeof item.url === "string") &&
        /^https?:/i.test(String(item.url)) &&
        isImagePayload(this, key, "")
      )
        images.push(undefined)
      return item
    }
    if ((key === "url" || key === "data") && item.startsWith("data:audio/wav;base64,")) {
      media += clipTokens(item)
      return "data:audio/wav;base64,<audio>"
    }
    if (inlinePdf(this, key, item)) {
      media += (pdfPages.get(this) ?? PDF_PAGE_LIMIT) * PDF_PAGE_TOKENS
      return "data:application/pdf;base64,<pdf>"
    }
    if (!isImagePayload(this, key, item)) return item
    images.push(sentSize(item))
    // 远程 URL 原样留着；内联载荷换占位 —— 既包括 `data:image/...;base64,` 这种完整
    // data URL，也包括 { mediaType, data } 形态下的裸 base64。
    const remote = /^https?:/i.test(item)
    return remote ? item : PLACEHOLDER
  })
  return { text: Token.estimate(text ?? "") + media, images }
}

/** 按路由给模型消息估算 token：文本照旧 chars/4，图片按路由投影计价。 */
export function priceContent(facts: ReturnType<typeof countModelMessageContent>, model: Route) {
  return facts.images.reduce((total, size) => total + imageRequestTokens(model, size), facts.text)
}

export function estimateModelMessages(messages: unknown, model: Route): number {
  return priceContent(countModelMessageContent(messages), model)
}

/* --------------------------------------------------------------------------
   260923 Red 工具结果在模型侧的硬预算。

   缺口：图片与工具输出的**字节**闸门已经有两道（read.ts 的附件上限、
   session/tools.ts 的 5MB base64 + 32 条），但字节不等于模型开销 —— 32 张各自
   合法通过字节闸门的图，在模型侧是 32 × 视觉投影的账。字节线管的是内存，这条
   管的是上下文，此前**一条都没有**（tool/read.ts 的图片分支和 summary.diffs
   就是同一类"写的时候没人问上限"）。

   取 14,000 的理由：它高于既有纯文本上限（tool/truncate.ts 默认 MAX_BYTES =
   50 KiB ≈ 12,800 token），所以**纯文本工具结果的行为逐字节不变**，这条线只对
   「文本 + 附件」的合成结果生效。
   -------------------------------------------------------------------------- */
export const TOOL_RESULT_TOKEN_BUDGET = 14_000
// 260928 Red MCP limits do not cover plugin and replay paths, so the shared fitter enforces them too.
export const MAX_ATTACHMENT_BASE64_BYTES = 5 * 1024 * 1024
export const MAX_ATTACHMENTS = 32
// 261018 Red GUI 图片附件限制为每张 10 MiB、每条消息总计 20 MiB。
export const MAX_IMAGE_SOURCE_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_SOURCE_TOTAL_BYTES = 20 * 1024 * 1024

/**
 * 261015 Red 读盘前的附件字节闸门（审计 A02）。
 *
 * `MAX_ATTACHMENT_BASE64_BYTES` 管的是「**已经在内存里**的 base64 载荷」，而 prompt.ts 的二进制
 * 附件分支是先把整个文件读进来再 base64 —— 上游没有任何尺寸检查，一个 500MB 的 .bin 就是约
 * 1.9GB 瞬时内存，且当时还是 unbounded 并发。这里按 base64 长度公式（4*ceil(n/3)）反算原始字节
 * 上限，取 3/4 的保守近似，让超限文件**一个字节都不读进内存**（与 `tool/read.ts` 的图片分支同形）。
 * 边界附近的文件仍由 fitter 按同一常量裁决，两道闸门不互相矛盾。
 */
export function attachmentInlineBytesExceeded(bytes: number | bigint): boolean {
  return Number(bytes) > Math.floor((MAX_ATTACHMENT_BASE64_BYTES * 3) / 4)
}

export function splitByImageSourceBudget<T>(
  items: readonly { part: T; bytes: number }[],
  maxEach = MAX_IMAGE_SOURCE_BYTES,
  maxTotal = MAX_IMAGE_SOURCE_TOTAL_BYTES,
) {
  let total = 0
  const accepted = new Set<T>()
  const overflow = new Set<T>()
  for (const item of items) {
    if (item.bytes > maxEach || total + item.bytes > maxTotal) {
      overflow.add(item.part)
      continue
    }
    total += item.bytes
    accepted.add(item.part)
  }
  return { accepted, overflow, total }
}

/**
 * 261015 Red 按 `MAX_ATTACHMENTS` 把 parts 切成「内联」与「超量」两段，**保持原有顺序**。
 *
 * 超量部分刻意不静默丢弃：调用方要为每个超量附件补一句可读说明（审计 A02：给可见、可恢复的
 * 失败说明，不破坏顺序、不丢失细节）。非附件（文本 / agent part）不计数也不参与限额 —— 它们的
 * 解析是廉价的，卡它们只会误伤正常输入。
 */
export function splitByAttachmentBudget<T>(
  parts: readonly T[],
  isAttachment: (part: T) => boolean,
  max = MAX_ATTACHMENTS,
) {
  let used = 0
  const inline: T[] = []
  const overflow: T[] = []
  for (const part of parts) {
    if (!isAttachment(part)) inline.push(part)
    else if (used < max) {
      used++
      inline.push(part)
    } else overflow.push(part)
  }
  return { inline, overflow }
}

// 附件全占满时仍给文本留的预览额度。附件不可拆，文本可以两头截，所以丢附件之前
// 先把这段额度保住，否则一个纯图结果会把正文挤成空串，模型失去全部上下文。
const TEXT_FLOOR = 400

// file part 的 JSON 包壳（键名 + 占位串）本身也进模型上下文。密图结果里它不可忽略：
// 一张图约 82 字符，32 张就是约 660 token。按 32 计（≈128 字符）留一点余量，否则
// 「预算只算正文和投影」的账会在附件密集时系统性低估。
const ATTACHMENT_ENVELOPE_TOKENS = 32

// 文本截断的省略标记要占位置（含被省略的字符数，长度随数字位数变化）。预留一个安全
// 上界，否则标记本身就能把总账顶过线。
const MARKER_RESERVE = 120

/**
 * 一条附件在预算里占多少：视觉投影 + JSON 包壳。
 *
 * 260923 Red **非图片媒体（PDF）刻意计 0**：真实开销按页计、从字节推不出来。按
 * base64/4 计的话 5MB 就是约 1.7M token，会把每一个合法 PDF 都判出局。
 */
export function attachmentRequestTokens(mime: string, model: Route, url?: string): number {
  if (mime === "audio/wav" && url) return clipTokens(url) + ATTACHMENT_ENVELOPE_TOKENS
  if (!mime.startsWith("image/")) return 0
  return imageRequestTokens(model, url ? sentSize(url) : undefined) + ATTACHMENT_ENVELOPE_TOKENS
}

function attachmentPayloadBytes(url: string) {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",")
    return comma === -1 ? Number.POSITIVE_INFINITY : Buffer.byteLength(url.slice(comma + 1), "utf8")
  }
  // 260928 Red tool URLs are not fetched here, so non-data schemes have no verifiable payload size.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return Number.POSITIVE_INFINITY
  return Buffer.byteLength(url, "utf8")
}

/**
 * 按 token 预算双端截断文本（head 80% / tail 20%，与 tool/truncate.ts 和压缩摘要同比例，
 * 尾部常是结论或报错）。
 *
 * token ↔ 字符用 CHARS_PER_TOKEN 换算，与 Token.estimate 同一口径 —— 换成别的比例，
 * 「估算不超预算」这个承诺就不成立了。
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  const usable = Math.max(0, maxTokens * CHARS_PER_TOKEN - MARKER_RESERVE)
  if (text.length <= usable) return text
  const head = Math.floor(usable * 0.8)
  const tail = usable - head
  const omitted = text.length - usable
  const marker = `\n[... ${omitted} chars omitted, tool result over the model-visible token budget ...]\n`
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`
}

export interface FittedToolResult<T> {
  text: string
  attachments: T[]
  /** 被附件硬限或模型预算挡在门外的附件（尾部），按原顺序，供调用方另存。 */
  dropped: T[]
  truncated: boolean
}

/**
 * 把一条工具结果（文本 + 附件）压进 TOOL_RESULT_TOKEN_BUDGET。
 *
 * 附件先按字节数和数量硬限保留前缀，再按 token 预算分配；未知大小的 scheme URL 不发送。
 * 取舍顺序是刻意的：**先截文本、后丢附件**。文本可拆（两头各留一段），附件不可拆；
 * 因此 token 限制丢附件前先保住 TEXT_FLOOR 的正文预览。
 *
 * `options.notice` 是调用方打算追加的提示（比如「完整内容在 <路径>」）。那条提示本身
 * 也进模型上下文，所以显式从预算里扣掉，而不是猜一个固定预留值。
 */
export function fitToolResult<T extends { mime: string; url: string }>(
  input: { text: string; attachments?: T[] },
  model: Route,
  options?: { notice?: string },
): FittedToolResult<T> {
  const allAttachments = input.attachments ?? []
  const attachments: T[] = []
  for (const attachment of allAttachments) {
    if (attachments.length >= MAX_ATTACHMENTS || attachmentPayloadBytes(attachment.url) > MAX_ATTACHMENT_BASE64_BYTES)
      break
    attachments.push(attachment)
  }
  const hardLimitTruncated = attachments.length < allAttachments.length
  const prices = attachments.map((item) => attachmentRequestTokens(item.mime, model, item.url))
  const total = prices.reduce((sum, price) => sum + price, 0)
  if (!hardLimitTruncated && Token.estimate(input.text) + total <= TOOL_RESULT_TOKEN_BUDGET)
    return { text: input.text, attachments, dropped: [], truncated: false }

  const budget = TOOL_RESULT_TOKEN_BUDGET - Token.estimate(options?.notice ?? "")
  const ceiling = budget - TEXT_FLOOR
  const kept: T[] = []
  let spent = 0
  for (const [index, price] of prices.entries()) {
    if (spent + price > ceiling) break
    kept.push(attachments[index]!)
    spent += price
  }
  return {
    text: truncateToTokens(input.text, budget - spent),
    attachments: kept,
    dropped: allAttachments.slice(kept.length),
    truncated: true,
  }
}

/** 按与 fitToolResult 相同的口径估价一条工具结果（文本 + 附件），供测试与断言使用。 */
export function estimateToolResult(
  input: { text: string; attachments?: Array<{ mime: string; url?: string }> },
  model: Route,
): number {
  return (
    Token.estimate(input.text) +
    (input.attachments ?? []).reduce(
      (sum, attachment) => sum + attachmentRequestTokens(attachment.mime, model, attachment.url),
      0,
    )
  )
}

export * as ImageTokens from "./image-tokens"
