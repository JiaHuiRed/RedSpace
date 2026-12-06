// Chat 侧的伙伴动作：新建伙伴、改名字。人设正文仍由伙伴工作区里的文件承载。
import { createSignal, onCleanup, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"

function requestID() {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function CompanionCreate(props: {
  client: OpencodeClient
  onCreated: (profile: CompanionInfo) => void
  onError: (message: string) => void
}) {
  const [busy, setBusy] = createSignal(false)

  let active = true
  onCleanup(() => (active = false))

  async function create() {
    if (busy()) return
    setBusy(true)
    try {
      const { data } = await props.client.companion.create(
        { companionCreateInput: { requestID: requestID() } },
        { throwOnError: true },
      )
      const profile = data?.profile
      if (!profile?.id || !profile.directory) throw new Error(t("companion.create.failed"))
      if (active) props.onCreated(profile)
    } catch {
      if (active) props.onError(t("companion.create.failed"))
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
