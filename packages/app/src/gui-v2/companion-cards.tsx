// Chat 伙伴和 Code 搭档共用卡片与本机头像设置，数据读取由各自的适配器负责。
import { createResource, createSignal, Show } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { getDirectory } from "@redcode-ai/core/util/path"
import { useSettings } from "@/context/settings"
import { resolveSoulAvatar } from "@/utils/soul-avatar"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { companionActionsT } from "./companion-actions.strings"
import { t } from "./strings"
import type { SessionSoulSummary } from "./session-soul"
import type { WorkspaceEntry } from "./workspace-sessions"
import "./companion-cards.css"

function initial(title: string) {
  return title.trim().slice(0, 1).toUpperCase() || "?"
}

async function openFolder(directory: string) {
  if (!directory) throw new Error("Missing Soul directory")
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  if (api?.openPath) {
    await api.openPath(directory)
    return
  }
  // 网页没有系统文件管理器，复制路径供用户打开。
  await navigator.clipboard.writeText(directory)
}

export function CompanionCard(props: { client: OpencodeClient; entry: WorkspaceEntry; onOpenChat?: () => void }) {
  const [details, { refetch }] = createResource(
    () => props.client,
    async (client) => {
      try {
        const result = await client.companion.get({ id: props.entry.id }, { throwOnError: true })
        return result.data ? ({ status: "ready", data: result.data } as const) : ({ status: "empty" } as const)
      } catch {
        return { status: "error" } as const
      }
    },
  )
  const ready = () => {
    const result = details()
    return result?.status === "ready" ? result.data : undefined
  }
  // 介绍取人设文件的第一段正文；读不到就退回目录里的标识，不编造内容。
  const [soulText] = createResource(
    () => ready()?.paths?.soul,
    (path) =>
      props.client.file
        .read({ path }, { throwOnError: true })
        .then((result) => (result.data?.type === "text" ? result.data.content : ""))
        .catch(() => ""),
  )
  const intro = () => {
    const lines = (soulText() ?? "").split(/\r?\n/)
    const body = lines
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith("---") && !line.startsWith("```"))
      .join(" ")
    return body.slice(0, 96)
  }

  return (
    <SoulCard
      id={props.entry.id}
      title={props.entry.title}
      intro={intro() || props.entry.detail}
      soulID={ready()?.profile.soulID}
      importedAvatar={ready()?.avatar}
      loadFailed={details()?.status === "error"}
      onRetry={() => void refetch()}
      onOpen={() => openFolder(props.entry.directory)}
      onOpenChat={props.onOpenChat}
    />
  )
}

export function CodeSoulCard(props: { client: OpencodeClient; soul: SessionSoulSummary }) {
  return (
    <SoulCard
      id={props.soul.id}
      title={props.soul.displayName.trim() || props.soul.name.trim() || props.soul.id}
      intro={props.soul.description?.trim() || props.soul.commitPrefix}
      soulID={props.soul.id}
      soul={props.soul}
      onOpen={async () => {
        const result = await props.client.soul.get({ id: props.soul.id }, { throwOnError: true })
        await openFolder(getDirectory(result.data?.path))
      }}
    />
  )
}

function SoulCard(props: {
  id: string
  title: string
  intro?: string
  soulID?: string
  soul?: SessionSoulSummary
  importedAvatar?: string
  loadFailed?: boolean
  onRetry?: () => void
  onOpen: () => Promise<void>
  onOpenChat?: () => void
}) {
  const settings = useSettings()
  let avatarInput: HTMLInputElement | undefined
  const [busy, setBusy] = createSignal(false)
  const [opening, setOpening] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const resolved = () =>
    resolveSoulAvatar(props.soulID, props.soul, settings.personalization.soulAvatar).src || props.importedAvatar

  async function open() {
    if (opening()) return
    setOpening(true)
    setError(undefined)
    try {
      await props.onOpen()
    } catch {
      setError(t("settings.soulCard.folderFailed"))
    } finally {
      setOpening(false)
    }
  }

  async function pickAvatar(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      const image = await prepareSoulAvatar(file)
      const soulID = props.soulID
      if (!soulID) throw new Error("missing soul")
      settings.personalization.setSoulAvatar(soulID, image)
    } catch {
      setError(t("companion.avatar.failed"))
    } finally {
      setBusy(false)
    }
  }

  // Remove only this Soul's override; an imported image or shared key remains a fallback.
  const removable = () => !!settings.personalization.soulAvatar(props.soulID)

  async function removeAvatar() {
    if (busy()) return
    const soulID = props.soulID
    if (!soulID) return
    setBusy(true)
    setError(undefined)
    try {
      settings.personalization.setSoulAvatar(soulID, "")
    } catch {
      setError(companionActionsT("avatar.remove.failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article
      class="gui-v2-companion-card"
      data-companion={props.soul ? undefined : props.id}
      data-code-soul={props.soul?.id}
    >
      <button
        type="button"
        class="gui-v2-companion-card-avatar"
        data-action="companion-avatar"
        data-empty={resolved() ? undefined : ""}
        aria-label={t("companion.avatar")}
        data-v2-tooltip={t("companion.avatar")}
        disabled={busy() || !props.soulID}
        onClick={() => avatarInput?.click()}
      >
        <Show when={resolved()} fallback={<span aria-hidden="true">{initial(props.title)}</span>}>
          {(src) => <img src={src()} alt="" />}
        </Show>
        <input
          ref={avatarInput}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          data-slot="companion-avatar-input"
          hidden
          onChange={(event) => void pickAvatar(event)}
        />
      </button>

      <Show when={removable()}>
        <button
          type="button"
          class="gui-v2-companion-card-remove"
          data-action="companion-avatar-remove"
          aria-label={companionActionsT("avatar.remove")}
          data-v2-tooltip={companionActionsT("avatar.remove")}
          disabled={busy()}
          onClick={() => void removeAvatar()}
        >
          {companionActionsT("avatar.remove")}
        </button>
      </Show>

      <button
        type="button"
        class="gui-v2-companion-card-main"
        data-action="open-companion-folder"
        data-v2-tooltip={t("companion.openFolder")}
        disabled={opening()}
        onClick={() => void open()}
      >
        <span class="gui-v2-companion-card-name">{props.title}</span>
        <span class="gui-v2-companion-card-intro">{props.intro}</span>
      </button>

      <Show when={props.onOpenChat}>
        {(open) => (
          <button
            type="button"
            class="gui-v2-companion-card-chat"
            data-action="open-companion-chat"
            aria-label={t("companion.openChat")}
            data-v2-tooltip={t("companion.openChat")}
            onClick={() => open()()}
          >
            {t("companion.openChat")}
          </button>
        )}
      </Show>

      <Show when={props.loadFailed}>
        <p class="gui-v2-companion-card-error" role="alert">
          {t("settings.soulCard.detailsFailed")}
          <button
            type="button"
            class="gui-v2-companion-card-retry"
            data-action="companion-card-retry"
            onClick={() => props.onRetry?.()}
          >
            {t("retry")}
          </button>
        </p>
      </Show>

      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-companion-card-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
    </article>
  )
}

export function CompanionGrid(props: {
  client: OpencodeClient
  items: WorkspaceEntry[]
  onOpen: (entry: WorkspaceEntry) => void
}) {
  return (
    <ul class="gui-v2-companion-grid" data-slot="companion-grid">
      {props.items.map((entry) => (
        <li data-entry-id={entry.id}>
          <CompanionCard client={props.client} entry={entry} onOpenChat={() => props.onOpen(entry)} />
        </li>
      ))}
    </ul>
  )
}
