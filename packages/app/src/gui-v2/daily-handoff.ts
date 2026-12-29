import { createEffect, createSignal, untrack } from "solid-js"
import type { createSideDock } from "./side-dock"
import { guiV2Locale } from "./strings"

const zh = guiV2Locale === "zh"
const prefix = "daily-file:"
type Material = { text: string; file?: File }

async function readSelection(): Promise<Material> {
  for (const item of await navigator.clipboard.read()) {
    if (item.types.includes("image/png")) {
      const image = await item.getType("image/png")
      return { text: "", file: new File([image], "screenshot.png", { type: image.type }) }
    }
    if (item.types.includes("text/plain")) {
      const text = await (await item.getType("text/plain")).text()
      if (text.trim()) return { text }
    }
  }
  throw new Error("No text or screenshot")
}

export function dailyHandoff(input: {
  dock: ReturnType<typeof createSideDock>
  server: () => string
  ready: () => boolean
  person: () => { id: string; directory: string } | undefined
  away: () => boolean
  disposed: () => boolean
}) {
  const { dock } = input
  const [pending, set] = createSignal<(Material & { owner?: string; server: string })[]>([])
  const local = () => ["desktop:local", "sidecar"].includes(input.server())
  const unavailable = () => dock.notice(zh ? "请先打开本机日常伙伴" : "Open a local daily companion first")

  // A cold Send To launch can arrive before the companion catalog and today's reader.
  createEffect(() => {
    const items = pending()
    if (!items.length || !input.ready()) return
    const person = input.person()
    if (local() && person && input.away()) {
      location.hash = "#home/" + encodeURIComponent(person.id)
      return
    }
    set([])
    for (const item of items) {
      if (!local() || !person || item.server !== input.server() || (item.owner && item.owner !== person.id)) {
        unavailable()
        continue
      }
      untrack(() => dock.toDaily(person.directory).insert(item.text, item.file))
    }
  })

  return {
    async clipboard() {
      if (!local()) return unavailable()
      const server = input.server()
      const owner = input.person()?.id
      try {
        const item = await readSelection()
        if (!input.disposed()) set((items) => [...items, { ...item, owner, server }])
      } catch {
        dock.notice(zh ? "未读到文字或截图，请复制后再试" : "Copy text or a screenshot and try again")
      }
    },
    files(links: string[]) {
      const files = links.filter((link) => link.startsWith(prefix)).map((link) => link.slice(prefix.length))
      if (files.length) {
        if (local()) set((items) => [...items, { text: files.join("\n"), server: input.server(), owner: input.person()?.id }])
        else unavailable()
      }
      return links.filter((link) => !link.startsWith(prefix))
    },
  }
}
