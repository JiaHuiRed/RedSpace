import { afterEach, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { WeixinChatStatus, WeixinChatTarget } from "@/weixin-chat"
import { WeixinChatContext, type WeixinChatBridge } from "./desktop-bridge"
import { WeixinRelayDialog } from "./weixin-relay-dialog"

const target: WeixinChatTarget = {
  directory: "C:\\companions\\relay",
  sessionID: "ses_relay_root",
  companionID: "cmp_relay",
}

type ActiveStatus = Extract<WeixinChatStatus, { id: string }>

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

function active(overrides: Partial<ActiveStatus> & { phase: ActiveStatus["phase"] }): ActiveStatus {
  return { id: "wx_pair_1", target, ...overrides }
}

function fakeBridge(initial: WeixinChatStatus) {
  let current = initial
  const calls = {
    status: 0,
    start: [] as WeixinChatTarget[],
    pin: [] as Array<{ id: string; code: string }>,
    stop: [] as string[],
  }
  const bridge: WeixinChatBridge = {
    status: async () => {
      calls.status += 1
      return current
    },
    start: async (next) => {
      calls.start.push(next)
      return current
    },
    pin: async (id, code) => {
      calls.pin.push({ id, code })
    },
    stop: async (id) => {
      calls.stop.push(id)
    },
  }
  return { bridge, calls, set: (next: WeixinChatStatus) => (current = next) }
}

function mount(bridge: WeixinChatBridge) {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    render(
      () => (
        <WeixinChatContext.Provider value={bridge}>
          <WeixinRelayDialog target={target} companionName="Chat" onClose={() => {}} />
        </WeixinChatContext.Provider>
      ),
      host,
    ),
  )
  return host
}

async function waitFor(assertion: () => boolean, label: string, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("the qr phase renders the pairing image", async () => {
  const fake = fakeBridge(active({ phase: "qr", qr: "weixin://pair/abc" }))
  const host = mount(fake.bridge)
  await waitFor(() => !!host.querySelector('[data-slot="weixin-relay-qr"]'), "qr image")
  const image = host.querySelector<HTMLImageElement>('[data-slot="weixin-relay-qr"]')!
  expect(image.getAttribute("src")?.startsWith("data:image/png;base64,")).toBe(true)
  expect(image.getAttribute("alt")).toBeTruthy()
})

test("the pin phase submits the verification code", async () => {
  const fake = fakeBridge(active({ phase: "pin" }))
  const host = mount(fake.bridge)
  await waitFor(() => !!host.querySelector('[data-slot="weixin-relay-pin-input"]'), "pin input")
  const input = host.querySelector<HTMLInputElement>('[data-slot="weixin-relay-pin-input"]')!
  input.value = "123456"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  host.querySelector<HTMLFormElement>('[data-slot="weixin-relay-pin"]')!.dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  )
  await waitFor(() => fake.calls.pin.length === 1, "pin call")
  expect(fake.calls.pin[0]).toEqual({ id: "wx_pair_1", code: "123456" })
})

test("the connected phase disconnects through the bridge", async () => {
  const fake = fakeBridge(active({ phase: "connected" }))
  const host = mount(fake.bridge)
  await waitFor(
    () => host.querySelector('[data-action="weixin-relay-disconnect"]') !== null,
    "disconnect button",
  )
  host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-disconnect"]')!.click()
  await waitFor(() => fake.calls.stop.length === 1, "stop call")
  expect(fake.calls.stop[0]).toBe("wx_pair_1")
})

test("a connection bound elsewhere hides its qr and pin and offers only disconnect", async () => {
  const foreignSession = "ses_other_12345678"
  const fake = fakeBridge(
    active({
      id: "wx_other",
      target: { ...target, sessionID: foreignSession },
      phase: "qr",
      qr: "weixin://pair/foreign",
    }),
  )
  const host = mount(fake.bridge)
  await waitFor(() => !!host.querySelector('[data-action="weixin-relay-foreign-disconnect"]'), "foreign disconnect")
  expect(host.querySelector('[data-slot="weixin-relay-qr"]')).toBeNull()
  expect(host.querySelector('[data-slot="weixin-relay-pin-input"]')).toBeNull()
  expect(host.textContent).toContain("12345678")
  host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-foreign-disconnect"]')!.click()
  await waitFor(() => fake.calls.stop.length === 1, "stop call")
  expect(fake.calls.stop[0]).toBe("wx_other")
})
