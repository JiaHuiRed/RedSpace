import { onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { babyDisplay, type Baby, type BabyBridge, type BabyCommand } from "@redcode-ai/ui/token-baby"

export function createBabyController(bridge: BabyBridge) {
  const [view, set] = createStore({ record: null as Baby | null, error: "", ready: false, busy: false })
  let seq = 0
  async function refresh() {
    const id = ++seq
    try {
      const record = await bridge.read()
      if (id !== seq) return
      set({ record, ready: true, error: "" })
    } catch {
      if (id === seq) set({ record: null, ready: true, error: "未能读取本机成长记录。" })
    }
  }
  onMount(() => {
    const off = bridge.onChange(refresh)
    window.addEventListener("focus", refresh)
    void refresh()
    onCleanup(() => {
      seq++
      off()
      window.removeEventListener("focus", refresh)
    })
  })
  async function change(command: BabyCommand) {
    if (view.busy || !view.ready) return
    set("busy", true)
    const id = ++seq
    try {
      const record = await bridge.change({ command, revision: view.record?.revision ?? 0 })
      if (id === seq) set({ record, error: "" })
      else await refresh()
    } catch {
      await refresh()
      set("error", "状态可能已变化。请确认最新记录后重试。")
    } finally {
      set("busy", false)
    }
  }
  return { view, refresh, change, display: () => babyDisplay(view.record) }
}

export type BabyController = ReturnType<typeof createBabyController>
