// Keep automation and tool responses unchanged. This optional side channel carries
// viewport frames from the exact Playwright page, not a second navigation.
export function localPreviewUrl(raw) {
  try {
    const url = new URL(raw)
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  } catch {
    return false
  }
}

export function livePreview(extra, target) {
  const token = extra?._meta?.progressToken
  if (extra?._meta?.["redspace/webqaPreview"] !== true || token === undefined || !localPreviewUrl(target)) return
  let sequence = 0
  let current
  let stopped = false
  let last
  const send = (value) =>
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: ++sequence, message: "redspace:webqa:" + value },
      })
      .catch(() => {})
  void send("start")
  let pending
  const sample = () => {
    if (pending || stopped || extra.signal.aborted || !current || current.isClosed()) return pending
    const page = current
    const url = page.url()
    if (!localPreviewUrl(url)) {
      if (last) {
        last = undefined
        void send("clear")
      }
      return
    }
    pending = (async () => {
      const image = await page.screenshot({ type: "jpeg", quality: 56, scale: "css", timeout: 350 })
      // Drop stale frames on tab switch/redirect and never send external-page pixels.
      if (stopped || current !== page || page.url() !== url || !localPreviewUrl(page.url())) return
      const encoded = image.toString("base64")
      // Keep only origin + path; search and fragment can contain local credentials.
      const at = new URL(url)
      const location = at.origin + at.pathname
      if (location.length > 2048 || encoded.length > 240_000) return
      const sample = JSON.stringify({ jpeg: encoded, location })
      if (sample === last) return
      last = sample
      await send(sample)
    })()
      .catch(() => {})
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  const timer = setInterval(sample, 300)
  timer.unref?.()
  return {
    show(page) {
      if (current === page) return
      current = page
      if (last) {
        last = undefined
        void send("clear")
      }
    },
    async finish() {
      clearInterval(timer)
      // An in-flight sample can predate the last click/scroll. Wait for it,
      // then sample the finished page once before releasing the tool call.
      if (pending) await pending
      await sample()
      stopped = true
    },
  }
}
