import { isWindowsRoot } from "@/context/file/path"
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
