// 设置里的「我的智能伙伴」：呼吸卡片展示头像、名字和一句话介绍。
// 头像点一下换图，卡片主区域点一下打开本地目录去改人设文件。
import { createResource, For, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { CompanionCard, CodeSoulCard } from "./companion-cards"
import { codeSoulRoster } from "./code-soul-roster"
import { SettingsPanel } from "./workspace-settings-ui"
import { t } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"

export function SettingsSouls(props: { client: OpencodeClient }) {
  const [list, { refetch }] = createResource(
    () => props.client,
    async (client) => {
      try {
        const result = await client.companion.list({ throwOnError: true })
        if (!result.data) return { status: "error" } as const
        const entries = result.data.flatMap((companion: CompanionInfo) => {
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
        return { status: "ready", entries } as const
      } catch {
        return { status: "error" } as const
      }
    },
  )

  const entries = () => {
    const result = list()
    return result?.status === "ready" ? result.entries : undefined
  }

  return (
    <SettingsPanel slot="settings-souls" title={t("settings.souls.title")} description={t("settings.souls.hint")}>
      <Show when={!list.loading} fallback={<p role="status">{t("loading")}</p>}>
        <Show when={list()?.status === "error"}>
          <p class="gui-v2-settings-note" role="alert">{t("settings.souls.failed")}</p>
          <button
            type="button"
            class="gui-v2-settings-button"
            data-action="settings-souls-retry"
            onClick={() => void refetch()}
          >
            {t("retry")}
          </button>
        </Show>
        <Show when={entries()} keyed>
          {(items) => (
            <Show when={items.length > 0} fallback={<p class="gui-v2-settings-empty">{t("settings.souls.empty")}</p>}>
              <ul class="gui-v2-companion-grid" data-slot="companion-grid">
                <For each={items}>
                  {(entry) => (
                    <li data-entry-id={entry.id}>
                      <CompanionCard client={props.client} entry={entry} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Show>
      </Show>
    </SettingsPanel>
  )
}

// A failed companion lookup can't establish which Souls are Code-eligible.
export function SettingsCodePartners(props: { client: OpencodeClient }) {
  const [roster, { refetch }] = createResource(
    () => props.client,
    async (client) => {
      try {
        const options = { throwOnError: true } as const
        const [souls, companions] = await Promise.all([client.soul.list(options), client.companion.list(options)])
        if (!souls.data || !companions.data) return { status: "error" } as const
        return {
          status: "ready",
          entries: codeSoulRoster(souls.data, new Set(companions.data.map((companion) => companion.soulID))),
        } as const
      } catch {
        return { status: "error" } as const
      }
    },
  )

  const entries = () => {
    const result = roster()
    return result?.status === "ready" ? result.entries : undefined
  }

  return (
    <SettingsPanel slot="settings-code-partners" title={t("settings.partners.title")} description={t("settings.partners.hint")}>
      <Show when={!roster.loading} fallback={<p role="status">{t("loading")}</p>}>
        <Show when={roster()?.status === "error"}>
          <p class="gui-v2-settings-note" role="alert">{t("settings.partners.failed")}</p>
          <button type="button" class="gui-v2-settings-button" onClick={() => void refetch()}>{t("retry")}</button>
        </Show>
        <Show when={entries()} keyed>
          {(items) => (
            <Show when={items.length} fallback={<p class="gui-v2-settings-empty">{t("settings.partners.empty")}</p>}>
              <ul class="gui-v2-companion-grid" data-slot="code-partner-grid">
                <For each={items}>
                  {(soul) => (
                    <li data-entry-id={soul.id}>
                      <CodeSoulCard client={props.client} soul={soul} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Show>
      </Show>
    </SettingsPanel>
  )
}
