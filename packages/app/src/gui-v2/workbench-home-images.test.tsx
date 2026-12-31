import { afterEach, expect, test } from "bun:test"
import type { Message, OpencodeClient, Part, Session } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import {
  IMAGE_AUTO_LIMIT,
  RECENT_IMAGE_LIMIT,
  RECENT_IMAGE_SESSION_LIMIT,
  WorkbenchHomeImages,
} from "./workbench-home-images"
import { workbenchHomeImagesT as copy } from "./workbench-home-images.strings"

const directory = "D:/workbench-images"
const projectID = "proj_1"
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

function session(id: string, updated: number): Session {
  return { id, projectID, directory, title: id, mode: "code", time: { created: 1, updated } } as Session
}

function imageMessage(id: string, path: string, bytes?: number) {
  const part = {
    id: `${id}_part`,
    sessionID: "ses_0",
    messageID: id,
    type: "tool",
    callID: `${id}_call`,
    tool: "image",
    state: {
      status: "completed",
      input: {},
      output: "",
      title: "",
      metadata: { filepath: path, ...(bytes === undefined ? {} : { bytes }) },
      time: { start: 1, end: 2 },
    },
  } as unknown as Part
  const info = {
    id,
    role: "assistant",
    sessionID: "ses_0",
    parentID: `${id}_user`,
    time: { created: 1, completed: 2 },
  } as unknown as Message
  return { info, parts: [part] }
}

function createImagesClient(
  input: {
    sessions?: Session[]
    transcripts?: Record<string, { info: Message; parts: Part[] }[]>
    failFirst?: boolean
    pending?: Promise<void>
    history?: (signal: AbortSignal) => Promise<void>
  } = {},
) {
  const calls = { list: [] as unknown[], messages: [] as unknown[], read: [] as unknown[] }
  const client = {
    session: {
      list: async (params: unknown) => {
        calls.list.push(params)
        return { data: input.sessions ?? [] }
      },
      messages: async (params: { sessionID: string }, request: { signal: AbortSignal }) => {
        calls.messages.push(params)
        if (input.history) await input.history(request.signal)
        return { data: input.transcripts?.[params.sessionID] ?? [] }
      },
    },
    file: {
      read: async (params: unknown) => {
        calls.read.push(params)
        if (input.pending) await input.pending
        if (input.failFirst && calls.read.length === 1) throw new Error("temporary failure")
        return { data: { type: "binary", content: "aGVsbG8=", mimeType: "image/png", encoding: "base64" } }
      },
    },
  } as unknown as OpencodeClient
  return { client, calls }
}

async function waitFor(check: () => boolean, label = "images state") {
  const limit = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= limit) throw Error(`Expected ${label} did not arrive`)
    await Bun.sleep(5)
  }
}

const mount = (client: OpencodeClient) =>
  cleanups.push(
    render(() => <WorkbenchHomeImages client={client} projectID={projectID} directory={directory} />, document.body),
  )

const openStrip = () => document.querySelector<HTMLButtonElement>('[data-action="home-images-toggle"]')!.click()
const tiles = () => document.querySelectorAll("[data-slot=home-image-tile]")

test("opening the strip is what starts history reads: six sessions at most, dedupe, three images", async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => session(`ses_${index}`, 100 - index))
  const transcripts: Record<string, { info: Message; parts: Part[] }[]> = {
    ses_0: [imageMessage("m0", "img/a.png", 1024)],
    ses_1: [imageMessage("m1", "img/a.png", 1024), imageMessage("m1b", "img/b.png", 1024)],
    ses_2: [imageMessage("m2", "img/c.png", 1024)],
  }
  for (const [index, item] of sessions.entries()) {
    if (index > 2) transcripts[item.id] = [imageMessage(`m${index}`, `img/${index}.png`, 1024)]
  }
  const { client, calls } = createImagesClient({ sessions, transcripts })
  mount(client)

  expect(calls.list).toHaveLength(0)
  expect(calls.messages).toHaveLength(0)
  expect(calls.read).toHaveLength(0)

  openStrip()
  await waitFor(() => tiles().length === RECENT_IMAGE_LIMIT, "three images")
  expect(calls.list).toHaveLength(1)
  expect(calls.messages).toHaveLength(3)
  expect(calls.messages.length).toBeLessThanOrEqual(RECENT_IMAGE_SESSION_LIMIT)
  expect(calls.messages[0]).toMatchObject({
    sessionID: "ses_0", directory, limit: 16, view: "display", attachments: "reference",
  })
  expect(Array.from(tiles(), (tile) => tile.getAttribute("data-v2-tooltip"))).toEqual(["img/a.png", "img/b.png", "img/c.png"])
  await waitFor(() => calls.read.length === 3, "thumbnails for small images")
})

test("closing during a history read cancels the scan and reopening starts a fresh one", async () => {
  const pending = Promise.withResolvers<void>()
  const reads: AbortSignal[] = []
  const { client } = createImagesClient({
    sessions: [session("a", 2), session("b", 1)],
    transcripts: { b: [imageMessage("image", "img/output.png")] },
    history: async (signal) => {
      reads.push(signal)
      if (reads.length === 1) await pending.promise
    },
  })
  mount(client)
  openStrip()
  await waitFor(() => reads.length === 1)
  openStrip()
  expect(reads[0]?.aborted).toBe(true)
  openStrip()
  await waitFor(() => tiles().length === 1)
  pending.resolve()
  await Bun.sleep(0)
  expect(reads).toHaveLength(3)
  expect(tiles()).toHaveLength(1)
})

test("an already loaded tile opens and reopens the original without rereading the file", async () => {
  const { client, calls } = createImagesClient({
    sessions: [session("ses_0", 1)],
    transcripts: { ses_0: [imageMessage("m1", "img/small.png", 1024)] },
  })
  mount(client)
  openStrip()
  await waitFor(() => !!tiles()[0]?.querySelector("img"))
  const tile = document.querySelector<HTMLButtonElement>("[data-slot=home-image-tile]")!
  for (let i = 0; i < 2; i++) {
    tile.click()
    await waitFor(() => !!document.querySelector("dialog[open] img"), "full image")
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!
    expect(dialog.getAttribute("aria-label")).toBe("small.png")
    expect(dialog.querySelector("img")!.src).toBe(tile.querySelector("img")!.src)
    dialog.close()
    await waitFor(() => !document.querySelector("dialog"))
  }
  expect(calls.read).toHaveLength(1)
})

test("next follows this strip only, reading the large file on demand and returning focus to its tile", async () => {
  const { client, calls } = createImagesClient({
    sessions: [session("ses_0", 1)],
    transcripts: { ses_0: [imageMessage("m1", "img/large.png", IMAGE_AUTO_LIMIT + 1), imageMessage("m2", "img/a.png", 42)] },
  })
  mount(client)
  openStrip()
  await waitFor(() => !!tiles()[0]?.querySelector("img"))
  document.querySelector<HTMLButtonElement>("[data-slot=home-image-tile]")!.click()
  await waitFor(() => !!document.querySelector("dialog[open]"))
  expect(calls.read).toHaveLength(1)
  document.querySelector<HTMLButtonElement>("[data-action=next-image]")!.click()
  await waitFor(() => document.querySelector("dialog[open]")?.getAttribute("aria-label") === "large.png")
  expect(calls.read).toHaveLength(2)
  document.querySelector<HTMLDialogElement>("dialog[open]")!.close()
  await waitFor(() => !document.querySelector("dialog"))
  expect(document.activeElement).toBe(tiles()[1])
})

test("a failed automatic read retries on the first click and opens the preview", async () => {
  const { client, calls } = createImagesClient({
    sessions: [session("ses_0", 1)],
    transcripts: { ses_0: [imageMessage("m1", "img/retry.png", 128)] },
    failFirst: true,
  })
  mount(client)
  openStrip()
  await waitFor(() => !!document.querySelector(".workbench-home-image-error"))
  document.querySelector<HTMLButtonElement>("[data-slot=home-image-tile]")!.click()
  await waitFor(() => !!document.querySelector("dialog[open] img"), "retried preview")
  expect(calls.read).toHaveLength(2)
})

test("leaving a pending tile cancels the dialog without discarding its thumbnail", async () => {
  const read = Promise.withResolvers<void>()
  const { client, calls } = createImagesClient({
    sessions: [session("ses_0", 1)],
    transcripts: { ses_0: [imageMessage("m1", "img/slow.png", IMAGE_AUTO_LIMIT + 1)] },
    pending: read.promise,
  })
  mount(client)
  openStrip()
  await waitFor(() => tiles().length === 1)
  const tile = document.querySelector<HTMLButtonElement>("[data-slot=home-image-tile]")!
  tile.focus()
  tile.click()
  tile.click()
  await waitFor(() => calls.read.length === 1)
  tile.blur()
  read.resolve()
  await waitFor(() => !!tile.querySelector("img"))
  expect(document.querySelector("dialog")).toBeNull()
  expect(calls.read).toHaveLength(1)
})

test("large images are not fetched until the user clicks them", async () => {
  const { client, calls } = createImagesClient({
    sessions: [session("ses_0", 1)],
    transcripts: {
      ses_0: [imageMessage("m1", "img/small.png", 1024), imageMessage("m2", "img/large.png", IMAGE_AUTO_LIMIT + 1)],
    },
  })
  mount(client)
  openStrip()
  await waitFor(() => tiles().length === 2, "two tiles")
  await waitFor(() => calls.read.length === 1, "only the small thumbnail loads")
  expect(document.querySelector('[data-v2-tooltip="img/large.png"] img')).toBeNull()
  expect(document.querySelector('[data-v2-tooltip="img/small.png"] img')).not.toBeNull()

  document.querySelector<HTMLButtonElement>('[data-slot="home-image-tile"][data-v2-tooltip="img/large.png"]')!.click()
  await waitFor(() => calls.read.length === 2, "click loads the large image")
  expect(calls.read[1]).toMatchObject({ directory, path: "img/large.png" })
  await waitFor(() => !!document.querySelector('[data-v2-tooltip="img/large.png"] img'), "large image renders")
  expect(document.querySelector("dialog[open]")?.getAttribute("aria-label")).toBe("large.png")
})

test("history reads stop after six sessions even when they only repeat the same image", async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => session(`ses_${index}`, 100 - index))
  const transcripts: Record<string, { info: Message; parts: Part[] }[]> = {}
  for (const item of sessions) transcripts[item.id] = [imageMessage(`${item.id}_m`, "img/shared.png", 1024)]
  const { client, calls } = createImagesClient({ sessions, transcripts })
  mount(client)
  openStrip()
  await waitFor(() => tiles().length === 1, "one deduped image")
  await waitFor(() => calls.messages.length === RECENT_IMAGE_SESSION_LIMIT, "six session reads")
  await Bun.sleep(20)
  expect(calls.messages).toHaveLength(RECENT_IMAGE_SESSION_LIMIT)
})

test("a project without images says so instead of rendering an empty strip", async () => {
  const { client } = createImagesClient({ sessions: [session("ses_0", 1)] })
  mount(client)
  openStrip()
  await waitFor(() => !!document.querySelector('[data-state="empty"]'), "empty state")
  expect(document.querySelector('[data-state="empty"]')?.textContent).toBe(copy("empty"))
})
