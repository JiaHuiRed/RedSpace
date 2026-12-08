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
      if (encoded.length > 240_000 || encoded === last) return
      last = encoded
      await send(encoded)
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
      current = page
    },
    async finish() {
      clearInterval(timer)
      if (!pending) await sample()
      else await pending
      stopped = true
    },
  }
}
