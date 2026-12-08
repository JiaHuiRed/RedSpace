import { isWindowsRoot } from "@/context/file/path"
import { projectHtmlPreviewTarget, type HtmlPreviewTarget } from "./html-preview-path"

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
