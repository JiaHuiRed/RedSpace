import { afterEach, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import {
  PlatformProvider,
  type MobileGatewayBridge,
  type MobileGatewayStartInfo,
  type MobileGatewayStatus,
} from "@/context/platform"
import { mobilePairingPayload, SettingsMobileGateway } from "./workspace-settings-mobile"
import { createSettingsPlatform } from "./workspace-settings-platform"

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
})

const id = "ses_lan"
const dir = "C:\\杭州\\RedSpace"
const initial: MobileGatewayStartInfo = {
  url: "https://192.168.0.12:40123",
  host: "192.168.0.12",
  port: 40123,
  pairingCode: "01234567",
  fingerprint: "a".repeat(64),
  pairingExpiresAt: Date.now() + 300_000,
  directory: dir,
  sessionID: id,
}

test("desktop QR encodes exactly the Android payload, including a leading zero and full pin", () => {
  expect(JSON.parse(mobilePairingPayload(initial))).toEqual({
    type: "redcode-mobile-pairing",
    version: 1,
    url: initial.url,
    code: "01234567",
    fingerprint: initial.fingerprint,
  })
})

test("V2 LAN pane starts only the current local session, renders scope, refreshes and revokes a device", async () => {
  let status: MobileGatewayStatus = {
    running: false,
    info: null,
    devices: [],
    hosts: [
      { address: "127.0.0.1", name: "loopback" },
      { address: initial.host, name: "Wi-Fi" },
    ],
  }
  const events: unknown[] = []
  const bridge: MobileGatewayBridge = {
    getMobileGatewayStatus: async () => status,
    startMobileGateway: async (...input) => {
      events.push(input)
      status = { ...status, running: true, info: initial }
      return initial
    },
    refreshMobileGatewayPairingCode: async () => {
      status = { ...status, info: { ...initial, pairingCode: "08080808" } }
      return status.info!
    },
    stopMobileGateway: async () => {
      status = { ...status, running: false, info: null, devices: [] }
    },
    revokeMobileGatewayDevice: async (id) => {
      events.push(id)
      status = { ...status, devices: [] }
      return true
    },
  }
  const [session, setSession] = createSignal<string>()
  dispose = render(
    () => (
      <PlatformProvider value={createSettingsPlatform(undefined)}>
        <LanguageProvider locale="en">
          <SettingsMobileGateway bridge={bridge} directory={dir} sessionID={session()} />
        </LanguageProvider>
      </PlatformProvider>
    ),
    document.body,
  )
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  const button = (action: string) => document.querySelector<HTMLButtonElement>('[data-action="' + action + '"]')!
  await tick()
  const select = document.querySelector("select")!
  expect([...select.options].map((row) => row.value)).toEqual(["", initial.host])
  select.value = initial.host
  select.dispatchEvent(new Event("change", { bubbles: true }))
  expect(button("lan-start").disabled).toBe(true)
  expect(events).toEqual([])
  setSession(id)
  expect(button("lan-start").disabled).toBe(false)
  button("lan-start").click()
  await tick()
  expect(events).toEqual([[initial.host, dir, id]])
  expect(document.body.textContent).toContain(initial.fingerprint)
  expect(document.body.textContent).toContain("01234567")
  setSession("ses_other")
  expect(document.querySelector(".lan-scope")?.textContent).toContain(id)
  status = { ...status, devices: [{ id: "device-1", name: "Phone", pairedAt: 1 }] }
  button("lan-refresh-devices").click()
  await tick()
  expect(document.body.textContent).toContain("Phone")
  button("lan-rotate").click()
  await tick()
  expect(document.body.textContent).toContain("08080808")
  button("lan-revoke").click()
  await tick()
  expect(events).toContain("device-1")
  expect(document.body.textContent).not.toContain("Phone")
  button("lan-stop").click()
  await tick()
  expect(document.body.textContent).not.toContain(initial.url)
})
