import type { AssistantMessage, Part, ToolPart } from "@redcode-ai/sdk/v2/client"
import { mediaKindFromPath } from "@redcode-ai/ui/pierre/media"
import { isWindowsRoot } from "@/context/file/path"

// Only verified foreground outputs can carry a path outside the workspace.
export type Delivery = {
  external: boolean
  bytes: number
  modified: number
  attachment: boolean
  version?: string
  presentation?: { slides: number; noteChars: number; chinese: boolean }
  source?: string
  sourceVersion?: string
  page?: number
  sheet?: string
  changed?: string[]
  pages: { number: number; path: string }[]
}

function version(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined
}

export const officeDocument = /\.(?:docx|pptx|xlsx)$/i
export type TurnDeliverable = {
  path: string
  kind: "document" | "page" | "image" | "audio" | "file"
  change: "created" | "updated" | "moved"
  messageID: string
  partID: string
  delivery?: Delivery
  patches?: string[]
  previousPaths?: string[]
}

// A link in the final answer is actionable, but never a receipt or a file-change event.
export type TurnFile = TurnDeliverable | {
  path: string
  kind: "document"
  change: "linked"
  external: boolean
  label: string
  messageID: string
  partID: string
  patches?: never
  previousPaths?: never
  delivery?: never
}

function kind(path: string): TurnDeliverable["kind"] {
  if (officeDocument.test(path) || /\.(md|markdown|pdf)$/i.test(path)) return "document"
  if (/\.html?$/i.test(path)) return "page"
  const media = mediaKindFromPath(path)
  if (media === "image" || media === "svg") return "image"
  if (media === "audio") return "audio"
  return "file"
}

// 只认工作区内的路径：外部文件打不开也不该混进这一轮的成果。保留文件名里的 # % ? 和
// POSIX 反斜杠，只把 Windows 分隔符规范化后再做目录包含与 .. 越界判定。
export function workspaceRelativePath(input: unknown, directory: string) {
  if (typeof input !== "string" || !input || !directory) return
  const windows = isWindowsRoot(directory)
  const path = windows ? input.replaceAll("\\", "/") : input
  const root = (windows ? directory.replaceAll("\\", "/") : directory).replace(/\/+$/, "")
  const compare = (value: string) => (windows ? value.toLowerCase() : value)
  const absolute = path.startsWith("/") || /^[A-Za-z]:/.test(path)
  if (absolute && !compare(path).startsWith(compare(root) + "/")) return
  const segments: string[] = []
  for (const segment of (absolute ? path.slice(root.length + 1) : path).split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (!segments.length) return
      segments.pop()
    } else segments.push(segment)
  }
  return segments.length ? segments.join("/") : undefined
}

export function collectTurnDeliverables(input: {
  userMessageID: string
  directory: string
  messages: readonly AssistantMessage[]
  parts: (messageID: string) => readonly Part[]
}): TurnDeliverable[] {
  const files = new Map<string, TurnDeliverable>()
  const key = (path: string) => (isWindowsRoot(input.directory) ? path.toLowerCase() : path)
  const put = (
    path: unknown,
    change: TurnDeliverable["change"],
    part: ToolPart,
    { delivery, patch, from }: { delivery?: Delivery; patch?: unknown; from?: string } = {},
  ) => {
    // Remove the source even if the destination leaves the workspace.
    const source = from ? files.get(key(from)) : undefined
    if (from) files.delete(key(from))
    const relative = delivery?.external && typeof path === "string" ? path : workspaceRelativePath(path, input.directory)
    if (!relative) return
    const previous = change === "moved" ? source : files.get(key(relative))
    const previousPaths = from ? [...(source?.previousPaths ?? []), from] : previous?.previousPaths
    // Only replay complete, path-specific receipts. Never substitute the live/latest diff for an earlier turn.
    const patches = previous ? previous.patches : []
    const recorded = patches && typeof patch === "string" && /^@@ /m.test(patch) &&
      patches.length < 64 && patches.reduce((n, p) => n + p.length, patch.length) <= 512 * 1024
    files.set(key(relative), {
      ...(recorded && { patches: [...patches, patch] }),
      ...(previousPaths && { previousPaths }),
      path: relative,
      kind: kind(relative),
      change: change === "updated" && previous ? previous.change : change,
      messageID: part.messageID,
      partID: part.id,
      ...(delivery && { delivery }),
    })
  }
  // 归属用 parentID 而不是消息位置：steering 回执和其它轮的 assistant 不能混进来；
  // 只有 completed 的工具才有真实落盘结果，running/error 都还不是证据。
  for (const message of input.messages) {
    if (message.parentID !== input.userMessageID) continue
    for (const part of input.parts(message.id)) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      const { metadata, input: args } = part.state
      if (((part.tool === "bash" && metadata.exit === 0) || part.tool === "office") && Array.isArray(metadata.deliveries)) {
        for (const output of metadata.deliveries) {
          if (typeof output?.path !== "string" || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(output.path) ||
            !/\.(pptx|docx|xlsx|pdf|csv|md|txt|png|jpe?g|webp)$/i.test(output.path) ||
            !Number.isFinite(output.modified) || !(output.bytes > 0)) continue
          const pages: Delivery["pages"] = []
          for (const page of Array.isArray(output.pages) ? output.pages : []) {
            const path = workspaceRelativePath(page?.path, input.directory)
            if (path && /\.(png|jpe?g|webp)$/i.test(path) && Number.isInteger(page.number) && page.number > 0)
              pages.push({ path, number: page.number })
          }
          const delivery: Delivery = {
            external: !workspaceRelativePath(output.path, input.directory),
            bytes: output.bytes, modified: output.modified, attachment: output.attachment === true, pages,
            version: version(output.version),
            ...(Number.isInteger(output.presentation?.slides) && output.presentation.slides > 0 && {
              presentation: {
                slides: output.presentation.slides,
                noteChars: Number.isInteger(output.presentation.noteChars) ? output.presentation.noteChars : 0,
                chinese: output.presentation.chinese === true,
              },
            }),
            ...(part.tool === "office" && {
              source: typeof output.source === "string" ? output.source : undefined,
              sourceVersion: version(output.sourceVersion),
              page: Number.isInteger(output.page) && output.page > 0 ? output.page : undefined,
              sheet: typeof output.sheet === "string" ? output.sheet : undefined,
              changed: Array.isArray(output.changed) ? output.changed.filter((loc: unknown) => typeof loc === "string") : undefined,
            }),
          }
          put(output.path, output.change === "created" ? "created" : "updated", part, { delivery })
        }
      }
      if (metadata.changed === false || metadata.blocked === true) continue
      if (part.tool === "write") {
        put(metadata.filepath ?? args.filePath, metadata.exists === false ? "created" : "updated", part, {
          patch: metadata.filepath ? metadata.diff : undefined,
        })
      }
      if (part.tool === "edit") {
        const diff = metadata.filediff
        if (diff && typeof diff === "object" && "file" in diff) {
          put(diff.file, "updated", part, { patch: "patch" in diff ? diff.patch : metadata.diff })
        } else put(args.filePath, "updated", part)
      }
      // 生成与编辑都拒绝覆盖，永远落一个新文件；解析后的路径是唯一输出证据。
      if (part.tool === "image") put(metadata.filepath, "created", part)
      if (part.tool !== "apply_patch" || !Array.isArray(metadata.files)) continue
      for (const file of metadata.files) {
        if (!file || typeof file !== "object") continue
        if (file.type === "delete") {
          const path = workspaceRelativePath(file.filePath, input.directory)
          if (path) files.delete(key(path))
          continue
        }
        if (file.movePath) {
          put(file.movePath, "moved", part, { from: workspaceRelativePath(file.filePath, input.directory), patch: file.patch })
        } else put(file.filePath, file.type === "add" ? "created" : "updated", part, { patch: file.patch })
      }
    }
  }
  // 可直接阅读的输出在前；每组内保留操作顺序。
  return [...files.values()].sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file"))
}
