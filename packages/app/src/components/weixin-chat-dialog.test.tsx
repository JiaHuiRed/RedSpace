import { expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import type { WeixinChatBridge, WeixinChatStatus, WeixinChatTarget } from "@/weixin-chat"
import { WeixinChatPanel } from "./weixin-chat-dialog"

// 261203 Weixin UI: no connection at mount, no foreign QR/PIN, cancel while pending,
// disconnect by binding id, PIN reset on submit, phase-only updates, polling cleanup.

const target: WeixinChatTarget = {
  directory: "D:/work/companion",
  sessionID: "ses_ffe50000ab12cd34",
  companionID: "qiuqiu",
}

const otherTarget: WeixinChatTarget = {
  directory: "D:/work/other",
  sessionID: "ses_ffe5aa11c0ffee12",
  companionID: "karina",
}

const platform: Platform = {
  platform: "desktop",
  openLink: () => {},
  restart: async () => {},
  back: () => {},
  forward: () => {},
  notify: async () => {},
}

const idle: WeixinChatStatus = { phase: "idle" }
const qr: WeixinChatStatus = { id: "bind_mine", target, phase: "qr", qr: "weixin://pair/mine" }

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, timeout = 1000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("condition timed out")
    await wait(5)
  }
}

function fakeBridge(options: { status: () => WeixinChatStatus; start?: WeixinChatStatus }) {
  const calls = {
    status: 0,
    start: [] as WeixinChatTarget[],
    pin: [] as Array<[string, string]>,
    stop: [] as string[],
  }
  const bridge: WeixinChatBridge = {
    async status() {
      calls.status++
      return options.status()
    },
    async start(next) {
      calls.start.push({ ...next })
      return options.start ?? options.status()
    },
    async pin(id, code) {
      calls.pin.push([id, code])
    },
    async stop(id) {
      calls.stop.push(id)
    },
  }
  return { bridge, calls }
}

function mount(bridge: WeixinChatBridge) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(
    () => (
      <PlatformProvider value={platform}>
        <QueryClientProvider client={queryClient}>
          <LanguageProvider locale="en">
            <WeixinChatPanel
              target={target}
              companionName="Qiuqiu"
              sessionTitle="Strawberries on the balcony"
              bridge={bridge}
            />
          </LanguageProvider>
        </QueryClientProvider>
      </PlatformProvider>
    ),
    host,
  )
  return {
    host,
    queryClient,
    dispose: () => {
      dispose()
      host.remove()
      queryClient.clear()
    },
  }
}

const key = ["weixin-chat", target.directory, target.sessionID, target.companionID]

test("mount only reads status; connect starts pairing and draws the QR locally", async () => {
  const { bridge, calls } = fakeBridge({ status: () => idle, start: qr })
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-connect"]'))
    expect(calls.start).toEqual([])

    host.querySelector<HTMLButtonElement>('[data-testid="weixin-connect"]')!.click()
    await until(() => !!host.querySelector('[data-testid="weixin-qr"]'))

    expect(calls.start).toEqual([target])
    const image = host.querySelector<HTMLImageElement>('[data-testid="weixin-qr"]')!
    expect(image.src.startsWith("data:image/")).toBe(true)
    expect(image.src).not.toBe("weixin://pair/mine")
    expect(host.querySelector('[data-testid="weixin-disconnect"]')).toBeTruthy()
  } finally {
    dispose()
  }
})

test("the main process starts asynchronously; the open dialog polls its way to the QR", async () => {
  let current: WeixinChatStatus = idle
  const { bridge, calls } = fakeBridge({ status: () => current })
  bridge.start = async () => {
    current = qr
    return { id: "bind_mine", target, phase: "starting" }
  }
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-connect"]'))
    host.querySelector<HTMLButtonElement>('[data-testid="weixin-connect"]')!.click()
    await until(() => !!host.querySelector('[data-testid="weixin-qr"]'), 3400)
    expect(calls.status).toBeGreaterThan(1)
  } finally {
    dispose()
  }
})

test("another target's QR stays hidden and its binding id is used for disconnect", async () => {
  const other: WeixinChatStatus = { id: "bind_other", target: otherTarget, phase: "qr", qr: "weixin://pair/other" }
  const { bridge, calls } = fakeBridge({ status: () => other })
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-foreign-disconnect"]'))
    expect(host.querySelector('[data-testid="weixin-qr"]')).toBeNull()
    expect(host.querySelector('input[data-slot="input-input"]')).toBeNull()
    expect(host.textContent).toContain("c0ffee12")

    host.querySelector<HTMLButtonElement>('[data-testid="weixin-foreign-disconnect"]')!.click()
    await until(() => calls.stop.length === 1)
    expect(calls.stop).toEqual(["bind_other"])
  } finally {
    dispose()
  }
})

test("pending pairing can be disconnected before it finishes", async () => {
  const { bridge, calls } = fakeBridge({ status: () => qr })
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-disconnect"]'))
    host.querySelector<HTMLButtonElement>('[data-testid="weixin-disconnect"]')!.click()
    await until(() => calls.stop.length === 1)
    expect(calls.stop).toEqual(["bind_mine"])
  } finally {
    dispose()
  }
})

test("PIN submit sends the current binding id, clears the field, and survives a QR failure", async () => {
  const pin: WeixinChatStatus = { id: "bind_mine", target, phase: "pin" }
  const { bridge, calls } = fakeBridge({ status: () => pin })
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('input[data-slot="input-input"]'))
    const input = host.querySelector<HTMLInputElement>('input[data-slot="input-input"]')!
    input.value = "12a34"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await until(() => input.value === "1234")

    host.querySelector<HTMLButtonElement>('[data-testid="weixin-pin-submit"]')!.click()
    await until(() => calls.pin.length === 1)
    expect(calls.pin).toEqual([["bind_mine", "1234"]])
    await until(() => input.value === "")
  } finally {
    dispose()
  }

  const broken: WeixinChatStatus = { id: "bind_mine", target, phase: "qr", qr: "" }
  const failed = fakeBridge({ status: () => broken })
  const brokenMount = mount(failed.bridge)
  try {
    await until(() => brokenMount.host.textContent?.includes("could not be drawn") === true)
    expect(brokenMount.host.querySelector('[data-testid="weixin-qr"]')).toBeNull()
    expect(brokenMount.host.querySelector('[data-testid="weixin-disconnect"]')).toBeTruthy()
  } finally {
    brokenMount.dispose()
  }
})

test("phase-only updates move the view from QR to PIN to connected", async () => {
  let phase: "qr" | "pin" | "connected" = "qr"
  const { bridge } = fakeBridge({
    status: () => ({
      id: "bind_mine",
      target,
      phase,
      qr: phase === "qr" ? "weixin://pair/mine" : undefined,
    }),
  })
  const { host, queryClient, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-qr"]'))

    phase = "pin"
    await queryClient.refetchQueries({ queryKey: key })
    await until(() => !!host.querySelector('input[data-slot="input-input"]'))

    phase = "connected"
    await queryClient.refetchQueries({ queryKey: key })
    await until(() => !!host.querySelector('[data-testid="weixin-disconnect"]'))
    expect(host.querySelectorAll('[data-testid="weixin-disconnect"]').length).toBe(1)
  } finally {
    dispose()
  }
})

test("an already-bound conflict shows the real foreign binding instead of replacing it", async () => {
  const foreign: WeixinChatStatus = { id: "bind_other", target: otherTarget, phase: "connected" }
  let first = true
  const { bridge, calls } = fakeBridge({
    status: () => {
      if (first) {
        first = false
        return idle
      }
      return foreign
    },
    start: { id: "bind_attempt", target, phase: "error", reason: "already-bound" },
  })
  const { host, dispose } = mount(bridge)
  try {
    await until(() => !!host.querySelector('[data-testid="weixin-connect"]'))
    host.querySelector<HTMLButtonElement>('[data-testid="weixin-connect"]')!.click()
    await until(() => !!host.querySelector('[data-testid="weixin-foreign-disconnect"]'))
    expect(calls.start).toEqual([target])
    expect(host.querySelector('[data-testid="weixin-qr"]')).toBeNull()

    host.querySelector<HTMLButtonElement>('[data-testid="weixin-foreign-disconnect"]')!.click()
    await until(() => calls.stop.length === 1)
    expect(calls.stop).toEqual(["bind_other"])
  } finally {
    dispose()
  }
})

test("status polling stops when the dialog closes", async () => {
  const { bridge, calls } = fakeBridge({ status: () => qr })
  const { dispose } = mount(bridge)
  await until(() => calls.status >= 2, 4000)
  dispose()
  await wait(100)
  const settled = calls.status
  await wait(1700)
  expect(calls.status).toBe(settled)
})
