// 设置里的「文件」：每个伙伴的人设、身份、用户档案和记忆，点开交给系统编辑器。
// 不内嵌编辑器：这些文件会被人反复手改，外部编辑器比任何内嵌框都顺手。
import { createResource, For, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow } from "./workspace-settings-ui"
import { t } from "./strings"

type FileKey = "soul" | "identity" | "user" | "memory"

const FILE_ORDER: FileKey[] = ["soul", "identity", "user", "memory"]

function openFile(path: string) {
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  if (api?.openPath) {
    void api.openPath(path)
    return
  }
  void navigator.clipboard?.writeText(path).catch(() => undefined)
}

function CompanionFiles(props: { client: OpencodeClient; entry: CompanionInfo }) {
  const [details] = createResource(() => props.client.companion.get({ id: props.entry.id }, { throwOnError: true }))
  const files = () => {
    const paths = details()?.data?.paths
    if (!paths) return []
    return FILE_ORDER.map((key) => ({ key, path: paths[key] })).filter((file) => !!file.path)
  }

  return (
    <SettingsGroup scope="server" title={props.entry.name?.trim() || props.entry.id}>
      <Show when={files().length > 0} fallback={<p class="gui-v2-settings-empty">{t("settings.files.unavailable")}</p>}>
        <For each={files()}>
          {(file) => (
            <SettingsRow label={t(`settings.files.${file.key}`)} hint={file.path} item={{ "data-file": file.key }}>
              <SettingsButton action={`open-file-${file.key}`} onClick={() => openFile(file.path)}>
                {t("settings.files.open")}
              </SettingsButton>
            </SettingsRow>
          )}
        </For>
      </Show>
    </SettingsGroup>
  )
}

export function SettingsFiles(props: { client: OpencodeClient }) {
  const [list] = createResource(() => props.client.companion.list({ throwOnError: true }))
  const companions = () => (list()?.data ?? []).filter((item: CompanionInfo) => !!item?.id)

  return (
    <SettingsPanel slot="settings-files" title={t("settings.files.title")} description={t("settings.files.hint")}>
      <Show when={companions().length > 0} fallback={<p class="gui-v2-settings-empty">{t("settings.files.empty")}</p>}>
        <For each={companions()}>{(entry) => <CompanionFiles client={props.client} entry={entry} />}</For>
      </Show>
    </SettingsPanel>
  )
}
