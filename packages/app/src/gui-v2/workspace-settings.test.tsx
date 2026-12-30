import { afterEach, beforeEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createMemo, createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import { Persist, removePersisted } from "@/utils/persist"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { assistantWorkspace, workspaceAssistant, workspaceProfile } from "./workspace-settings-profile"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { ModelsSection, ProvidersSection } from "./workspace-settings-providers"
import { WorkspaceSettings } from "./workspace-settings"
import { t } from "./strings"

// Focused headless tests for the settings island: the foot is always rendered,
// the dialog opens on demand, the V1 preference keys are read (not replaced),
// and stored secrets stay masked. No visible window, no server.
const cleanups: Array<() => void> = []

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  document.documentElement.style.removeProperty("--gui-v2-font-scale")
  workspaceSettingsActions.playSound = () => {}
  localStorage.clear()
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function fakeClient(): OpencodeClient {
  return {
    config: {
      providers: async () => ({
        data: {
          providers: [
            {
              id: "anthropic",
              name: "Anthropic",
              models: { claude: { id: "claude", name: "Claude" } },
            },
          ],
        },
      }),
    },
    global: {
      config: {
        get: async () => ({
          data: {
            provider: {
              anthropic: {
                name: "Anthropic",
                npm: "@ai-sdk/anthropic",
                options: { apiKey: "{env:ANTHROPIC_API_KEY}", headers: { "x-api-key": "secret-value" } },
                models: { claude: { cost: { input: 1 } } },
              },
            },
          },
        }),
      },
    },
  } as unknown as OpencodeClient
}

function shell(children: () => JSX.Element) {
  cleanups.push(
    render(
      () => (
        <PlatformProvider value={workspaceSettingsPlatform()}>
          <LanguageProvider>{children()}</LanguageProvider>
        </PlatformProvider>
      ),
      document.body,
    ),
  )
}

function mountIsland(client?: OpencodeClient) {
  shell(() => <WorkspaceSettings client={client} closeRail={() => {}} />)
}

test("appearance and providers are available from Settings, not separate rail controls", async () => {
  mountIsland()
  const settings = document.querySelector<HTMLButtonElement>('[data-action="open-settings"]')
  expect(settings).not.toBeNull()
  expect(document.querySelector('[data-action="rail-providers"], [data-action="rail-scheme"]')).toBeNull()

  settings!.click()
  await Promise.resolve()
  const dialog = document.querySelector<HTMLDialogElement>("dialog.gui-v2-settings")
  expect(dialog?.open).toBe(true)
  expect(dialog?.querySelector('[data-section="general"]')?.getAttribute("aria-current")).toBe("page")
  expect(dialog?.querySelector('[data-action="settings-desktop-pet"]')).toBeNull()
  expect(dialog?.querySelector('[data-section="appearance"]')).not.toBeNull()
  expect(dialog?.querySelector('[data-section="providers"]')).not.toBeNull()
})

test("the gui-v2:settings event opens providers with the connect intent", async () => {
  mountIsland()
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "providers", action: "connect" } }))
  await Promise.resolve()
  expect(document.querySelector('[data-section="providers"]')?.getAttribute("aria-current")).toBe("page")
  expect(document.querySelector('[data-slot="settings-providers"]')).not.toBeNull()
})

test("the gui-v2:settings event opens the general page that hosts the user avatar", async () => {
  mountIsland()
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "general" } }))
  await Promise.resolve()
  expect(document.querySelector('[data-section="general"]')?.getAttribute("aria-current")).toBe("page")
  expect(document.querySelector('[data-profile="workspace"]')).toBeNull()
})

test("Code profiles inherit name and avatar independently across workspaces without binding a Soul", async () => {
  cleanups.push(() => {
    removePersisted({ key: "settings.v3" })
    removePersisted(Persist.media("settings.media.v1"))
  })
  const portraits = { whale: "data:image/png;base64,QUJD", "chat:whale": "data:image/png;base64,REVG" }
  const mediaKey = "RedCode.media.dat:settings.media.v1"
  const global = "data:image/jpeg;base64,MTIz"
  localStorage.setItem(mediaKey, JSON.stringify({ assistantAvatar: global, soulAvatars: portraits }))
  const [dir, move] = createSignal("D:\\Whale")
  const key = () => assistantWorkspace("local", dir())
  const first = key()
  const other = assistantWorkspace("remote", dir())
  expect(assistantWorkspace("local", "d:/whale/")).toBe(first)
  expect(assistantWorkspace("local", "/A")).not.toBe(assistantWorkspace("local", "/a"))
  let assistant!: () => ReturnType<typeof workspaceAssistant>
  shell(() => {
    assistant = createMemo(() => workspaceAssistant(undefined, undefined, key()))
    return <WorkspaceSettings directory={dir()} workspace={key()} closeRail={() => {}} />
  })
  await openSection("general")
  const rename = (kind: string, value: string) => {
    const input = document.querySelector<HTMLInputElement>(`[data-profile="${kind}"] input[type="text"]`)!
    input.value = value
    input.dispatchEvent(new Event("input", { bubbles: true }))
  }
  expect(assistant()).toEqual({ name: "RedSpace", src: global })
  rename("user", "Red")
  rename("assistant", "小满")
  rename("workspace", "大肥鱼")
  expect(workspaceProfile.displayName()).toBe("Red")
  expect(assistant()).toEqual({ name: "大肥鱼", src: global })
  document.querySelector<HTMLButtonElement>('[data-profile="workspace"] [aria-expanded]')!.click()
  const gallery = document.querySelectorAll<HTMLButtonElement>(".gui-v2-profile-gallery button")
  expect(gallery.length).toBe(1)
  gallery[0]!.click()
  expect(assistant()).toEqual({ name: "大肥鱼", src: portraits.whale })
  expect(workspaceAssistant("chat:whale").src).toBe(portraits["chat:whale"])
  expect(workspaceAssistant(undefined, undefined, other)).toEqual({ name: "小满", src: global })
  expect(storedSettings().assistantProfile.workspaceNames[first]).toBe("大肥鱼")
  expect(localStorage.getItem("settings.v3")).not.toContain("data:image")
  expect(JSON.parse(localStorage.getItem(mediaKey)!).workspaceAvatars[first]).toBe(portraits.whale)
  move("D:\\River")
  expect(assistant()).toEqual({ name: "小满", src: global })
  rename("workspace", "River")
  move("D:\\Whale")
  expect(assistant()).toEqual({ name: "大肥鱼", src: portraits.whale })
  rename("workspace", "")
  expect(assistant()).toEqual({ name: "小满", src: portraits.whale })
  document.querySelector<HTMLButtonElement>('[data-profile="workspace"] .gui-v2-settings-link')!.click()
  expect(assistant()).toEqual({ name: "小满", src: global })
  expect(JSON.parse(localStorage.getItem(mediaKey)!).soulAvatars).toEqual(portraits)
  rename("assistant", " ")
  expect(assistant().name).toBe("RedSpace")
  rename("user", "")
})

test("legacy global defaults follow the product while explicit names survive reopening", async () => {
  const key = assistantWorkspace("local", "/cost")
  const stored = { displayName: "RedCode", workspaceNames: { [key]: "RedCode" } }
  cleanups.push(() => removePersisted({ key: "settings.v3" }))
  localStorage.setItem("settings.v3", JSON.stringify({ assistantProfile: stored }))
  const open = async () => {
    shell(() => <WorkspaceSettings directory="/cost" workspace={key} closeRail={() => {}} />)
    await openSection("general")
    return document.querySelector<HTMLInputElement>('[data-profile="assistant"] input[type="text"]')!
  }
  const input = await open()
  expect(input.value).toBe("RedSpace")
  expect(input.placeholder).toBe("RedSpace")
  expect(workspaceAssistant().name).toBe("RedSpace")
  expect(workspaceAssistant(undefined, undefined, key).name).toBe("RedCode")
  expect(storedSettings().assistantProfile.displayName).toBe("RedCode")
  input.value = "RedCode"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  expect(workspaceAssistant().name).toBe("RedCode")
  cleanups.pop()!()
  expect((await open()).value).toBe("RedCode")
  expect(workspaceAssistant().name).toBe("RedCode")
})

test("stored provider headers stay masked instead of rendering as plain text", async () => {
  shell(() => <ProvidersSection client={fakeClient()} connectIntent={false} onConnectHandled={() => {}} />)
  await waitFor(() => !!document.querySelector('[data-provider-id="anthropic"]'))
  document.querySelector<HTMLButtonElement>('[data-action="edit-provider"]')!.click()
  await Promise.resolve()

  const passwordInputs = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')]
  expect(passwordInputs.some((input) => input.value === "secret-value")).toBe(true)
  const plainTextInputs = [...document.querySelectorAll<HTMLInputElement>('input:not([type="password"])')]
  expect(plainTextInputs.some((input) => input.value === "secret-value")).toBe(false)
})

test("model visibility writes the shared preference and emits the catalog event", async () => {
  shell(() => <ModelsSection client={fakeClient()} />)
  await waitFor(() => !!document.querySelector(".gui-v2-settings-check input"))
  const changed = new Promise<void>((resolve) =>
    window.addEventListener("gui-v2:catalog-changed", () => resolve(), { once: true }),
  )
  document.querySelector<HTMLInputElement>(".gui-v2-settings-check input")!.click()
  await changed
  await Promise.resolve()
  const saved = JSON.parse(localStorage.getItem("RedCode.global.dat:model") ?? "null")
  expect(saved?.user).toEqual([{ providerID: "anthropic", modelID: "claude", visibility: "hide" }])
})

test("model settings and picker agree on the last saved visibility and preserve favorites", async () => {
  const key = "RedCode.global.dat:model"
  const model = { providerID: "anthropic", modelID: "claude" }
  const older = { ...model, visibility: "show" }
  const latest = { ...model, visibility: "hide", favorite: true }
  localStorage.setItem(key, JSON.stringify({ user: [older, latest] }))
  shell(() => <ModelsSection client={fakeClient()} />)
  await waitFor(() => !!document.querySelector(".gui-v2-settings-check input"))
  const checkbox = document.querySelector<HTMLInputElement>(".gui-v2-settings-check input")!
  expect(checkbox.checked).toBe(false)
  checkbox.click()
  await Promise.resolve()
  expect(JSON.parse(localStorage.getItem(key)!).user).toEqual([older, { ...latest, visibility: "show" }])
})

test("desktop update checks are explicit and a disabled build cannot install", async () => {
  let checked = 0
  let installed = 0
  shell(() => (
    <WorkspaceSettings
      closeRail={() => {}}
      checkDesktopUpdate={async () => {
        checked++
        return { available: false, status: "disabled" }
      }}
      installDesktopUpdate={async () => {
        installed++
        return true
      }}
    />
  ))
  document.querySelector<HTMLButtonElement>('[data-action="open-settings"]')!.click()
  const panel = document.querySelector('[data-slot="desktop-updates"]')!
  expect(checked).toBe(0)
  panel.querySelector("button")!.click()
  await waitFor(() => !!panel.querySelector('[role="status"]'))
  expect(panel.querySelector('[role="status"]')?.textContent).toContain("disabled")
  expect(checked).toBe(1)
  expect(installed).toBe(0)
})

function storedSettings() {
  return JSON.parse(localStorage.getItem("settings.v3") ?? "{}")
}

async function openSection(section: string) {
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section } }))
  await Promise.resolve()
}

test("a failed global config disables command creation but not local shortcuts", async () => {
  const client = fakeClient()
  client.global.config.get = async () => {
    throw new Error("offline")
  }
  mountIsland(client)
  await openSection("appearance")
  document.querySelector<HTMLButtonElement>('[data-section="keys"]')!.click()
  await waitFor(() => document.body.textContent.includes(t("settings.keys.commands.unavailable")))
  expect(document.querySelector<HTMLButtonElement>('[data-action="command-add"]')!.disabled).toBe(true)
  expect(document.querySelector<HTMLButtonElement>('[data-action="shortcut-record"]')!.disabled).toBe(false)
})

test("appearance font controls read the store and write the font settings", async () => {
  mountIsland()
  await openSection("appearance")

  const size = document.querySelector<HTMLSelectElement>('[data-action="settings-font-size"]')!
  expect(size.value).toBe("14")
  const ui = document.querySelector<HTMLInputElement>('[data-action="settings-ui-font"]')!
  expect(ui.value).toBe("")

  size.value = "18"
  size.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(size.value).toBe("18")
  expect(storedSettings().appearance.fontSize).toBe(18)

  ui.value = "Inter"
  ui.dispatchEvent(new Event("input", { bubbles: true }))
  await Promise.resolve()
  expect(storedSettings().appearance.sans).toBe("Inter")

  document.querySelector<HTMLButtonElement>('[data-action="settings-ui-font-default"]')!.click()
  await Promise.resolve()
  expect(ui.value).toBe("")
  expect(storedSettings().appearance.sans).toBe("")

  const mono = document.querySelector<HTMLInputElement>('[data-action="settings-code-font"]')!
  mono.value = "Fira Code"
  mono.dispatchEvent(new Event("input", { bubbles: true }))
  const terminal = document.querySelector<HTMLInputElement>('[data-action="settings-terminal-font"]')!
  terminal.value = "MesloLGS NF"
  terminal.dispatchEvent(new Event("input", { bubbles: true }))
  await Promise.resolve()
  expect(storedSettings().appearance.mono).toBe("Fira Code")
  expect(storedSettings().appearance.terminal).toBe("MesloLGS NF")
})

test("the gui-v2 font scale follows the stored font size", async () => {
  mountIsland()
  await openSection("appearance")
  const size = document.querySelector<HTMLSelectElement>('[data-action="settings-font-size"]')!
  const current = Number(size.value)
  const scale = () => Number(document.documentElement.style.getPropertyValue("--gui-v2-font-scale"))
  expect(scale()).toBeCloseTo(current / 14)

  const target = current === 20 ? 12 : 20
  size.value = String(target)
  size.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(scale()).toBeCloseTo(target / 14)
})

test("sound selectors preview once, persist the channel and honor the enabled switch", async () => {
  mountIsland()
  await openSection("general")
  const played: string[] = []
  workspaceSettingsActions.playSound = (id) => played.push(id)

  const agent = document.querySelector<HTMLSelectElement>('[data-action="settings-sounds-agent"]')!
  expect(agent.value).toBe("staplebops-01")
  agent.value = "alert-01"
  agent.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(played).toEqual(["alert-01"])
  expect(storedSettings().sounds.agent).toBe("alert-01")
  expect(storedSettings().sounds.agentEnabled).toBe(true)
  expect(workspaceSettingsActions.soundFor("agent")).toBe("alert-01")

  const permissions = document.querySelector<HTMLSelectElement>('[data-action="settings-sounds-permissions"]')!
  permissions.value = "none"
  permissions.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(played).toEqual(["alert-01"])
  expect(storedSettings().sounds.permissionsEnabled).toBe(false)
  expect(workspaceSettingsActions.soundFor("permissions")).toBeUndefined()

  const errors = document.querySelector<HTMLSelectElement>('[data-action="settings-sounds-errors"]')!
  errors.value = "nope-01"
  errors.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  expect(played).toEqual(["alert-01", "nope-01"])
  expect(storedSettings().sounds.errors).toBe("nope-01")
})

test("release notes can be switched off from the general page", async () => {
  mountIsland()
  document.querySelector<HTMLButtonElement>('[data-action="open-settings"]')!.click()
  await waitFor(() => !!document.querySelector('[data-action="settings-release-notes"]'))
  const toggle = () => document.querySelector<HTMLInputElement>('[data-action="settings-release-notes"]')!
  expect(toggle().checked).toBe(true)
  toggle().click()
  await waitFor(() => storedSettings().general.releaseNotes === false)
  expect(toggle().checked).toBe(false)
  // 恢复默认，避免影响后续用例。
  toggle().click()
  await waitFor(() => storedSettings().general.releaseNotes === true)
})
