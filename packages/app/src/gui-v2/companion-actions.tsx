import { imeComposing, isImeKey } from "@redcode-ai/ui/hooks"
// Chat 侧的伙伴动作：新建伙伴、改名字、备注与引导状态。人设正文由伙伴档案里的 Soul 文件承载。
import { createEffect, createResource, createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { workspaceAssistant } from "./workspace-settings-profile"
import { chatAvatarKey } from "@/utils/soul-avatar"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { composeCompanionUser, splitCompanionUser } from "@/utils/companion-profile"
import { introductionState, type IntroductionState } from "@/utils/companion-workspace"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { companionActionsT } from "./companion-actions.strings"
import { t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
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
      const client = props.client
      const { data } = await client.companion.create(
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

type PortraitOwner = { client?: OpencodeClient; companionID: string; soulID?: string }

// The rail, title and chat mount independently. Share only the imported image,
// never the companion's private profile or the editor's fresh detail read.
type AvatarRead = { soul?: string; expires: number; src: Promise<string | undefined> }
const avatars = new WeakMap<OpencodeClient, Map<string, AvatarRead>>()

function importedAvatar(client: OpencodeClient, id: string, soul?: string) {
  const cache = avatars.get(client) ?? new Map<string, AvatarRead>()
  avatars.set(client, cache)
  const previous = cache.get(id)
  if (previous && previous.soul === soul && previous.expires > Date.now()) return previous.src
  cache.delete(id)
  if (cache.size >= 16) cache.delete(cache.keys().next().value!)
  const src = client.companion.get({ id }, { throwOnError: true })
    .then(({ data }) => data?.avatar)
    .catch(() => {
      if (cache.get(id)?.src === src) cache.delete(id)
      return undefined
    })
  cache.set(id, { soul, expires: Date.now() + 30_000, src })
  return src
}

export function createCompanionAvatar(owner: () => PortraitOwner | undefined) {
  const local = () => {
    const profile = owner()
    return profile && workspaceAssistant(chatAvatarKey(profile.companionID)).src
  }
  createEffect(() => {
    const profile = owner()
    if (!profile) return
    // SettingsBridge 挂载后认领一次旧头像，后续只跟随这位伙伴的本机设置。
    local()
    workspaceSettingsActions.claimChatAvatar(profile.companionID, profile.soulID)
  })
  const [imported] = createResource(
    () => {
      const profile = owner()
      if (!profile?.client) return
      if (local()) {
        avatars.get(profile.client)?.delete(profile.companionID)
        return
      }
      return { client: profile.client, id: profile.companionID, soul: profile.soulID }
    },
    async ({ client, id, soul }) => ({ client, id, src: await importedAvatar(client, id, soul) }),
  )
  // An avatar can be inside a live reader or an opening menu. Show its initial
  // while loading instead of suspending and detaching the whole composer.
  return () => {
    const image = imported.state === "ready" && imported()
    return local() || (image && image.client === owner()?.client && image.id === owner()?.companionID ? image.src : undefined)
  }
}

export function CompanionPortrait(props: { name: string; src?: string }) {
  return (
    <span class="gui-v2-companion-avatar" aria-hidden="true">
      <Show when={props.src} fallback={Array.from(props.name.trim())[0]}>
        {(src) => <img src={src()} alt="" decoding="async" />}
      </Show>
    </span>
  )
}

export function CompanionAvatar(props: PortraitOwner & { name: string }) {
  const source = createCompanionAvatar(() => props)
  return <CompanionPortrait name={props.name} src={source()} />
}

type MenuProfile = {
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
  open: boolean
  onOpenChange: (open: boolean) => void
  onRenamed: (name: string) => void
}) {
  const open = () => props.open
  const setOpen = (next: boolean) => props.onOpenChange(next)
  const panelID = createUniqueId()
  const menuTip = createV2Tooltip({ label: () => open() ? undefined : t("companion.menu") })
  let root!: HTMLDivElement
  let trigger!: HTMLButtonElement
  let generation = 0
  const [draft, setDraft] = createSignal("")
  const [userDraft, setUserDraft] = createSignal("")
  const [notes, setNotes] = createSignal("")
  const [profile, setProfile] = createSignal<MenuProfile>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // 只有本机设过头像才给移除；设置桥没挂上时读不到，按钮不出现。
  const hasAvatar = () => !!workspaceSettingsActions.soulAvatar(chatAvatarKey(props.companionID))

  let avatarInput: HTMLInputElement | undefined
  let mounted = true
  onCleanup(() => (mounted = false))

  async function load(version: number) {
    try {
      const { data } = await props.client.companion.get({ id: props.companionID }, { throwOnError: true })
      if (!mounted || version !== generation || !open() || !data) return
      const user = splitCompanionUser(data.user)
      setProfile({
        introduction: introductionState(data.profile),
        nickname: user.nickname,
        baselineUser: data.user,
        baselineNotes: user.notes,
      })
      setNotes(user.notes)
      // 旧版本按 soulID 存 Chat 头像；建 Chat 键时快照一次，之后只读 Chat 键。
      workspaceSettingsActions.claimChatAvatar(props.companionID, data.profile.soulID)
    } catch {
      if (mounted && version === generation && open()) setError(companionActionsT("load.failed"))
    }
  }

  createEffect(() => {
    if (!open()) return
    const version = ++generation
    setError(undefined)
    setProfile(undefined)
    setDraft("")
    setUserDraft("")
    setNotes("")
    void load(version)
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.contains(event.target)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeKey(event)) return
      event.preventDefault()
      setOpen(false)
      trigger.focus({ preventScroll: true })
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside)
    document.addEventListener("keydown", escape)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside)
      document.removeEventListener("keydown", escape)
    })
  })

  async function pickAvatar(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file || busy()) return
    setBusy(true)
    setError(undefined)
    try {
      const image = await prepareSoulAvatar(file)
      if (!mounted) return
      if (!workspaceSettingsActions.setSoulAvatar(chatAvatarKey(props.companionID), image)) {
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

  // 移除和选择头像一样落到 Chat 键；显式空串表示「已清除」，不同于从未设置。
  async function removeAvatar() {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      if (!workspaceSettingsActions.setSoulAvatar(chatAvatarKey(props.companionID), "")) {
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
    if (imeComposing(event.currentTarget)) return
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
    <div ref={root} class="gui-v2-session-menu" data-slot="companion-menu">
      <button
        type="button"
        class="gui-v2-session-menu-trigger"
        data-action="companion-menu"
        aria-label={t("companion.menu")}
        ref={trigger}
        aria-controls={open() ? panelID : undefined}
        aria-expanded={open()}
        {...menuTip.trigger}
        onClick={() => setOpen(!open())}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {menuTip.tooltip()}
      <Show when={open()}>
        <form
          id={panelID}
          aria-label={props.name}
          class="gui-v2-session-menu-panel gui-v2-companion-edit"
          onSubmit={(event) => void rename(event)}
        >
          <strong class="gui-v2-companion-edit-title">{props.name}</strong>
          <label>
            {t("companion.rename")}
            <input
              type="text"
              data-slot="companion-rename-input"
              aria-label={t("companion.rename")}
              placeholder={props.name}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
          </label>
          <label>
            {t("companion.userName")}
            <input
              type="text"
              data-slot="companion-user-input"
              aria-label={t("companion.userName")}
              placeholder={t("companion.userName.placeholder")}
              value={userDraft()}
              onInput={(event) => setUserDraft(event.currentTarget.value)}
            />
          </label>
          <div class="gui-v2-companion-edit-actions">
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
          </div>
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
