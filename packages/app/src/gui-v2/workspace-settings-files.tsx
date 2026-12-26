// 设置里的「文件」：每个伙伴的人设、身份、用户档案和记忆，点开交给系统编辑器。
// 不内嵌编辑器：这些文件会被人反复手改，外部编辑器比任何内嵌框都顺手。
import { createResource, createSignal, For, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow } from "./workspace-settings-ui"
import { t } from "./strings"
import { childDirectory, isAbsoluteServerPath, isServerRoot } from "./server-directory-picker"

type FileKey = "soul" | "identity" | "user" | "memory"

const FILE_ORDER: FileKey[] = ["soul", "identity", "user", "memory"]

function FileRow(props: { label: string; path: string; id: string }) {
  const [status, setStatus] = createSignal<"busy" | "copied" | "failed">()
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  async function open() {
    setStatus("busy")
    try {
      if (api?.openPath) await api.openPath(props.path)
      else await navigator.clipboard.writeText(props.path)
      setStatus(api?.openPath ? undefined : "copied")
    } catch {
      setStatus("failed")
    }
  }
  return (
    <SettingsRow label={props.label} hint={props.path} item={{ "data-file": props.id }}>
      <Show when={status() === "failed"}><span role="alert">{t("settings.files.failed")}</span></Show>
      <SettingsButton action={`open-file-${props.id}`} disabled={status() === "busy"} onClick={() => void open()}>
        {t(status() === "copied" ? "settings.files.copied" : api?.openPath ? "settings.files.open" : "settings.files.copy")}
      </SettingsButton>
    </SettingsRow>
  )
}

// The user opened Files on a local Code server. Only list names; never load private
// Markdown into the settings page, the model context or the global Soul editor.
async function projectFiles(client: OpencodeClient, directory: string) {
  const { data } = await client.path.get({ directory }, { throwOnError: true })
  const root = data.worktree && !isServerRoot(data.worktree) ? data.worktree : data.directory
  if (!root || !isAbsoluteServerPath(root) || isServerRoot(root)) return []
  const list = async (path: string) => (await client.file.list({ directory: root, path }, { throwOnError: true })).data
  const entries = await list(".redcode")
  const file = (name: string) => entries.some((item) => item.type === "file" && item.name === name)
  if (!file(".partner")) return []
  const dir = childDirectory(root, ".redcode")
  const rows: { label: string; id: string; path: string }[] = []
  if (file("RedSpace.md"))
    rows.push({ label: t("settings.files.brief"), id: "project-brief", path: childDirectory(dir, "RedSpace.md") })
  if (entries.some((e) => e.type === "directory" && e.name === "souls")) {
    const souls = childDirectory(dir, "souls")
    for (const item of await list(".redcode/souls")) {
      if (item.type !== "file" || !/^[a-z0-9][a-z0-9_-]{0,239}\.md$/.test(item.name)) continue
      const id = item.name.slice(0, -3)
      if (/^(con|prn|aux|nul|com\d|lpt\d)$/.test(id)) continue
      rows.push({ label: `${t("settings.files.soul")} · ${id}`, id: `project-soul-${id}`, path: childDirectory(souls, item.name) })
    }
  }
  return rows
}

function ProjectFiles(props: { client: OpencodeClient; directory: string }) {
  const [files, { refetch }] = createResource(async () => {
    try {
      return await projectFiles(props.client, props.directory)
    } catch {
      return null
    }
  })
  return (
    <SettingsGroup title={t("settings.files.project")} scope="directory" description={files()?.length ? t("settings.files.write") : undefined}>
      <Show when={files() === null}>
        <SettingsRow label={t("settings.files.retry")}>
          <SettingsButton action="project-files-retry" onClick={() => void refetch()}>{t("retry")}</SettingsButton>
        </SettingsRow>
      </Show>
      <Show when={files()?.length === 0}><p class="gui-v2-settings-empty">{t("settings.files.inactive")}</p></Show>
      <For each={files()}>{(file) => <FileRow {...file} />}</For>
    </SettingsGroup>
  )
}

function CompanionFiles(props: { client: OpencodeClient; entry: CompanionInfo }) {
  const [details] = createResource(() =>
    props.client.companion.get({ id: props.entry.id }, { throwOnError: true }).catch(() => null),
  )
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
            <FileRow label={t(`settings.files.${file.key}`)} id={file.key} path={file.path} />
          )}
        </For>
      </Show>
    </SettingsGroup>
  )
}

export function SettingsFiles(props: { client: OpencodeClient; directory?: string }) {
  const [list] = createResource(() => props.client.companion.list({ throwOnError: true }).catch(() => null))
  const companions = () => (list()?.data ?? []).filter((item: CompanionInfo) => !!item?.id)

  return (
    <SettingsPanel slot="settings-files" title={t("settings.files.title")} description={t("settings.files.hint")}>
      <Show when={props.directory} keyed>
        {(directory) => <ProjectFiles client={props.client} directory={directory} />}
      </Show>
      <Show when={list() === null || (list() && !props.directory && !companions().length)}>
        <p class="gui-v2-settings-empty">{t(list() === null ? "settings.souls.failed" : "settings.files.empty")}</p>
      </Show>
      <For each={companions()}>{(entry) => <CompanionFiles client={props.client} entry={entry} />}</For>
    </SettingsPanel>
  )
}
