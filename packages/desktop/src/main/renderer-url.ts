export const rendererProtocol = "oc"
export const rendererHost = "renderer"

// V1 已退役：V2 是唯一入口。旧启动参数（--gui-v1 / --gui-v2）不再生效，
// 老脚本照常启动时落到 V2；桌宠窗口保留自己的 HTML。
export function rendererEntry() {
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
