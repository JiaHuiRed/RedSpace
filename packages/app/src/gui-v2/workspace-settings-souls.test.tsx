import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import { SettingsSouls } from "./workspace-settings-souls"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

test("a failed companion list stays inside settings and can retry", async () => {
  let calls = 0
  const client = {
    companion: {
      list: async () => {
        calls++
        if (calls === 1) throw new Error("offline")
        return { data: [] }
      },
    },
  } as unknown as OpencodeClient

  cleanups.push(
    render(
      () => (
        <PlatformProvider value={workspaceSettingsPlatform()}>
          <LanguageProvider>
            <SettingsSouls client={client} />
          </LanguageProvider>
        </PlatformProvider>
      ),
      document.body,
    ),
  )

  await waitFor(() => !!document.querySelector('[data-action="settings-souls-retry"]'))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not load companions.")

  document.querySelector<HTMLButtonElement>('[data-action="settings-souls-retry"]')!.click()
  await waitFor(() => calls === 2 && document.body.textContent?.includes("No companions yet.") === true)
})
