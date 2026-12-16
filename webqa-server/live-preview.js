// Match session/webqa-preview.ts without lowering the quality of normal previews.
const MAX_BASE64 = 240_000
const CAPTURE_MS = 350

// Chromium can scale the visible area while capturing it. Never resize the
// automation viewport, open another tab, or expose screenshot bytes to page JS.
async function smallerFrame(page, valid) {
  // CDP sends have no per-command timeout. A slow preview must not hold up
  // the tool's final screenshot or its reply, even during session attachment.
  const opening = page.context().newCDPSession(page)
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Preview capture timed out")), CAPTURE_MS)
  })
  const bounded = (request) => Promise.race([request, deadline])
  try {
    const session = await bounded(opening)
    if (!valid()) return
    const { cssVisualViewport: view } = await bounded(session.send("Page.getLayoutMetrics"))
    const { pageX: x, pageY: y, clientWidth: width, clientHeight: height } = view
    // Aim for a 640x400 pixel budget at the original aspect ratio. A second,
    // smaller pass bounds unusually noisy frames and high device pixel ratios.
    const fit = Math.min(1, Math.sqrt((640 * 400) / (width * height)))
    for (const scale of [fit, fit / 2]) {
      if (!valid()) return
      const { data } = await bounded(
        session.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: 48,
          captureBeyondViewport: false,
          clip: { x, y, width, height, scale },
        }),
      )
      if (data.length <= MAX_BASE64) return data
    }
  } finally {
    clearTimeout(timer)
    void opening.then((session) => session.detach()).catch(() => {})
  }
}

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
  let revision = 0
  const navigated = (frame) => {
    if (frame === current.mainFrame()) {
      revision++
      wake()
    }
  }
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
  let timer
  let quiet = 0
  let finishing = false
  const schedule = () => {
    clearTimeout(timer)
    if (finishing || extra.signal.aborted) return
    timer = setTimeout(
      () => {
        void sample()
        schedule()
      },
      quiet >= 4 ? 1200 : quiet >= 2 ? 600 : 300,
    )
    timer.unref?.()
  }
  function wake() {
    if (!quiet) return
    quiet = 0
    schedule()
  }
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
    // Returning to the same URL or tab still invalidates an in-flight sample.
    const started = revision
    const valid = () =>
      !stopped && !extra.signal.aborted && started === revision && !page.isClosed() && page.url() === url
    pending = (async () => {
      const image = await page.screenshot({ type: "jpeg", quality: 56, scale: "css", timeout: CAPTURE_MS })
      if (!valid()) return
      const encoded = image.length <= (MAX_BASE64 / 4) * 3 ? image.toString("base64") : await smallerFrame(page, valid)
      if (!encoded || !valid()) return
      // Keep only origin + path; search and fragment can contain local credentials.
      const at = new URL(url)
      const location = at.origin + at.pathname
      if (location.length > 2048) return
      const sample = JSON.stringify({ jpeg: encoded, location })
      if (sample === last) {
        quiet++
        return
      }
      wake()
      last = sample
      await send(sample)
    })()
      .catch(() => {})
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  schedule()
  return {
    show(page) {
      wake()
      if (current === page) return
      current?.off("framenavigated", navigated)
      revision++
      current = page
      current.on("framenavigated", navigated)
      if (last) {
        last = undefined
        void send("clear")
      }
    },
    async finish() {
      finishing = true
      clearTimeout(timer)
      // An in-flight sample can predate the last click/scroll. Wait for it,
      // then sample the finished page once before releasing the tool call.
      if (pending) await pending
      await sample()
      stopped = true
      current?.off("framenavigated", navigated)
    },
  }
}
