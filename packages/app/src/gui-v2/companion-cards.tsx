// 伙伴卡片：头像区点击换图，主区域点击打开本地目录去改人设，角落保留进入对话。
// 头像存在本机设置里，所以卡片自己挂 Platform + Settings 两层上下文，不牵动整个 shell。
import { createResource, createSignal, Show } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { useSettings } from "@/context/settings"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { companionActionsT } from "./companion-actions.strings"
import { t } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"
import "./companion-cards.css"

function initial(title: string) {
  return title.trim().slice(0, 1).toUpperCase() || "?"
}

function openFolder(directory: string) {
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  if (api?.openPath) {
    void api.openPath(directory)
    return
  }
  // 网页端没有系统文件管理器，退回复制路径，至少能贴到资源管理器里。
  void navigator.clipboard?.writeText(directory).catch(() => undefined)
}

function CompanionCardInner(props: { client: OpencodeClient; entry: WorkspaceEntry; onOpenChat?: () => void }) {
  const settings = useSettings()
  let avatarInput: HTMLInputElement | undefined
  const [avatar, setAvatar] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  const [details] = createResource(() => props.client.companion.get({ id: props.entry.id }, { throwOnError: true }))
  // 介绍取人设文件的第一段正文；读不到就退回目录里的标识，不编造内容。
  const [soulText] = createResource(
    () => details()?.data?.paths?.soul,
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

  // 头像优先级：本次写入 > 服务端返回 > 本机按 soulID 存的那张。
  const resolved = () => {
    const local = avatar()
    if (local) return local
    const remote = details()?.data?.avatar
    if (remote) return remote
    const soulID = details()?.data?.profile?.soulID
    return soulID ? settings.personalization.soulAvatar(soulID) : ""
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
      const soulID = details()?.data?.profile?.soulID
      if (!soulID) throw new Error("missing soul")
      settings.personalization.setSoulAvatar(soulID, image)
      setAvatar(image)
    } catch {
      setError(t("companion.avatar.failed"))
    } finally {
      setBusy(false)
    }
  }

  // 只清本机设置里按 soulID 存的那张图；服务端从工作区导入的 avatar 客户端没有删除入口，
  // 它仍在时不显示移除按钮，避免清掉本机图片后假装头像已经空了。
  const removable = () => {
    if (avatar()) return true
    const soulID = details()?.data?.profile?.soulID
    return !!soulID && !!settings.personalization.soulAvatar(soulID)
  }

  async function removeAvatar() {
    if (busy()) return
    const soulID = details()?.data?.profile?.soulID
    if (!soulID) return
    setBusy(true)
    setError(undefined)
    try {
      settings.personalization.setSoulAvatar(soulID, "")
      setAvatar("")
    } catch {
      setError(companionActionsT("avatar.remove.failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article class="gui-v2-companion-card" data-companion={props.entry.id}>
      <button
        type="button"
        class="gui-v2-companion-card-avatar"
        data-action="companion-avatar"
        data-empty={resolved() ? undefined : ""}
        aria-label={t("companion.avatar")}
        title={t("companion.avatar")}
        disabled={busy()}
        onClick={() => avatarInput?.click()}
      >
        <Show when={resolved()} fallback={<span aria-hidden="true">{initial(props.entry.title)}</span>}>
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
          title={companionActionsT("avatar.remove")}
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
        title={t("companion.openFolder")}
        onClick={() => openFolder(props.entry.directory)}
      >
        <span class="gui-v2-companion-card-name">{props.entry.title}</span>
        <span class="gui-v2-companion-card-intro">{intro() || props.entry.detail}</span>
      </button>

      <Show when={props.onOpenChat}>
        {(open) => (
          <button
            type="button"
            class="gui-v2-companion-card-chat"
            data-action="open-companion-chat"
            aria-label={t("companion.openChat")}
            title={t("companion.openChat")}
            onClick={() => open()()}
          >
            {t("companion.openChat")}
          </button>
        )}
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

// 设置页已经挂好 Platform 与 Settings，这里不再重复提供上下文。
export function CompanionCard(props: { client: OpencodeClient; entry: WorkspaceEntry; onOpenChat?: () => void }) {
  return <CompanionCardInner client={props.client} entry={props.entry} onOpenChat={props.onOpenChat} />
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
