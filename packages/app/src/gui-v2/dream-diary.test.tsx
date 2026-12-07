import { afterEach, expect, test } from "bun:test"
import type { CompanionDetails, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { DreamDiary, type DreamModel } from "./dream-diary"

const directory = "C:/companions/dreams"
const companionID = "cmp_dream"

type DreamStatus = NonNullable<CompanionDetails["dream"]>

const diary = `# Dream diary

## 2026-12-03 21:40

Newest dream body.

## 2026-11-02 10:00

November dream body.

## 2026-10-01 08:00

October dream body.
`

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

function details(dream: DreamStatus): CompanionDetails {
  return {
    profile: {
      id: companionID,
      name: "Chat",
      soulID: "soul_dream",
      directory,
      createdAt: 1,
      files: 1,
      warnings: [],
      timezone: "UTC",
    },
    user: "",
    companionName: "",
    userName: "",
    paths: { directory, user: "", identity: "", memory: "", soul: "" },
    dream,
  }
}

function fakeClient(
  options: {
    content?: string
    dream?: Partial<DreamStatus>
    providers?: Array<{ id: string; name: string; models: Record<string, { id: string; name: string }> }>
    failUpdate?: boolean
  } = {},
) {
  const dream: DreamStatus = { phase: "off", onlineMs: 0, idleMs: 0, ...(options.dream ?? {}) }
  const calls = {
    get: 0,
    dreams: 0,
    providers: 0,
    update: [] as Array<{ id: string; input: { dreamModel: DreamModel | null } }>,
  }
  const client = {
    companion: {
      get: async () => {
        calls.get += 1
        return { data: details(dream) }
      },
      dreams: async () => {
        calls.dreams += 1
        return { data: { content: options.content ?? "" } }
      },
      update: async (params: { id: string; companionUpdateInput: { dreamModel: DreamModel | null } }) => {
        calls.update.push({ id: params.id, input: params.companionUpdateInput })
        if (options.failUpdate) throw new Error("nope")
        const model = params.companionUpdateInput.dreamModel
        dream.phase = model ? "awake" : "off"
        if (model) dream.model = model
        else delete dream.model
        return { data: details(dream) }
      },
    },
    config: {
      providers: async () => {
        calls.providers += 1
        return { data: { providers: options.providers ?? [] } }
      },
    },
  }
  return { client: client as unknown as OpencodeClient, calls, dream }
}

function mount(client: OpencodeClient, model?: DreamModel) {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    render(
      () => (
        <DreamDiary
          client={client}
          directory={directory}
          companionID={companionID}
          companionName="Chat"
          model={model}
          onClose={() => {}}
        />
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

const entryText = (host: HTMLElement) => host.querySelector('[data-slot="dream-diary-entry"]')?.textContent ?? ""
const positionText = (host: HTMLElement) => host.querySelector('[data-slot="dream-diary-position"]')?.textContent ?? ""

test("reads the diary and navigates by entry and month", async () => {
  const fake = fakeClient({ content: diary })
  const host = mount(fake.client)
  await waitFor(() => entryText(host).includes("Newest dream body"), "newest entry")
  expect(fake.calls.get).toBe(1)
  expect(fake.calls.dreams).toBe(1)
  expect(positionText(host)).toContain("1")
  expect(host.querySelector<HTMLButtonElement>('[data-action="dream-diary-newest"]')!.disabled).toBe(true)

  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-previous"]')!.click()
  await waitFor(() => entryText(host).includes("November dream body"), "previous entry")
  expect(positionText(host)).toContain("2")

  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-oldest"]')!.click()
  await waitFor(() => entryText(host).includes("October dream body"), "oldest entry")
  expect(positionText(host)).toContain("3")
  expect(host.querySelector<HTMLButtonElement>('[data-action="dream-diary-oldest"]')!.disabled).toBe(true)

  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-next"]')!.click()
  await waitFor(() => entryText(host).includes("November dream body"), "next entry")

  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-newest"]')!.click()
  await waitFor(() => entryText(host).includes("Newest dream body"), "newest entry again")

  const month = host.querySelector<HTMLSelectElement>('[data-slot="dream-diary-month"]')!
  expect(month.querySelectorAll("option").length).toBe(3)
  month.value = "2026-10"
  month.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => entryText(host).includes("October dream body"), "month jump")
})

test("picking a dream model saves it immediately", async () => {
  const fake = fakeClient({
    content: diary,
    providers: [{ id: "prov", name: "Provider", models: { m1: { id: "m1", name: "Model One" } } }],
  })
  const host = mount(fake.client)
  await waitFor(() => !!host.querySelector('option[value="prov:m1"]'), "catalog option")
  const select = host.querySelector<HTMLSelectElement>('[data-slot="dream-diary-model"]')!
  select.value = "prov:m1"
  select.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => fake.calls.update.length === 1, "update call")
  expect(fake.calls.update[0]).toEqual({
    id: companionID,
    input: { dreamModel: { providerID: "prov", modelID: "m1" } },
  })
})

test("turning dreams off writes a null dream model", async () => {
  const fake = fakeClient({
    content: diary,
    dream: { phase: "awake", model: { providerID: "prov", modelID: "m1" } },
  })
  const host = mount(fake.client)
  await waitFor(() => !!host.querySelector('[data-slot="dream-diary-status"]'), "dream status")
  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-toggle"]')!.click()
  await waitFor(() => fake.calls.update.length === 1, "update call")
  expect(fake.calls.update[0]).toEqual({ id: companionID, input: { dreamModel: null } })
})

test("enabling without a saved model falls back to the session model", async () => {
  const sessionModel = { providerID: "chat", modelID: "session" }
  const fake = fakeClient({ content: diary })
  const host = mount(fake.client, sessionModel)
  await waitFor(
    () => !!host.querySelector('[data-slot="dream-diary-model"] option[value="chat:session"]'),
    "session model fallback",
  )
  host.querySelector<HTMLButtonElement>('[data-action="dream-diary-toggle"]')!.click()
  await waitFor(() => fake.calls.update.length === 1, "update call")
  expect(fake.calls.update[0]).toEqual({ id: companionID, input: { dreamModel: sessionModel } })
})
