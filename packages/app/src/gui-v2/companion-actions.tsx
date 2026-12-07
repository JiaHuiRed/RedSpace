// Chat 侧的伙伴动作：新建伙伴、改名字、备注与引导状态。人设正文仍由伙伴工作区里的文件承载。
import { createSignal, onCleanup, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { composeCompanionUser, splitCompanionUser } from "@/utils/companion-profile"
import { introductionState, type IntroductionState } from "@/utils/companion-workspace"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { companionActionsT } from "./companion-actions.strings"
import { t } from "./strings"
import "./companion-actions.css"

// 与服务端 Limits.profile 一致：USER.md 超过 16 KiB 会被服务端拒绝，客户端先报同样的错。
const USER_LIMIT = 16 * 1024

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

type MenuProfile = {
  soulID: string
  introduction: IntroductionState
  // 打开菜单时的 USER.md 全文与拆分结果；保存备注前用它做冲突检查并保住 preferred-name 块。
  nickname: string
  baselineUser: string
  baselineNotes: string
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
  const [notes, setNotes] = createSignal("")
  const [profile, setProfile] = createSignal<MenuProfile>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // 只有本机设过头像才给移除；设置桥没挂上时读不到，按钮不出现。
  const hasAvatar = () => !!workspaceSettingsActions.soulAvatar(profile()?.soulID)

  let avatarInput: HTMLInputElement | undefined
  let mounted = true
  onCleanup(() => (mounted = false))

  async function load() {
    try {
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      if (!mounted || !data) return
      const user = splitCompanionUser(data.user)
      setProfile({
        soulID: data.profile.soulID,
        introduction: introductionState(data.profile),
        nickname: user.nickname,
        baselineUser: data.user,
        baselineNotes: user.notes,
      })
      setNotes(user.notes)
    } catch {
      if (mounted) setError(companionActionsT("load.failed"))
    }
  }

  function toggle() {
    const next = !open()
    setOpen(next)
    setError(undefined)
    // 每次打开都重新读，冲突检查与备注草稿都以这一次读取为基线；读失败时不沿用上次的旧内容。
    if (next) {
      setProfile(undefined)
      setNotes("")
      void load()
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
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      if (!mounted) return
      const soulID = data?.profile?.soulID
      if (!soulID) throw new Error("missing soul")
      if (!workspaceSettingsActions.setSoulAvatar(soulID, image)) {
        setError(t("companion.avatar.unavailable"))
        return
      }
      setOpen(false)
    } catch {
      if (mounted) setError(t("companion.avatar.failed"))
    } finally {
      if (mounted) setBusy(false)
    }
  }

  // 移除和选择头像一样按 soulID 落到本机设置；显式空串表示「已清除」，不同于从未设置。
  async function removeAvatar() {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      const soulID = data?.profile?.soulID
      if (!soulID) throw new Error("missing soul")
      if (!workspaceSettingsActions.setSoulAvatar(soulID, "")) {
        if (mounted) setError(t("companion.avatar.unavailable"))
        return
      }
      if (mounted) setOpen(false)
    } catch {
      if (mounted) setError(companionActionsT("avatar.remove.failed"))
    } finally {
      if (mounted) setBusy(false)
    }
  }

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

  // 备注走整份 USER.md（user 字段），与服务端「user 与 userName 不能同时提交」的约束一致：
  // 称呼沿用打开时拆出的 preferred-name 块，保存备注不会把它抹掉。
  async function saveNotes() {
    const current = profile()
    if (!current || busy()) return
    const user = composeCompanionUser(current.nickname, notes())
    if (new TextEncoder().encode(user).length > USER_LIMIT) {
      setError(companionActionsT("user.tooLarge"))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      if (!mounted) return
      if (!data) throw new Error("missing companion")
      if (data.user !== current.baselineUser) {
        setError(companionActionsT("user.conflict"))
        return
      }
      await props.client.companion.update(
        { id: props.companionID, companionUpdateInput: { user } },
        { throwOnError: true },
      )
      if (mounted) setOpen(false)
    } catch {
      if (mounted) setError(companionActionsT("user.failed"))
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function setIntroduction(introduction: "paused" | "complete") {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      const { data } = await props.client.companion.update(
        { id: props.companionID, companionUpdateInput: { introduction } },
        { throwOnError: true },
      )
      if (!mounted) return
      const updated = data?.profile
      if (updated) setProfile((value) => value && { ...value, introduction: introductionState(updated) })
    } catch {
      if (mounted) setError(companionActionsT("introduction.failed"))
    } finally {
      if (mounted) setBusy(false)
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
        onClick={toggle}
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
          <Show when={hasAvatar()}>
            <button
              type="button"
              data-action="companion-avatar-remove"
              disabled={busy()}
              onClick={() => void removeAvatar()}
            >
              {companionActionsT("avatar.remove")}
            </button>
          </Show>
          <input
            ref={avatarInput}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            data-slot="companion-avatar-input"
            hidden
            onChange={(event) => void pickAvatar(event)}
          />
          <Show when={profile()}>
            {(current) => (
              <>
                <section class="gui-v2-companion-user" data-slot="companion-user">
                  <label class="gui-v2-companion-user-label">
                    {companionActionsT("user.title")}
                    <textarea
                      class="gui-v2-companion-user-notes"
                      data-slot="companion-user-notes"
                      aria-label={companionActionsT("user.notes")}
                      value={notes()}
                      disabled={busy()}
                      onInput={(event) => setNotes(event.currentTarget.value)}
                    />
                  </label>
                  <button
                    type="button"
                    data-action="companion-user-save"
                    disabled={busy() || notes() === current().baselineNotes}
                    onClick={() => void saveNotes()}
                  >
                    {companionActionsT("user.save")}
                  </button>
                </section>
                <Show when={current().introduction !== "complete"}>
                  <section class="gui-v2-companion-introduction" data-slot="companion-introduction">
                    <Show when={current().introduction === "active"}>
                      <button
                        type="button"
                        data-action="companion-introduction-pause"
                        disabled={busy()}
                        onClick={() => void setIntroduction("paused")}
                      >
                        {companionActionsT("introduction.pause")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      data-action="companion-introduction-complete"
                      disabled={busy()}
                      onClick={() => void setIntroduction("complete")}
                    >
                      {companionActionsT("introduction.complete")}
                    </button>
                  </section>
                </Show>
              </>
            )}
          </Show>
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
