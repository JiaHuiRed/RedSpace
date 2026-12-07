import { afterEach, expect, test, vi } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import type { WeixinChatStatus, WeixinChatTarget } from "@/weixin-chat"
import { ChatCompanionTools } from "./chat-companion-tools"
import { WeixinChatContext, type WeixinChatBridge } from "./desktop-bridge"

const directory = "C:\\companions\\chat-tools"
const sessionID = "ses_chat_root"
const companionID = "cmp_chat"

const target: WeixinChatTarget = { directory, sessionID, companionID }

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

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
  return { bridge, calls }
}

function mount(options: {
  bridge?: WeixinChatBridge
  session?: { parentID?: string; time?: { archived?: number }; companionID?: string }
}) {
  const host = document.createElement("div")
  document.body.append(host)
  const content = () => (
    <ChatCompanionTools
      client={{} as OpencodeClient}
      directory={directory}
      sessionID={sessionID}
      companionID={companionID}
      companionName="Chat"
      session={options.session ?? {}}
    />
  )
  cleanups.push(
    render(
      () =>
        options.bridge ? (
          <WeixinChatContext.Provider value={options.bridge}>{content()}</WeixinChatContext.Provider>
        ) : (
          content()
        ),
      host,
    ),
  )
  return host
}

function openMenu(host: HTMLElement) {
  host.querySelector<HTMLButtonElement>('[data-action="chat-companion-tools"]')!.click()
}

async function waitFor(assertion: () => boolean, label: string, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("the relay entry needs the injected desktop bridge", () => {
  const host = mount({})
  openMenu(host)
  expect(host.querySelector('[data-action="weixin-relay-open"]')).toBeNull()
  expect(host.querySelector('[data-action="dream-diary-open"]')).not.toBeNull()
})

test("child sessions do not offer the relay", () => {
  const host = mount({ bridge: fakeBridge({ phase: "idle" }).bridge, session: { parentID: "ses_parent" } })
  openMenu(host)
  expect(host.querySelector('[data-action="weixin-relay-open"]')).toBeNull()
  expect(host.querySelector('[data-action="dream-diary-open"]')).not.toBeNull()
})

test("archived sessions do not offer the relay", () => {
  const host = mount({ bridge: fakeBridge({ phase: "idle" }).bridge, session: { time: { archived: 1 } } })
  openMenu(host)
  expect(host.querySelector('[data-action="weixin-relay-open"]')).toBeNull()
})

test("a session bound to another companion does not offer the relay", () => {
  const host = mount({
    bridge: fakeBridge({ phase: "idle" }).bridge,
    session: { companionID: "cmp_other" },
  })
  openMenu(host)
  expect(host.querySelector('[data-action="weixin-relay-open"]')).toBeNull()
})

test("the relay dialog pairs the conversation captured when it opened", async () => {
  const fake = fakeBridge({ phase: "idle" })
  const host = mount({ bridge: fake.bridge })
  openMenu(host)
  host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-open"]')!.click()
  await waitFor(() => !!host.querySelector('[data-slot="weixin-relay-dialog"]'), "relay dialog")
  await waitFor(() => !!host.querySelector('[data-action="weixin-relay-connect"]'), "connect button")
  host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-connect"]')!.click()
  await waitFor(() => fake.calls.start.length === 1, "start call")
  expect(fake.calls.start[0]).toEqual(target)
})

test("the relay dialog polls every 1500ms and stops when closed", () => {
  vi.useFakeTimers()
  try {
    const fake = fakeBridge({ phase: "idle" })
    const host = mount({ bridge: fake.bridge })
    openMenu(host)
    host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-open"]')!.click()
    expect(fake.calls.status).toBe(1)

    vi.advanceTimersByTime(1499)
    expect(fake.calls.status).toBe(1)
    vi.advanceTimersByTime(1)
    expect(fake.calls.status).toBe(2)

    host.querySelector<HTMLButtonElement>('[data-action="weixin-relay-close"]')!.click()
    expect(host.querySelector('[data-slot="weixin-relay-dialog"]')).toBeNull()
    vi.advanceTimersByTime(4500)
    expect(fake.calls.status).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})
