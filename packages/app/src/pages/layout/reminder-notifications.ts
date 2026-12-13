import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"

export function pollReminderNotifications(
  api: OpencodeClient["global"]["reminder"],
  present: (text: string) => Promise<void>,
) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  async function poll() {
    if (controller.signal.aborted) return
    try {
      const result = await api.announce({
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      })
      for (const row of result.data ?? []) {
        if (controller.signal.aborted) break
        await present(row.text)
      }
    } catch {
      // An unclaimed reminder can be picked up on the next poll; delivery history stays on the server.
    }
    if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000)
  }
  void poll()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
