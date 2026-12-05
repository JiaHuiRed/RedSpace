// GUI V2 HTML 预览的纯规则层：目标类型、路径校验、沙盒文档边界。
// 这里不碰 DOM 与网络，便于消息产物入口和工程面板共用同一套判定。
import type { ToolPart } from "@redcode-ai/sdk/v2/client"
import { canonicalizeTreePath, isWindowsRoot } from "../context/file/path"

// 只允许脚本；不给 same-origin / top-navigation / popups / forms，
// 文档即使主动跳转也出不了这个 iframe，更碰不到宿主文档。
export const HTML_PREVIEW_SANDBOX = "allow-scripts"
export const HTML_PREVIEW_LOCAL_LIMIT = 5 * 1024 * 1024

export type HtmlPreviewTarget =
  | { source: "project"; path: string }
  | { source: "local"; file: File }

export function isHtmlPreviewFile(name: string) {
  const lower = name.toLowerCase()
  return lower.endsWith(".html") || lower.endsWith(".htm")
}

// 绝对路径、盘符、UNC、file:// 一律不当作项目内文件；冒号连 ADS/盘符相对路径一起挡掉。
export function normalizeHtmlPreviewPath(directory: string, path: string): string | undefined {
  if (!directory.trim() || !path) return
  const raw = path.trim()
  if (!raw || /^[\\/]/.test(raw) || raw.includes(":") || raw.includes("\0")) return
  const segments = canonicalizeTreePath(raw, isWindowsRoot(directory)).split("/")
  if (segments.some((segment) => segment === "..")) return
  const clean = segments.filter((segment) => segment && segment !== ".")
  const name = clean[clean.length - 1]
  if (!name || !isHtmlPreviewFile(name)) return
  return clean.join("/")
}

export function projectHtmlPreviewTarget(directory: string, path: string) {
  const normalized = normalizeHtmlPreviewPath(directory, path)
  return normalized ? { source: "project" as const, path: normalized } : undefined
}

// 工具元数据里的 filepath 是绝对路径（write 与 edit 同族），先核对它确实落在当前 directory
// 内，再提成相对路径交给统一判定；不假设 SDK 会替我们返回相对路径。
export function toolHtmlPreviewTarget(directory: string, part: ToolPart) {
  if ((part.tool !== "write" && part.tool !== "edit") || part.state.status !== "completed") return
  const filepath = part.state.metadata.filepath
  if (typeof filepath !== "string") return
  const relative = projectRelativePath(directory, filepath)
  if (!relative) return
  return projectHtmlPreviewTarget(directory, relative)
}

export function toolHtmlPreviewTargets(directory: string, part: ToolPart) {
  if (part.tool !== "apply_patch") {
    const target = toolHtmlPreviewTarget(directory, part)
    return target ? [target] : []
  }
  if (part.state.status !== "completed" || !Array.isArray(part.state.metadata.files)) return []
  return part.state.metadata.files.flatMap((file: unknown) => {
    if (!file || typeof file !== "object" || !("type" in file) || file.type === "delete") return []
    const path = "movePath" in file && file.movePath ? file.movePath : "filePath" in file && file.filePath
    const relative = typeof path === "string" && projectRelativePath(directory, path)
    const target = relative && projectHtmlPreviewTarget(directory, relative)
    return target ? [target] : []
  })
}

function trimTrailingSlash(value: string) {
  const trimmed = value.replace(/\/+$/, "")
  return trimmed === "" ? "/" : trimmed
}

// 与 normalizeHtmlPreviewPath 不同，这里处理的是绝对路径的目录包含判定：
// Windows 分隔符/大小写都不敏感，POSIX 保留大小写；只返回严格的目录内相对路径。
function projectRelativePath(directory: string, filepath: string) {
  if (!directory.trim() || !filepath || filepath.includes("\0")) return
  const windows = isWindowsRoot(directory)
  const separators = windows ? /[\\/]+/g : /\/+/g
  const root = trimTrailingSlash(directory.replace(separators, "/"))
  const target = trimTrailingSlash(filepath.replace(separators, "/"))
  if (!root || !target) return
  const fold = (value: string) => (windows ? value.toLowerCase() : value)
  const prefix = root === "/" ? "/" : `${root}/`
  if (!fold(target).startsWith(fold(prefix))) return
  const relative = target.slice(prefix.length)
  if (!relative || relative.split("/").some((segment) => segment === ".." || segment === ".")) return
  return relative
}

export function htmlPreviewTargetName(target: HtmlPreviewTarget) {
  if (target.source === "local") return target.file.name
  const segments = target.path.split(/[\\/]/)
  return segments[segments.length - 1] || target.path
}

export function htmlPreviewTargetKey(target: HtmlPreviewTarget) {
  if (target.source === "project") return `project:${target.path}`
  return `local:${target.file.name}:${target.file.size}:${target.file.lastModified}`
}

// CSP 边界先于用户正文：不加载任何外部资源，不提交表单，不认 <base>。
// 内联脚本/样式保留，让单文件页自己的交互能跑；脚本拿不到宿主的同源权限。
const BOUNDARY = [
  "<!doctype html>",
  '<meta charset="utf-8">',
  '<meta name="referrer" content="no-referrer">',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; media-src data:; font-src data:; frame-src \'none\'; form-action \'none\'; base-uri \'none\'">',
].join("")

export function htmlPreviewDocument(source: string) {
  return `${BOUNDARY}${source}`
}
