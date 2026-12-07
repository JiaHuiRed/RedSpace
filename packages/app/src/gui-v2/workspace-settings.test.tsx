import { afterEach, beforeEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { ModelsSection, ProvidersSection } from "./workspace-settings-providers"
import { WorkspaceSettings } from "./workspace-settings"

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

function mountIsland(expanded: boolean, client?: OpencodeClient) {
  shell(() => <WorkspaceSettings client={client} expanded={expanded} closeRail={() => {}} />)
}

test("the rail foot keeps a settings entry and opens the real V1 sections", async () => {
  mountIsland(true)
  const settings = document.querySelector<HTMLButtonElement>('[data-action="open-settings"]')
  expect(settings).not.toBeNull()
  expect(document.querySelector(".gui-v2-scheme-strip")).not.toBeNull()
  expect(document.querySelector('[data-action="rail-providers"]')).not.toBeNull()

  settings!.click()
  await Promise.resolve()
  const dialog = document.querySelector<HTMLDialogElement>("dialog.gui-v2-settings")
  expect(dialog).not.toBeNull()
  expect(dialog!.open).toBe(true)
  expect(document.querySelector('[data-section="general"]')?.getAttribute("aria-current")).toBe("page")
})

test("the collapsed foot exposes settings, providers and the scheme popover", async () => {
  mountIsland(false)
  expect(document.querySelector('[data-action="open-settings"]')).not.toBeNull()
  expect(document.querySelector('[data-action="rail-providers"]')).not.toBeNull()
  document.querySelector<HTMLButtonElement>('[data-action="rail-scheme"]')!.click()
  await Promise.resolve()
  expect(document.querySelector(".gui-v2-rail-scheme-popover")).not.toBeNull()
})

test("the gui-v2:settings event opens providers with the connect intent", async () => {
  mountIsland(false)
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "providers", action: "connect" } }))
  await Promise.resolve()
  expect(document.querySelector('[data-section="providers"]')?.getAttribute("aria-current")).toBe("page")
  expect(document.querySelector('[data-slot="settings-providers"]')).not.toBeNull()
})

test("the gui-v2:settings event opens the general page that hosts the user avatar", async () => {
  mountIsland(false)
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "general" } }))
  await Promise.resolve()
  expect(document.querySelector('[data-section="general"]')?.getAttribute("aria-current")).toBe("page")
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

test("desktop update checks are explicit and a disabled build cannot install", async () => {
  let checked = 0
  let installed = 0
  shell(() => (
    <WorkspaceSettings
      expanded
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
  console.log("DIALOG HTML:", (document.querySelector("dialog.gui-v2-settings") as HTMLElement)?.innerHTML.slice(0, 700))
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

test("appearance font controls read the store and write the font settings", async () => {
  mountIsland(false)
  // The theme loader enumerates Vite glob results, which do not exist under the
  // bun test loader; the font rows do not depend on the theme list. Wait one
  // tick so the bridge's own mount assignment lands before we replace it.
  await Promise.resolve()
  workspaceSettingsActions.loadThemes = () => {}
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
  mountIsland(false)
  await Promise.resolve()
  workspaceSettingsActions.loadThemes = () => {}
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
  mountIsland(false)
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
  mountIsland(true)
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
