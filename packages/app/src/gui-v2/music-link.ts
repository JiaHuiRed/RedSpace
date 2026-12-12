export function musicURL(value: string, base?: string) {
  const url = URL.parse(value.trim(), base)
  if (url && (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url
}

// Probe separately: a bad link must not stop the current song. Media can also
// play cross-origin streams that do not grant JavaScript access via fetch.
function playable(url: URL, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<boolean>((resolve) => {
    const audio = new Audio()
    function finish(ok: boolean) {
      signal.removeEventListener("abort", abort)
      audio.onloadedmetadata = audio.onerror = null
      audio.removeAttribute("src")
      audio.load()
      resolve(ok)
    }
    const abort = () => finish(false)
    signal.addEventListener("abort", abort)
    audio.preload = "metadata"
    audio.onloadedmetadata = () => finish(true)
    audio.onerror = abort
    audio.src = url.href
  })
}

export async function resolveMusicLink(url: URL, signal: AbortSignal) {
  if (await playable(url, signal)) return url
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" })
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/html") || !response.body) {
    await response.body?.cancel()
    return
  }

  // Read only the start of a page. Template contents stay inert: never attach
  // remote markup, execute scripts or request its images and frames.
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let html = ""
  let remaining = 512 * 1024
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read()
      if (done) break
      html += decoder.decode(value.subarray(0, remaining), { stream: true })
      remaining -= value.byteLength
    }
  } finally {
    await reader.cancel()
  }
  const template = document.createElement("template")
  template.innerHTML = html + decoder.decode()
  const page = template.content
  const base = musicURL(page.querySelector("base[href]")?.getAttribute("href") ?? "", response.url)
  const seen = new Set([url.href])
  for (const node of page.querySelectorAll(
    'audio[src], audio source[src], meta[property="og:audio"], meta[property="og:audio:url"], meta[property="og:audio:secure_url"], link[as="audio"][href]',
  )) {
    const value = node.getAttribute("src") ?? node.getAttribute("content") ?? node.getAttribute("href")
    if (!value?.trim()) continue
    const source = musicURL(value, base?.href ?? response.url)
    if (!source || seen.has(source.href)) continue
    if (await playable(source, signal)) return source
    seen.add(source.href)
    if (seen.size >= 5) break
  }
}
