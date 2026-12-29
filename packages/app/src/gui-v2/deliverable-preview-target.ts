import { encodeFilePath, isWindowsRoot } from "@/context/file/path"
import { projectHtmlPreviewTarget, type HtmlPreviewTarget } from "./html-preview-path"
import { workspaceRelativePath } from "./turn-deliverables"
import type { WorkspaceEntry } from "./workspace-sessions"

const textExtension = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|svelte|vue|py|rs|go|java|kt|kts|cs|c|cc|cpp|h|hpp|rb|php|lua|gd|gdshader|sh|bash|zsh|fish|ps1|psm1|bat|cmd|sql|md|markdown|txt|json[5c]?|ya?ml|toml|ini|cfg|conf|xml|csv|tsv|log|diff|patch|graphql|gql|rst|adoc|tex|properties|gradle|cmake|zig|swift|dart|lock)$/i
const textName = /^(?:(?:Dockerfile|Containerfile|Makefile)(?:\..+)?|CMakeLists\.txt|LICENSE(?:\..+)?|NOTICE|README|\.gitignore|\.gitattributes|\.editorconfig)$/i

// Browser-decodable images only. SVG is rendered through <img>, as a static image.
export const previewImage = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i
export const previewMarkdown = /\.(?:md|markdown)$/i

export function deliverablePreviewTarget(directory: string, path: string):
  | { kind: "html"; target: HtmlPreviewTarget }
  | { kind: "file"; path: string }
  | undefined {
  if (!directory.trim() || !path || /^[\\/]/.test(path) || /[:\0]/.test(path)) return
  const normalized = isWindowsRoot(directory) ? path.replaceAll("\\", "/") : path
  const parts = normalized.split("/")
  if (parts.some((part) => !part || part === "." || part === "..")) return
  const html = projectHtmlPreviewTarget(directory, normalized)
  if (html) return { kind: "html", target: html }
  const name = parts.at(-1)!
  if (textExtension.test(name) || textName.test(name) || previewImage.test(name)) return { kind: "file", path: normalized }
}

export function previewTargetFromLink(directory: string, href: string) {
  // Only explicit workspace-relative links; don't intercept web links, anchors,
  // custom protocols or paths outside the selected workspace.
  if (!href || href.startsWith("#") || /^[\\/]/.test(href) || href.includes(":")) return
  try {
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]!).replace(/^\.\//, "")
    return deliverablePreviewTarget(directory, path)
  } catch {
    return
  }
}

// Quoted prose can have clickable links, but isn't a new delivery. Keep code literal
// even when the fence itself is inside a blockquote.
const quotePrefix = /^(?: {0,3}>[ \t]?)+/
function* proseLines(lines: string[]) {
  let fence: { marker: string; quote: string } | undefined
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (fence && !raw.startsWith(fence.quote)) fence = undefined
    const quote = fence?.quote ?? quotePrefix.exec(raw)?.[0] ?? ""
    const line = raw.slice(quote.length)
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = { marker, quote }
      else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && line.trim() === marker) fence = undefined
      continue
    }
    if (fence || /^(?: {4}|\t)/.test(line) || line.includes("`")) continue
    yield { i, quote, line }
  }
}

const officeLink = /\.(?:pdf|docx?|xlsx?|pptx?)$/i
const thumbnailImage = /\.(?:png|jpe?g|webp)$/i

// Markdown-it rejects file: URLs. Keep the drive for click-only external documents,
// but only a path relative to the current workspace can enter the thumbnail reader.
export function workspaceFileLinks(directory: string, text: string) {
  if (!directory || !/file:\/\/\//i.test(text)) return text
  const windows = isWindowsRoot(directory)
  const lines = text.split("\n")
  for (const { i, quote, line } of proseLines(lines)) {
    const next = lines[i + 1]?.startsWith(quote) ? lines[i + 1]!.slice(quote.length) : undefined
    // A hard line break between the caption and the URL is common in saved replies.
    const split = next && /\]\s*$/.test(line) && /^ {0,3}\(file:\/\/\//i.test(next) && !next.includes("`")
    const source = split ? line.trimEnd() + "\n" + next : line
    const result = source.replace(
      /(\[[^\]\r\n]{0,256}\])[ \t]*(?:\n {0,3})?\(file:\/\/\/(?!\/)([^()?#\r\n]{1,1500})\)/gi,
      (link, label, raw: string) => {
        if (windows && !/^[a-z]:\//i.test(raw)) return link
        const target = messageFileTarget(directory, windows ? raw : "/" + raw)
        if (target?.kind !== "file" && target?.kind !== "open" && target?.kind !== "external") return link
        if (!officeLink.test(target.path) && !thumbnailImage.test(target.path)) return link
        const href = encodeFilePath(target.path).replace(/^\/(?=[a-z]:\/)/i, "").replaceAll("(", "%28").replaceAll(")", "%29")
        return label + "(" + href + ")"
      },
    )
    if (split && result.includes("\n")) continue
    lines[i] = quote + result
    if (split) lines[i + 1] = quote.trimEnd()
  }
  return lines.join("\n")
}

// Only a standalone reference is a preview request. Bare drive images stay click-only.
export function* replyLinks(directory: string, text: string) {
  const lines = workspaceFileLinks(directory, text).split(/\r?\n/)
  for (const { quote, line } of proseLines(lines)) {
    if (quote) continue
    const match = /^ {0,3}(?:[-*+] +|\d+[.)] +)?(?:\*\*|__)?!?\[([^\]\r\n]{0,256})\]\(([^\s()]{1,4096})\)(?:\*\*|__)?\s*$/.exec(line)
    if (!match) continue
    const href = match[2]!
    const image = previewTargetFromLink(directory, href)
    if (image?.kind === "file" && thumbnailImage.test(image.path)) {
      yield { kind: "image" as const, path: image.path, label: match[1] || image.path }
      continue
    }
    const doc = messageFileTarget(directory, href)
    if ((doc?.kind === "open" || doc?.kind === "external") && officeLink.test(doc.path))
      yield { kind: "document" as const, path: doc.path, external: doc.kind === "external", label: match[1] }
  }
}

const systemDocument = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|epub|mp[34]|m4[av]|wav|ogg|flac|aac|opus|mov|avi|mkv|webm|wmv|zip|7z|rar|tar|gz)$/i

// Click-only fallback after the reader's preview handler. Never pass arbitrary
// extensions (shortcuts, installers, scripts) to the OS file association.
export function messageFileTarget(directory: string, href: string) {
  if (!directory || !href || href.startsWith("#") || href.includes("?")) return
  try {
    const [raw, fragment] = href.split("#")
    const windows = isWindowsRoot(directory)
    const decoded = decodeURIComponent(raw!)
    const source = (windows ? decoded.replaceAll("\\", "/") : decoded).replace(/^\.\//, "")
    const location = source.match(/:(\d+)(?::\d+)?$/)
    const line = Number(location?.[1] ?? fragment?.match(/^L(\d+)/)?.[1]) || undefined
    const file = location ? source.slice(0, location.index) : source
    const local = windows ? file.replace(/^[a-z]:\//i, "") : file.replace(/^\//, "")
    const parts = local.replace(/\/$/, "").split("/")
    if (parts.some((part) => !part || /[<>:"|?*\\\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(part))) return
    const path = workspaceRelativePath(file, directory)
    if (!path) {
      const absolute = windows ? /^[a-z]:\//i.test(file) : /^\/(?!\/)/.test(file)
      if (absolute && !location && fragment === undefined && officeLink.test(file))
        return { kind: "external" as const, path: windows ? file.replaceAll("/", "\\") : file }
      return
    }
    const preview = deliverablePreviewTarget(directory, path)
    if (preview?.kind === "file") return { ...preview, line }
    if (preview) return preview
    if (location || fragment !== undefined) return
    if (!file.endsWith("/") && windows && /\.exe$/i.test(path)) return { kind: "run" as const, path }
    if (!file.endsWith("/") && systemDocument.test(path)) return { kind: "open" as const, path }
    return { kind: "reveal" as const, path }
  } catch {
    return
  }
}

// Click only: never use a directory supplied by Markdown as a new SDK workspace.
// The automatic thumbnail collector must keep using previewTargetFromLink.
export function localImageTarget(directory: string, href: string, projects: readonly WorkspaceEntry[]) {
  let absolute: string
  try {
    absolute = decodeURIComponent(href.split(/[?#]/, 1)[0]!).replaceAll("/", "\\")
  } catch {
    return
  }
  if (!/^[a-z]:\\/i.test(absolute) || !previewImage.test(absolute)) return
  const parts = absolute.slice(3).split("\\")
  if (parts.some((part) => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part))) return

  const roots = [
    directory,
    ...projects.flatMap((project) => project.id === "global" ? [] : [project.directory, ...(project.sandboxes ?? [])]),
  ]
  for (const root of roots.sort((a, b) => b.length - a.length)) {
    const path = workspaceRelativePath(absolute, root)
    if (path) return { kind: "file" as const, directory: root, path, absolute }
  }
  return { kind: "reveal" as const, absolute }
}
