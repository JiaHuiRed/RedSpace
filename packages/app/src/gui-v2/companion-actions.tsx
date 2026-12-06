// Chat 侧的伙伴动作：新建伙伴、改名字。人设正文仍由伙伴工作区里的文件承载。
import { createSignal, Show } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { useSettings } from "@/context/settings"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { t } from "./strings"

function requestID() {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function CompanionCreate(props: {
  client: OpencodeClient
  onCreated: (id: string) => void
  onError: (message: string) => void
}) {
  const [busy, setBusy] = createSignal(false)

  async function create() {
    if (busy()) return
    setBusy(true)
    try {
      const { data } = await props.client.companion.create(
        { companionCreateInput: { requestID: requestID() } },
        { throwOnError: true },
      )
      const id = data?.profile?.id
      if (!id) throw new Error(t("companion.create.failed"))
      props.onCreated(id)
    } catch {
      props.onError(t("companion.create.failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      class="gui-v2-companion-create"
      data-action="companion-create"
      disabled={busy()}
      onClick={() => void create()}
    >
      {busy() ? t("companion.create.busy") : t("companion.create")}
    </button>
  )
}

export function CompanionMenu(props: {
  client: OpencodeClient
  companionID: string
  name: string
  onRenamed: (name: string) => void
}) {
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [userDraft, setUserDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  let avatarInput: HTMLInputElement | undefined
  const [error, setError] = createSignal<string>()

  async function rename(event: Event) {
    event.preventDefault()
    const name = draft().trim()
    const userName = userDraft().trim()
    if ((!name && !userName) || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await props.client.companion.update(
        {
          id: props.companionID,
          companionUpdateInput: {
            ...(name ? { name } : {}),
            ...(userName ? { userName } : {}),
          },
        },
        { throwOnError: true },
      )
      if (name) props.onRenamed(name)
      setOpen(false)
    } catch {
      setError(t("companion.rename.failed"))
    } finally {
      setBusy(false)
    }
  }

  // 头像只存在本机 personalization 里，按 soulID 记住；与名字分开保存。
  async function pickAvatar(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      // 设置上下文只在真正点选头像时取，列表页未挂 provider 也不会在渲染期抛错。
      const image = await prepareSoulAvatar(file)
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      const soulID = data?.profile?.soulID
      if (!soulID) throw new Error("missing soul")
      // 头像存在本机设置里；列表页没有设置上下文时明确说不可用，不用静默失败。
      let settings: ReturnType<typeof useSettings> | undefined
      try {
        settings = useSettings()
      } catch {
        throw new Error(t("companion.avatar.unavailable"))
      }
      settings.personalization.setSoulAvatar(soulID, image)
      setOpen(false)
    } catch {
      setError(t("companion.avatar.failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="gui-v2-session-menu" data-slot="companion-menu">
      <button
        type="button"
        class="gui-v2-session-menu-trigger"
        data-action="companion-menu"
        aria-label={t("companion.menu")}
        title={t("companion.menu")}
        aria-expanded={open()}
        onClick={() => {
          setOpen((value) => !value)
          setError(undefined)
        }}
      >
        ⋯
      </button>
      <Show when={open()}>
        <form class="gui-v2-session-menu-panel" onSubmit={(event) => void rename(event)}>
          <input
            type="text"
            data-slot="companion-rename-input"
            aria-label={t("companion.rename")}
            placeholder={props.name}
            value={draft()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault()
                setOpen(false)
              }
            }}
          />
          <input
            type="text"
            data-slot="companion-user-input"
            aria-label={t("companion.userName")}
            placeholder={t("companion.userName.placeholder")}
            value={userDraft()}
            onInput={(event) => setUserDraft(event.currentTarget.value)}
          />
          <button
            type="submit"
            data-action="companion-rename-save"
            disabled={busy() || (!draft().trim() && !userDraft().trim())}
          >
            {busy() ? t("companion.rename.busy") : t("companion.rename.save")}
          </button>
          <button type="button" data-action="companion-avatar" disabled={busy()} onClick={() => avatarInput?.click()}>
            {t("companion.avatar")}
          </button>
          <input
            ref={avatarInput}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            data-slot="companion-avatar-input"
            hidden
            onChange={(event) => void pickAvatar(event)}
          />
          <Show when={error()}>
            {(message) => (
              <p class="gui-v2-session-menu-error" role="alert" data-slot="companion-menu-error">
                {message()}
              </p>
            )}
          </Show>
        </form>
      </Show>
    </div>
  )
}
