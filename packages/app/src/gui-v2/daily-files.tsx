import type { AssistantMessage, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { For, Show, createResource, onCleanup, useContext } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { collectTurnDeliverables, type TurnDeliverable } from "./turn-deliverables"
import { deliverableAbsolutePath } from "./turn-deliverables-panel"
import { VisualDeliveries } from "./visual-deliveries"
import { WorkspaceInspector } from "./workspace-inspector"

const zh = guiV2Locale === "zh"

export function products(directory: string, info: AssistantMessage, parts: readonly Part[]) {
  return collectTurnDeliverables({
    userMessageID: info.parentID, directory, messages: [info], parts: () => parts,
  }).filter((entry) => entry.delivery || entry.kind !== "file")
}

export function DailyFiles(props: {
  directory: string
  owner: string
  client: OpencodeClient
  quote: (text: string) => boolean
}) {
  const inspector = useContext(WorkspaceInspector)
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [recent] = createResource(async () => {
    const options = { signal: controller.signal, throwOnError: true } as const
    const sessions = await props.client.experimental.session.list({
      mode: "chat", companionID: props.owner, directory: props.directory,
      roots: true, withUserMessages: true, archivedOnly: false, limit: 6,
    }, options)
    const seen = new Map<string, { entry: TurnDeliverable; session: string; date: number }>()
    for (const session of sessions.data.slice(0, 6)) {
      if (session.mode !== "chat" || session.companionID !== props.owner || session.parentID || session.time.archived) continue
      const result = await props.client.session.messages({
        directory: props.directory, sessionID: session.id, limit: 40, view: "display", attachments: "reference",
      }, options)
      for (const { info, parts } of result.data.slice().reverse()) {
        if (info.role !== "assistant" || info.summary) continue
        for (const entry of products(props.directory, info, parts)) {
          if (seen.has(entry.path)) continue
          seen.set(entry.path, { entry, session: session.id, date: info.time.created })
          if (seen.size === 12) return [...seen.values()]
        }
      }
    }
    return [...seen.values()]
  })
  return (
    <section class="daily-files" aria-live="polite">
      <Show when={!recent.error} fallback={zh ? "无法读取最近成品" : "Could not load recent files"}>
        <Show when={!recent.loading} fallback={t("loading")}>
          <For each={recent()} fallback={zh ? "最近的聊天中没有找到成品" : "No recent files found"}>
            {({ entry, session, date }) => {
              const name = entry.path.split(/[\\/]/).at(-1)!
              const file = entry.delivery?.external ? entry.path : deliverableAbsolutePath(props.directory, entry.path)
              const preview = entry.kind === "image" && !entry.delivery?.external ? entry.path : entry.delivery?.pages[0]?.path
              return (
                <article>
                  <Show when={preview && inspector?.file}>
                    <VisualDeliveries client={props.client} directory={props.directory} turn={entry.partID}
                      images={[{ path: preview!, label: name }]} open={(path) => inspector?.file?.(props.directory, path)} />
                  </Show>
                  <a href={`#chat/${encodeURIComponent(props.owner)}/${encodeURIComponent(session)}`} title={file}>
                    {new Date(date).toLocaleDateString()} · {name}{entry.delivery?.version && " · " + entry.delivery.version.slice(0, 8)}
                  </a>
                  <button type="button" class="gui-v2-button" onClick={() => props.quote(entry.delivery?.version ? file + " · SHA-256 " + entry.delivery.version : file)}>{zh ? "引用" : "Quote"}</button>
                </article>
              )
            }}
          </For>
        </Show>
      </Show>
    </section>
  )
}
