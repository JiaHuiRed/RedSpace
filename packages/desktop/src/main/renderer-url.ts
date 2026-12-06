export const rendererProtocol = "oc"
export const rendererHost = "renderer"

// V2 is the default entry. V1 stays reachable for one release through an
// explicit `--gui-v1` launch flag; there is no stored setting and the pet
// window keeps its own HTML. `--gui-v2` is still accepted so existing launch
// scripts keep working.
export function rendererEntry(argv: readonly string[] = process.argv) {
  if (argv.includes("--gui-v1")) return "index.html"
  return "v2.html"
}

export function rendererPage(html: string, devUrl = process.env.ELECTRON_RENDERER_URL) {
  return devUrl ? new URL(html, devUrl).toString() : `${rendererProtocol}://${rendererHost}/${html}`
}

export function isTrustedRendererUrl(value?: string, html = false, devUrl = process.env.ELECTRON_RENDERER_URL) {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)
  if (html && !url.pathname.endsWith(".html")) return false
  if (url.protocol === `${rendererProtocol}:` && url.host === rendererHost) return true
  if (!devUrl || !URL.canParse(devUrl)) return false
  return url.origin === new URL(devUrl).origin
}
