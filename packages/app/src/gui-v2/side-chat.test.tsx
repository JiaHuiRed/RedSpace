import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot, createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import { SideChatPanel } from "./side-chat"
import { createSideChat } from "./side-chat-store"
import { sideChatT as t } from "./side-chat.strings"

const cleanups: Array<() => void> = []
const parent = { providerID: "one", modelID: "main" }
const answer = 'Literal <img src="https://invalid.test">[open](file:///tmp)\nA small passage.'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
  localStorage.clear()
})

function mount(mode: "code" | "chat", options: { selection?: string; noModel?: boolean } = {}) {
  const host = document.createElement("div")
  document.body.append(host)
  const roster: string[] = []
  const requests: Parameters<OpencodeClient["session"]["sideChat"]>[0][] = []
  const quotes: string[] = []
  const client = {
    config: {
      providers: async () => ({
        data: {
          providers: [
            { id: "two", name: "Other provider", models: { alt: { id: "alt", name: "Alternative" } } },
            { id: "one", name: "Default provider", models: { main: { id: "main", name: "Main model" } } },
          ],
        },
      }),
    },
    soul: {
      list: async () => {
        roster.push("code")
        return {
          data: [
            { id: "reviewer", displayName: "Reviewer" },
            { id: "parent", name: "Parent" },
          ],
        }
      },
    },
    companion: {
      list: async () => {
        roster.push("chat")
        return {
          data: [
            { id: "guest", name: "Guest" },
            { id: "host", name: "Host" },
          ],
        }
      },
    },
    session: {
      sideChat: async (request: (typeof requests)[number]) => {
        requests.push(request)
        return { stream: [{ type: "delta", text: answer }, { type: "done" }] }
      },
    },
  } as unknown as OpencodeClient
  const binding = mode === "code" ? { soul: "parent" } : { companionID: "host", companionName: "Host" }
  const [canQuote, setCanQuote] = createSignal(true)
  const store = createRoot((dispose) => {
    cleanups.push(dispose)
    return createSideChat({
      client,
      mode,
      ...binding,
      serverKey: "local",
      directory: "D:/repo",
      sessionID: "ses_side",
      model: () => (options.noModel ? undefined : parent),
      context: () => "Recent messages from the main chat",
    })
  })
  store.open(options.selection)
  cleanups.push(
    render(
      () => (
        <Show when={store.visible()}>
          <SideChatPanel
            store={store}
            client={client}
            mode={mode}
            {...binding}
            canQuote={canQuote}
            onQuote={(text) => {
              quotes.push(text)
              return true
            }}
          />
        </Show>
      ),
      host,
    ),
  )
  const slot = <T extends HTMLElement = HTMLElement>(name: string) =>
    host.querySelector<T>(`[data-slot="side-chat-${name}"]`)!
  const action = (name: string) => host.querySelector<HTMLButtonElement>(`[data-action="side-chat-${name}"]`)!
  const edit = (name: string, text: string) => {
    const field = slot<HTMLTextAreaElement>(name)
    field.value = text
    field.dispatchEvent(new Event("input", { bubbles: true }))
  }
  const choose = async (name: string, value: string) => {
    const field = slot(name)
    field.click()
    if (name === "identity") {
      host.querySelector<HTMLButtonElement>('[data-soul-id="' + value + '"]')!.click()
      return
    }
    const layer = field.closest("details")!
    layer.open = true
    layer.dispatchEvent(new Event("toggle"))
    await tick()
    const input = host.querySelector<HTMLInputElement>(".mep-search input")!
    const [provider, id] = JSON.parse(value)
    input.value = id === "alt" ? "Alternative" : "Main model"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    host.querySelector<HTMLButtonElement>('[data-model-id="' + id + '"][data-provider-id="' + provider + '"]')!.click()
  }
  return { host, slot, action, edit, choose, roster, store, requests, quotes, setCanQuote }
}

test("Code shows the bound defaults after loading, lets users remove context, and locks choices on send", async () => {
  const { host, slot, action, edit, choose, roster, requests } = mount("code", { selection: "original" })
  await tick()
  expect(roster).toEqual(["code"])
  expect(slot("identity").textContent).toContain("Parent")
  expect(slot("model").textContent).toContain("Main model")
  await choose("identity", "reviewer")
  await choose("model", JSON.stringify(["two", "alt"]))
  expect(host.querySelector("select")).toBeNull()
  expect(slot("identity").textContent).toContain("Reviewer")
  expect(slot("model").textContent).toContain("Alternative")
  const context = slot("context")
  expect(context.textContent).toContain("Recent messages from the main chat")
  context.querySelector("input")!.click()
  expect(context.textContent).not.toContain("Recent messages from the main chat")
  edit("selection", "")
  edit("selection", "edited")
  edit("input", "Question")
  expect(requests).toHaveLength(0)
  action("send").click()
  await tick()
  expect(requests[0]).toMatchObject({
    model: { providerID: "two", modelID: "alt" },
    selection: "edited",
    soul: "reviewer",
    question: "Question",
  })
  expect(requests[0].context).toBeUndefined()
  expect(slot<HTMLButtonElement>("identity").disabled).toBe(true)
  expect(slot("model").getAttribute("aria-disabled")).toBe("true")
  expect(slot("selection")).toBeNull()
})

test("Chat shares no recent text with a different companion and requires a model before sending", async () => {
  const { slot, action, edit, choose, roster, requests } = mount("chat", { selection: "remove me", noModel: true })
  await tick()
  expect(roster).toEqual(["chat"])
  expect(slot("identity").textContent).toContain("Host")
  expect(slot("model").textContent).toContain(t("choose"))
  await choose("identity", "guest")
  expect(slot("context")).toBeNull()
  expect(slot("cross").textContent).toBe(t("cross"))
  action("clear-selection").click()
  edit("input", "Another view?")
  expect(action("send").disabled).toBe(true)
  await choose("model", JSON.stringify(["one", "main"]))
  expect(action("send").disabled).toBe(false)
  action("send").click()
  await tick()
  expect(requests[0].companionID).toBe("guest")
  expect(requests[0].context).toBeUndefined()
  expect(requests[0].selection).toBeUndefined()
})

test("reply markup stays inert and a quote is either the whole answer or a range contained within it", async () => {
  const { slot, action, edit, requests, quotes, setCanQuote } = mount("code")
  edit("input", "Question")
  action("send").click()
  await tick()
  const reply = slot("answer")
  expect(reply.textContent).toBe(answer)
  expect(reply.querySelector("a, img")).toBeNull()
  const selection = document.getSelection()!
  selection.selectAllChildren(slot("question"))
  action("quote").click()
  expect(quotes).toEqual([answer])
  selection.removeAllRanges()
  const range = document.createRange()
  range.setStart(reply.firstChild!, answer.indexOf("A small"))
  range.setEnd(reply.firstChild!, answer.length)
  selection.addRange(range)
  document.dispatchEvent(new Event("selectionchange"))
  expect(action("quote").textContent).toContain(t("quoteSelection"))
  action("quote").click()
  expect(quotes).toEqual([answer, "A small passage."])
  expect(slot("answer").parentElement!.textContent).toContain(t("quoted"))
  setCanQuote(false)
  expect(action("quote").disabled).toBe(true)
  expect(requests).toHaveLength(1)
})

test("a composing Enter cannot send, Escape collapses, and archived drafts need explicit deletion", async () => {
  const { slot, action, edit, store, requests, host } = mount("code")
  edit("input", "still composing")
  slot("input").dispatchEvent(new Event("compositionstart", { bubbles: true }))
  slot("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  slot("input").dispatchEvent(new Event("compositionend", { bubbles: true }))
  expect(requests).toHaveLength(0)
  action("archive").click()
  action("restore").click()
  expect(slot<HTMLTextAreaElement>("input").value).toBe("still composing")
  slot("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(host.querySelector("aside")).toBeNull()
  store.open()
  action("archive").click()
  action("delete").click()
  expect(store.threads()).toHaveLength(1)
  action("confirm-delete").click()
  expect(store.threads()).toHaveLength(0)
  expect(requests).toHaveLength(0)
})

test("a reply completed behind the archive stays unread until the thread is shown", async () => {
  const { action, edit, slot } = mount("code")
  edit("input", "First")
  action("send").click()
  action("history").click()
  await tick()
  expect(slot("answer")).toBeNull()
  expect(action("select").hasAttribute("data-unread")).toBe(true)
  action("history").click()
  expect(slot("answer").textContent).toBe(answer)
  expect(action("select").hasAttribute("data-unread")).toBe(false)
})
