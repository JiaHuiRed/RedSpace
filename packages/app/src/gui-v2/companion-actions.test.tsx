import { afterEach, expect, test } from "bun:test"
import type { CompanionDetails, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { CompanionAvatar, CompanionMenu } from "./companion-actions"
import type { IntroductionState } from "@/utils/companion-workspace"
import { chatAvatarKey, resolveSoulAvatar } from "@/utils/soul-avatar"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { setWorkspaceAssistantResolver } from "./workspace-settings-profile"

const companionID = "companion-1"
const soulID = "companion-soul-1"

type UpdateCall = { id: string; input: Record<string, unknown> }
type SoulAvatarCall = { id: string; value: string }

const originalSetSoulAvatar = workspaceSettingsActions.setSoulAvatar
const originalSoulAvatar = workspaceSettingsActions.soulAvatar
const originalClaimChatAvatar = workspaceSettingsActions.claimChatAvatar
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  setWorkspaceAssistantResolver(undefined)
  workspaceSettingsActions.setSoulAvatar = originalSetSoulAvatar
  workspaceSettingsActions.soulAvatar = originalSoulAvatar
  workspaceSettingsActions.claimChatAvatar = originalClaimChatAvatar
})

function details(input: { user?: string; introduction?: IntroductionState; soulID?: string }): CompanionDetails {
  return {
    profile: {
      id: companionID,
      name: "Chat",
      soulID: input.soulID ?? soulID,
      directory: "C:/companions/companion-1",
      createdAt: 1,
      files: 2,
      warnings: [],
      timezone: "UTC",
      needsSetup: false,
      ...(input.introduction ? { introduction: input.introduction } : {}),
    },
    user: input.user ?? "",
    companionName: "",
    userName: "",
    paths: { directory: "C:/companions/companion-1", user: "", identity: "", memory: "", soul: "" },
  }
}

function menuClient(options: {
  calls: UpdateCall[]
  state: { user: string; introduction: IntroductionState }
  failGet?: boolean
  failUpdate?: boolean
}) {
  const reject = () => Promise.reject(new Error("nope"))
  return {
    companion: {
      get: async () => {
        if (options.failGet) return reject()
        return { data: details(options.state) }
      },
      update: async (params: { id: string; companionUpdateInput: Record<string, unknown> }) => {
        options.calls.push({ id: params.id, input: params.companionUpdateInput })
        if (options.failUpdate) return reject()
        if (typeof params.companionUpdateInput.introduction === "string")
          options.state.introduction = params.companionUpdateInput.introduction as IntroductionState
        if (typeof params.companionUpdateInput.user === "string") options.state.user = params.companionUpdateInput.user
        return { data: details(options.state) }
      },
    },
  } as unknown as OpencodeClient
}

function mount(client: OpencodeClient) {
  const root = document.createElement("div")
  document.body.append(root)
  const [open, setOpen] = createSignal(false)
  cleanups.push(
    render(
      () => <CompanionMenu client={client} open={open()} onOpenChange={setOpen} companionID={companionID} name="Chat" onRenamed={() => {}} />,
      root,
    ),
  )
  return root
}

function mountAvatar(client?: OpencodeClient) {
  const root = document.createElement("div")
  document.body.append(root)
  cleanups.push(render(() => <CompanionAvatar client={client} companionID={companionID} soulID={soulID} name="Chat" />, root))
  return root
}

function openMenu(root: HTMLElement) {
  root.querySelector<HTMLButtonElement>('[data-action="companion-menu"]')!.click()
}

async function waitFor(assertion: () => boolean, label: string, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out: ${label}`)
}

test("avatar mounts share the image across navigation, with local and connection changes taking precedence", async () => {
  const [local, setLocal] = createSignal("")
  setWorkspaceAssistantResolver(() => ({ src: local(), name: "Chat" }))
  let reads = 0
  const client = (avatar: string) => ({
    companion: { get: async () => { reads++; return { data: { avatar } } } },
  }) as unknown as OpencodeClient
  const first = client("first.png")
  const src = (root: HTMLElement) => root.querySelector("img")?.getAttribute("src")
  const a = mountAvatar(first)
  const b = mountAvatar(first)
  await waitFor(() => src(a) === "first.png" && src(b) === src(a), "shared avatar")
  const c = mountAvatar(first)
  await waitFor(() => src(c) === src(a), "remounted avatar")
  expect(reads).toBe(1)
  const d = mountAvatar(client("other.png"))
  await waitFor(() => src(d) === "other.png", "separate connection")
  expect(reads).toBe(2)
  setLocal("local.png")
  expect(src(a)).toBe("local.png")
  setLocal("")
  await waitFor(() => src(a) === "first.png" && src(d) === "other.png", "fresh imported images")
  expect(reads).toBe(4)
})

test("removing the avatar writes an explicit empty soul avatar", async () => {
  const calls: SoulAvatarCall[] = []
  let local = "data:image/png;base64,AA"
  workspaceSettingsActions.soulAvatar = () => local
  workspaceSettingsActions.setSoulAvatar = (id, value) => {
    calls.push({ id, value })
    local = value
    return true
  }
  const root = mount(menuClient({ calls: [], state: { user: "", introduction: "complete" } }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-action="companion-avatar-remove"]'), "avatar entry shown")
  root.querySelector<HTMLButtonElement>('[data-action="companion-avatar-remove"]')!.click()
  await waitFor(() => calls.length === 1, "avatar removal")
  expect(calls[0]).toEqual({ id: chatAvatarKey(companionID), value: "" })
  // 本机不再有这张图，入口跟着消失。
  await waitFor(() => !root.querySelector('[data-action="companion-avatar-remove"]'), "avatar entry hidden")
})

test("opening the menu claims the Chat avatar from the companion's legacy Soul ID", async () => {
  const claims: Array<{ companionID: string; soulID: string | undefined }> = []
  workspaceSettingsActions.claimChatAvatar = (companionIDValue, soulIDValue) =>
    claims.push({ companionID: companionIDValue, soulID: soulIDValue })
  const root = mount(menuClient({ calls: [], state: { user: "", introduction: "complete" } }))
  openMenu(root)
  await waitFor(() => claims.length === 1, "avatar claim")
  expect(claims[0]).toEqual({ companionID, soulID })
})

test("the Chat portrait reads the companion-scoped key, never a same-ID Code override", async () => {
  const avatars: Record<string, string> = {
    [soulID]: "data:image/png;base64,Q09ERQ",
    [chatAvatarKey(companionID)]: "data:image/png;base64,Q0hBVA",
  }
  setWorkspaceAssistantResolver((id, soul) => resolveSoulAvatar(id, soul, (key) => avatars[key] ?? ""))
  const root = mountAvatar()
  await waitFor(() => !!root.querySelector("img"), "chat avatar")
  expect(root.querySelector("img")!.getAttribute("src")).toBe(avatars[chatAvatarKey(companionID)]!)
})

test("a Code-only override under the old Soul ID stays out of the Chat portrait", async () => {
  const avatars: Record<string, string> = { [soulID]: "data:image/png;base64,Q09ERQ" }
  setWorkspaceAssistantResolver((id, soul) => resolveSoulAvatar(id, soul, (key) => avatars[key] ?? ""))
  const root = mountAvatar()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(root.querySelector("img")).toBeNull()
  expect(root.textContent).toBe("C")
})

test("the remove action stays out of the menu when this machine has no avatar", async () => {
  const root = mount(menuClient({ calls: [], state: { user: "", introduction: "complete" } }))
  openMenu(root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(root.querySelector('[data-action="companion-avatar"]')).not.toBeNull()
  expect(root.querySelector('[data-action="companion-avatar-remove"]')).toBeNull()
})

test("an active introduction offers pausing and sends paused", async () => {
  const calls: UpdateCall[] = []
  const root = mount(menuClient({ calls, state: { user: "", introduction: "active" } }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-action="companion-introduction-pause"]'), "pause button")
  root.querySelector<HTMLButtonElement>('[data-action="companion-introduction-pause"]')!.click()
  await waitFor(() => calls.length === 1, "introduction update")
  expect(calls[0]).toEqual({ id: companionID, input: { introduction: "paused" } })
})

test("available and paused introductions offer finishing", async () => {
  for (const introduction of ["available", "paused"] as const) {
    const calls: UpdateCall[] = []
    const root = mount(menuClient({ calls, state: { user: "", introduction } }))
    openMenu(root)
    await waitFor(
      () => !!root.querySelector('[data-action="companion-introduction-complete"]'),
      `complete button for ${introduction}`,
    )
    expect(root.querySelector('[data-action="companion-introduction-pause"]')).toBeNull()
    root.querySelector<HTMLButtonElement>('[data-action="companion-introduction-complete"]')!.click()
    await waitFor(() => calls.length === 1, `complete update for ${introduction}`)
    expect(calls[0]).toEqual({ id: companionID, input: { introduction: "complete" } })
  }
})

test("a complete introduction shows no introduction controls", async () => {
  const root = mount(menuClient({ calls: [], state: { user: "", introduction: "complete" } }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-slot="companion-user-notes"]'), "profile loaded")
  expect(root.querySelector('[data-slot="companion-introduction"]')).toBeNull()
})

test("saving notes sends the whole user document with the preferred-name block", async () => {
  const calls: UpdateCall[] = []
  const baseline = [
    "<!-- redspace:preferred-name -->",
    "Preferred name: 小敏",
    "<!-- /redspace:preferred-name -->",
    "",
    "旧备注",
  ].join("\n")
  const root = mount(menuClient({ calls, state: { user: baseline, introduction: "complete" } }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-slot="companion-user-notes"]'), "profile loaded")
  const notes = root.querySelector<HTMLTextAreaElement>('[data-slot="companion-user-notes"]')!
  expect(notes.value).toBe("旧备注")
  notes.value = "新的备注"
  notes.dispatchEvent(new Event("input", { bubbles: true }))
  const save = root.querySelector<HTMLButtonElement>('[data-action="companion-user-save"]')!
  await waitFor(() => !save.disabled, "save enabled")
  save.click()
  await waitFor(() => calls.length === 1, "notes update")
  expect(calls[0]!.input).toEqual({
    user: "<!-- redspace:preferred-name -->\nPreferred name: 小敏\n<!-- /redspace:preferred-name -->\n\n新的备注",
  })
  expect(calls[0]!.input.userName).toBeUndefined()
})

test("notes changed elsewhere since the menu opened block the save", async () => {
  const calls: UpdateCall[] = []
  const state = { user: "旧备注", introduction: "complete" as IntroductionState }
  const root = mount(menuClient({ calls, state }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-slot="companion-user-notes"]'), "profile loaded")
  const notes = root.querySelector<HTMLTextAreaElement>('[data-slot="companion-user-notes"]')!
  notes.value = "我的新备注"
  notes.dispatchEvent(new Event("input", { bubbles: true }))
  const save = root.querySelector<HTMLButtonElement>('[data-action="companion-user-save"]')!
  await waitFor(() => !save.disabled, "save enabled")
  state.user = "别处改过了"
  save.click()
  await waitFor(() => !!root.querySelector('[data-slot="companion-menu-error"]'), "conflict error")
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(calls).toHaveLength(0)
})

test("a failed introduction update keeps the control and shows an error", async () => {
  const calls: UpdateCall[] = []
  const root = mount(menuClient({ calls, state: { user: "", introduction: "active" }, failUpdate: true }))
  openMenu(root)
  await waitFor(() => !!root.querySelector('[data-action="companion-introduction-pause"]'), "pause button")
  const pause = root.querySelector<HTMLButtonElement>('[data-action="companion-introduction-pause"]')!
  pause.click()
  await waitFor(() => !!root.querySelector('[data-slot="companion-menu-error"]'), "error shown")
  expect(root.querySelector('[data-slot="companion-introduction"]')).not.toBeNull()
  await waitFor(() => !pause.disabled, "control re-enabled")
})
