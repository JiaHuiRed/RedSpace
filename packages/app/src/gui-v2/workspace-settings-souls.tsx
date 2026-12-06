// 设置里的「我的智能伙伴」：呼吸卡片展示头像、名字和一句话介绍。
// 头像点一下换图，卡片主区域点一下打开本地目录去改人设文件。
import { createResource, For, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { CompanionCard } from "./companion-cards"
import { SettingsPanel } from "./workspace-settings-ui"
import { t } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"

export function SettingsSouls(props: { client: OpencodeClient }) {
  const [list] = createResource(() => props.client.companion.list({ throwOnError: true }))

  const entries = (): WorkspaceEntry[] =>
    (list()?.data ?? []).flatMap((companion: CompanionInfo) => {
      if (!companion?.id || !companion.directory) return []
      return [
        {
          id: companion.id,
          title: companion.name?.trim() || companion.id,
          directory: companion.directory,
          detail: companion.soulID,
        },
      ]
    })

  return (
    <SettingsPanel slot="settings-souls" title={t("settings.souls.title")} description={t("settings.souls.hint")}>
      <Show when={entries().length > 0} fallback={<p class="gui-v2-settings-empty">{t("settings.souls.empty")}</p>}>
        <ul class="gui-v2-companion-grid" data-slot="companion-grid">
          <For each={entries()}>
            {(entry) => (
              <li data-entry-id={entry.id}>
                <CompanionCard client={props.client} entry={entry} />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </SettingsPanel>
  )
}
