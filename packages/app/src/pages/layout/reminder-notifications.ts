import { onCleanup, onMount } from "solid-js"
import { showToast } from "@redcode-ai/ui/toast"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { useGlobalSDK } from "@/context/global-sdk"
import type { usePlatform } from "@/context/platform"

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

export function createReminderNotifications(input: {
  sdk: ReturnType<typeof useGlobalSDK>
  platform: ReturnType<typeof usePlatform>
  title: () => string
  open: () => void
}) {
  onMount(() => {
    onCleanup(
      pollReminderNotifications(input.sdk.client.global.reminder, async (text) => {
        const title = input.title()
        const notified = document.hidden && (await input.platform.notify(title, text).catch(() => false)) === true
        if (!notified)
          showToast({
            title,
            description: text,
            actions: [{ label: title, onClick: input.open }],
          })
      }),
    )
  })
}
