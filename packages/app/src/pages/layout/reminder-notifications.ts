import { onCleanup, onMount } from "solid-js"
import { showToast } from "@redcode-ai/ui/toast"
import type { useGlobalSDK } from "@/context/global-sdk"
import type { usePlatform } from "@/context/platform"

export function createReminderNotifications(input: {
  sdk: ReturnType<typeof useGlobalSDK>
  platform: ReturnType<typeof usePlatform>
  title: () => string
  open: () => void
}) {
  onMount(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      if (controller.signal.aborted) return
      try {
        const result = await input.sdk.client.global.reminder.announce({
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        })
        if (controller.signal.aborted) return
        for (const row of result.data ?? []) {
          const title = input.title()
          const notified = document.hidden && (await input.platform.notify(title, row.text).catch(() => false)) === true
          if (controller.signal.aborted) break
          if (!notified)
            showToast({
              title,
              description: row.text,
              actions: [{ label: title, onClick: input.open }],
            })
        }
      } catch {
        // A later poll can recover a disconnected server; delivered reminders remain in history.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000)
    }
    void poll()
    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })
  })
}
