import { afterEach, expect, spyOn, test } from "bun:test"
import { CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME } from "@redcode-ai/core/util/media-reference"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { render } from "solid-js/web"
import {
  ComposerFilesButton,
  ComposerFileTray,
  createComposerFiles,
  MAX_WEB_PERSIST_BYTES,
  readComposerFiles,
  type ComposerFile,
  type WriteAttachment,
} from "./composer-files"
import { readDraftValue } from "./draft-storage"

const directory = "D:/gui-v2-composer-test"
const storageKey = "RedCode.gui-v2.test.composer-files"
// 与 core 的 ImageTokens.MAX_ATTACHMENT_BASE64_BYTES（5 MiB base64）反算出的读盘闸门一致。
const CORE_INLINE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4)

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  localStorage.clear()
})

function record(id: string, overrides: Partial<ComposerFile> = {}): ComposerFile {
  return {
    id,
    filename: `${id}.png`,
    mime: "image/png",
    path: `${directory}/.attachments/${id}.png`,
    size: 16,
    ...overrides,
  }
}

function file(name: string, type: string, size = 8, fill = 65) {
  return new File([new Uint8Array(size).fill(fill)], name, { type })
}

function fakeWriter() {
  const calls: Array<{ directory: string; filename: string; data: Uint8Array }> = []
  const writeAttachment: WriteAttachment = async (dir, filename, data) => {
    calls.push({ directory: dir, filename, data })
    return `${dir}/.attachments/${filename}`
  }
  return { calls, writeAttachment }
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected composer-files state did not arrive")
    await Bun.sleep(5)
  }
}

test("readComposerFiles keeps only validated records under this session's .attachments", () => {
  const good = [record("prt_aaa1"), record("prt_aaa2")]
  expect(readComposerFiles(good, directory)).toEqual(good)
  expect(readComposerFiles(JSON.stringify(good), directory)).toEqual(good)
  expect(
    readComposerFiles(
      [record("prt_win1", { path: "D:\\gui-v2-composer-test\\.attachments\\prt_win1.png" })],
      directory,
    ),
  ).toHaveLength(1)

  const rejected = readComposerFiles(
    [
      record("prt_bad1", { path: "D:/elsewhere/.attachments/prt_bad1.png" }),
      record("prt_bad2", { path: `${directory}/.attachments/../escape.png` }),
      record("prt_bad3", { path: `${directory}/.attachments/nested/prt_bad3.png` }),
      record("prt_bad4", { mime: "application/zip" }),
      record("uuid_bad5"),
      record("prt_bad6", { size: -1 }),
      record("prt_bad7", { size: 10 * 1024 * 1024 + 1 }),
      record("prt_bad8", { filename: "   " }),
    ],
    directory,
  )
  expect(rejected).toEqual([])
  expect(readComposerFiles("not json", directory)).toEqual([])
  expect(readComposerFiles({ files: good }, directory)).toEqual([])

  const stripped = readComposerFiles(
    [{ ...record("prt_aaa9"), dataUrl: "data:image/png;base64,AAAA" }],
    directory,
  )
  expect(stripped).toEqual([record("prt_aaa9")])
})

test("readComposerFiles deduplicates ids and caps count and total bytes", () => {
  expect(readComposerFiles([record("prt_dup1"), record("prt_dup1")], directory)).toHaveLength(1)
  const many = Array.from({ length: 10 }, (_, index) => record(`prt_many${index}`))
  expect(readComposerFiles(many, directory)).toHaveLength(8)
  const heavy = Array.from({ length: 3 }, (_, index) =>
    record(`prt_big${index}`, { size: 8 * 1024 * 1024 }),
  )
  expect(readComposerFiles(heavy, directory)).toHaveLength(2)
})

test("add writes through the injected IPC and persists records without file contents", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  const data = new Uint8Array([137, 80, 78, 71])
  await store.add([new File([data], "screen.png", { type: "image/png" })])

  expect(fake.calls).toHaveLength(1)
  expect(fake.calls[0].directory).toBe(directory)
  expect([...fake.calls[0].data]).toEqual([...data])
  expect(store.busy()).toBe(false)
  expect(store.error()).toBeUndefined()

  const [saved] = store.files()
  expect(fake.calls[0].filename).toBe(`${saved.id}.png`)
  expect(saved.id.startsWith("prt_")).toBe(true)
  expect(saved.filename).toBe("screen.png")
  expect(saved.mime).toBe("image/png")
  expect(saved.path).toBe(`${directory}/.attachments/${saved.id}.png`)
  expect(saved.size).toBe(4)

  const raw = localStorage.getItem(storageKey)!
  expect(raw).not.toContain("base64")
  expect(raw).not.toContain("data:")
  expect(JSON.parse(raw)).toEqual(store.files())

  const reopened = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  expect(reopened.files()).toEqual(store.files())
  const otherDirectory = createComposerFiles({
    directory: "D:/other-session",
    storageKey,
    writeAttachment: fake.writeAttachment,
  })
  expect(otherDirectory.files()).toEqual([])
})

test("archives, binaries, oversized files, and large non-PNG binaries fail at selection time", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })

  await store.add([file("bundle.zip", "application/zip")])
  expect(store.files()).toHaveLength(0)
  expect(store.error()).toBeTruthy()

  await store.add([file("blob.bin", "", 64, 0)])
  expect(store.files()).toHaveLength(0)
  expect(store.error()).toBeTruthy()

  await store.add([file("huge.png", "image/png", 10 * 1024 * 1024 + 1)])
  expect(store.files()).toHaveLength(0)

  // core 只对非 PNG 二进制在 3.75 MiB 处停止内联；选择时就报出来，而非静默只留提示。
  await store.add([file("large.jpg", "image/jpeg", CORE_INLINE_BYTES + 1)])
  expect(store.files()).toHaveLength(0)
  await store.add([file("large.pdf", "application/pdf", CORE_INLINE_BYTES + 1)])
  expect(store.files()).toHaveLength(0)

  expect(fake.calls).toHaveLength(0)
})

test("the 3.75 MiB inline gate matches core: the boundary passes and PNG is exempt", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })

  await store.add([file("edge.jpg", "image/jpeg", CORE_INLINE_BYTES)])
  expect(store.files().map((item) => item.filename)).toEqual(["edge.jpg"])
  expect(store.error()).toBeUndefined()

  await store.add([file("big.png", "image/png", CORE_INLINE_BYTES + 1)])
  expect(store.files().map((item) => item.filename)).toEqual(["edge.jpg", "big.png"])

  await store.add([file("over.jpg", "image/jpeg", CORE_INLINE_BYTES + 1)])
  expect(store.files()).toHaveLength(2)
  expect(store.error()).toBeTruthy()
  expect(fake.calls).toHaveLength(2)
})

test("a partial failure keeps the accepted files and reports the rest", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })

  await store.add([file("ok.png", "image/png"), file("blob.bin", "", 16, 0)])
  expect(store.files().map((item) => item.filename)).toEqual(["ok.png"])
  expect(store.error()).toBeTruthy()

  await store.add([file("next.png", "image/png")])
  expect(store.files().map((item) => item.filename)).toEqual(["ok.png", "next.png"])
  expect(store.error()).toBeUndefined()
})

test("concurrent adds share the in-flight count budget", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  store.replace(Array.from({ length: 7 }, (_, index) => record(`prt_old${index}`)))

  await Promise.all([store.add([file("a.png", "image/png")]), store.add([file("b.png", "image/png")])])

  expect(store.files()).toHaveLength(8)
  expect(store.files().slice(7).map((item) => item.filename)).toHaveLength(1)
  expect(store.error()).toBeTruthy()
  expect(fake.calls).toHaveLength(1)
})

test("remove and replace update the persisted list", () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })

  store.replace([record("prt_one1"), record("prt_two2")])
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toHaveLength(2)

  store.remove("prt_one1")
  expect(store.files().map((item) => item.id)).toEqual(["prt_two2"])
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(store.files())

  store.remove("prt_missing")
  expect(store.files()).toHaveLength(1)

  store.replace([])
  expect(localStorage.getItem(storageKey)).toBeNull()
})

test("a write that resolves after replace never joins the new draft", async () => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const store = createComposerFiles({
    directory,
    storageKey,
    writeAttachment: async (dir, filename) => {
      started.resolve()
      await gate.promise
      return `${dir}/.attachments/${filename}`
    },
  })

  const pending = store.add([file("old.png", "image/png")])
  await started.promise
  store.replace([record("prt_new1")])
  gate.resolve()
  await pending

  expect(store.files()).toEqual([record("prt_new1")])
  expect(readComposerFiles(localStorage.getItem(storageKey), directory)).toEqual([record("prt_new1")])
})

test("replacing a draft releases its busy state independently of unfinished writes", async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let index = 0
  const store = createComposerFiles({
    directory, storageKey,
    writeAttachment: async (dir, filename) => {
      const slot = index++
      started[slot]!.resolve()
      await gates[slot]!.promise
      return dir + "/.attachments/" + filename
    },
  })
  const previous = store.add([file("previous.png", "image/png")])
  await started[0]!.promise
  store.replace([])
  expect(store.busy()).toBe(false)
  const current = store.add([file("current.png", "image/png")])
  await started[1]!.promise
  gates[0]!.resolve()
  await previous
  expect(store.busy()).toBe(true)
  gates[1]!.resolve()
  await current
  expect(store.busy()).toBe(false)
  expect(store.files().map((item) => item.filename)).toEqual(["current.png"])
})

test("unmount cancels the old generation and never clears the new draft's storage", async () => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const slow: WriteAttachment = async (dir, filename) => {
    started.resolve()
    await gate.promise
    return `${dir}/.attachments/${filename}`
  }

  let pending: Promise<void> | undefined
  const unmount = createRoot((dispose) => {
    const first = createComposerFiles({ directory, storageKey, writeAttachment: slow })
    pending = first.add([file("first.png", "image/png")])
    return dispose
  })
  await started.promise

  // 切走又回到同一会话：新实例先写入它的附件。
  const fake = fakeWriter()
  const second = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  await second.add([file("second.png", "image/png")])
  const winner = [...second.files()]
  expect(winner.map((item) => item.filename)).toEqual(["second.png"])

  // 旧实例的读/写这时才回来：只撤销结果，不动新稿的存储。
  unmount()
  gate.resolve()
  await pending

  expect(second.files()).toEqual(winner)
  expect(readComposerFiles(localStorage.getItem(storageKey), directory)).toEqual(winner)

  // 再切回 A：从存储重新打开的会话必须看到 A2 写入的那一份。
  const reopened = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  expect(reopened.files()).toEqual(winner)
})

test("pending selections follow only their own unchanged draft and do not repeat the write", async () => {
  const client = {} as OpencodeClient
  const draftKey = storageKey + ":text"
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let writes = 0
  const options = { client, draftKey, directory, storageKey, writeAttachment: async (dir: string, name: string) => {
    writes++
    started.resolve()
    await gate.promise
    return dir + "/.attachments/" + name
  } }
  const mount = () => createRoot((close) => ({ close, tray: createComposerFiles(options) }))
  const first = mount()
  const adding = first.tray.add([file("kept.png", "image/png")])
  await started.promise
  first.close()
  gate.resolve()
  await adding
  expect(localStorage.getItem(storageKey)).toBeNull()
  const second = mount()
  expect(second.tray.files().map((item) => item.filename)).toEqual(["kept.png"])
  expect(writes).toBe(1)
  const next = second.tray.add([file("late.png", "image/png")])
  second.close()
  localStorage.setItem(draftKey, "different draft")
  await next
  const last = mount()
  expect(last.tray.files().map((item) => item.filename)).toEqual(["kept.png"])
  last.close()
  localStorage.removeItem(draftKey)
})

test("dispose cancels later work but keeps the persisted draft", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  store.replace([record("prt_keep1")])
  store.dispose()

  expect(store.files()).toEqual([record("prt_keep1")])
  expect(readComposerFiles(localStorage.getItem(storageKey), directory)).toEqual([record("prt_keep1")])

  await store.add([file("late.png", "image/png")])
  expect(store.files()).toEqual([record("prt_keep1")])
  expect(fake.calls).toHaveLength(0)
})

test("a writer path outside the session's .attachments is discarded", async () => {
  const store = createComposerFiles({
    directory,
    storageKey,
    writeAttachment: async () => "D:/elsewhere/evil.png",
  })
  await store.add([file("ok.png", "image/png")])
  expect(store.files()).toHaveLength(0)
  expect(store.error()).toBeTruthy()
})

test("the button opens the picker and chips are removable", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey, writeAttachment: fake.writeAttachment })
  cleanups.push(render(() => <ComposerFilesButton files={store} />, document.body))

  const button = document.querySelector<HTMLButtonElement>('[data-action="attach-files"]')!
  const picker = document.querySelector<HTMLInputElement>('[data-slot="attachment-picker"]')!
  expect(button).not.toBeNull()
  expect(picker.multiple).toBe(true)
  expect(picker.accept).not.toContain("zip")

  const clicked = spyOn(picker, "click")
  button.click()
  expect(clicked).toHaveBeenCalled()
  clicked.mockRestore()

  Object.defineProperty(picker, "files", { configurable: true, value: [file("picked.png", "image/png")] })
  picker.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => store.files().length === 1)
  await waitFor(() => !!document.querySelector('[data-action="remove-attachment"]'))
  expect(document.querySelector(".composer-files-item")?.textContent).toContain("picked.png")
  const thumbnail = () => document.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')
  await waitFor(() => !!thumbnail())
  expect(thumbnail()!.querySelector("img")!.getAttribute("src")).toStartWith("blob:")
  thumbnail()!.click()
  await waitFor(() => !!document.querySelector("dialog.gui-v2-image-dialog[open]"))
  document.querySelector<HTMLButtonElement>('[data-action="close-image"]')!.click()
  await waitFor(() => !document.querySelector("dialog.gui-v2-image-dialog"))

  document.querySelector<HTMLButtonElement>('[data-action="remove-attachment"]')!.click()
  await waitFor(() => store.files().length === 0)
  await waitFor(() => !document.querySelector('[data-action="remove-attachment"]'))
})

test("a restored image draft builds its thumbnail from the stored attachment, not the draft record", async () => {
  const restored = record("prt_saved1")
  const seed = createComposerFiles({ directory, storageKey })
  seed.replace([restored])
  seed.dispose()
  const read = spyOn({
    async read(_input: { path: string; directory: string }) {
      return { data: { encoding: "base64", mimeType: "image/png", content: "iVBORw0KGgo=" } }
    },
  }, "read")
  const store = createComposerFiles({ directory, storageKey, client: { file: { read } } as unknown as OpencodeClient })
  cleanups.push(store.dispose, render(() => <ComposerFilesButton files={store} />, document.body))
  await waitFor(() => !!document.querySelector(".composer-files-thumbnail img"))
  expect(read.mock.calls.map(([input]) => input)).toEqual([{ directory, path: ".attachments/prt_saved1.png" }])
  expect(localStorage.getItem(storageKey)).not.toContain("base64")
})

test("pending work and selection errors are visible in the panel", async () => {
  const gate = Promise.withResolvers<void>()
  const store = createComposerFiles({
    directory,
    storageKey,
    writeAttachment: async (dir, filename) => {
      await gate.promise
      return `${dir}/.attachments/${filename}`
    },
  })
  cleanups.push(render(() => <ComposerFilesButton files={store} />, document.body))

  const pending = store.add([file("busy.png", "image/png")])
  await waitFor(() => !!document.querySelector(".composer-files-busy"))
  expect(document.querySelector<HTMLButtonElement>('[data-action="attach-files"]')!.disabled).toBe(true)
  gate.resolve()
  await pending
  await waitFor(() => !document.querySelector(".composer-files-busy"))

  await store.add([file("blob.bin", "", 16, 0)])
  await waitFor(() => !!document.querySelector('[data-slot="attachment-error"]'))
  expect(document.querySelector('[data-slot="attachment-error"]')!.textContent).toBeTruthy()
})

function webPng() {
  return new File([new Uint8Array([137, 80, 78, 71])], "screen.png", { type: "image/png" })
}

// Web 没有 writer：附件正文应以 data URL 记录，不是 .attachments 路径。
test("web attachments carry a validated data URL and survive a fresh store", async () => {
  const store = createComposerFiles({ directory, storageKey })
  await store.add([webPng(), file("note.txt", "text/plain"), file("doc.pdf", "application/pdf")])

  expect(store.error()).toBeUndefined()
  const [png, txt, pdf] = store.files()
  expect(png.path).toBeUndefined()
  expect(png.dataUrl).toStartWith("data:image/png;base64,")
  expect(txt.dataUrl).toStartWith("data:text/plain;base64,")
  expect(pdf.dataUrl).toStartWith("data:application/pdf;base64,")
  expect([png.size, txt.size, pdf.size]).toEqual([4, 8, 8])
  expect(store.warning()).toBeUndefined()

  expect(JSON.parse(localStorage.getItem(storageKey) ?? "null")).toEqual(store.files())
  const reopened = createComposerFiles({ directory, storageKey })
  expect(reopened.files()).toEqual(store.files())

  // 声明 mime 与 data URL 头不一致、或 size 与解码字节对不上的记录不能借存储注入。
  expect(
    readComposerFiles(
      [{ id: "prt_web1", filename: "screen.png", mime: "image/png", size: 8, dataUrl: "data:image/jpeg;base64,iVBORw0KGgo=" }],
      directory,
    ),
  ).toEqual([])
  expect(
    readComposerFiles(
      [{ id: "prt_web2", filename: "screen.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
      directory,
    ),
  ).toEqual([])
  expect(
    readComposerFiles([{ id: "prt_web3", filename: "screen.png", mime: "image/png", size: 4 }], directory),
  ).toEqual([])
})

test("TypeScript reported as MPEG-TS still needs text content, not a media reference", async () => {
  const writer = fakeWriter()
  const store = createComposerFiles({
    directory,
    storageKey,
    writeAttachment: writer.writeAttachment,
    code: () => true,
    localDocumentReferences: () => true,
  })
  const source = "export const 名字 = 'RedSpace'"
  const names = ["app.ts", "module.MTS", "legacy.cts"]
  await store.add(names.map((name) => new File([source], name, { type: "video/mp2t" })))
  expect(store.error()).toBeUndefined()
  expect(store.files().map((entry) => [entry.filename, entry.mime])).toEqual(names.map((name) => [name, "text/plain"]))
  // MPEG-TS null packet: even though there are no NUL bytes, this isn't text.
  const packet = new Uint8Array(188).fill(0xff)
  packet.set([0x47, 0x1f, 0xff, 0x10])
  await store.add([
    new File([packet], "stream.ts", { type: "video/mp2t" }),
    file("recording.ts", "video/mp2t", 188, 0),
    file("other.ts", "video/mp4"),
    file("movie.avi", "video/x-msvideo"),
    file("sound.ts", "audio/mpeg"),
  ])
  expect(store.error()).toBeTruthy()
  expect(writer.calls).toHaveLength(3)
})

test("web archives stay rejected without a writer", async () => {
  const store = createComposerFiles({ directory, storageKey })
  await store.add([file("bundle.zip", "application/zip")])
  expect(store.files()).toHaveLength(0)
  expect(store.error()).toBeTruthy()

  await store.add([file("renamed.txt", "text/plain", 8)])
  expect(store.files()).toHaveLength(1)
})

test("web attachments over the save budget stay usable with a session-switch warning", async () => {
  const store = createComposerFiles({ directory, storageKey })
  await store.add([webPng(), file("huge.png", "image/png", MAX_WEB_PERSIST_BYTES + 1)])

  // 小附件可恢复，大附件只在当前窗口；不能只留缺失列表，也不能虚报已保存。
  expect(store.files()).toHaveLength(2)
  expect(store.warning()).toBeTruthy()
  expect(store.warning()).toContain("1")
  const persisted = JSON.parse(localStorage.getItem(storageKey)!) as ComposerFile[]
  expect(persisted.map((item) => item.filename)).toEqual(["screen.png"])
  expect(persisted[0]?.dataUrl).toBe(store.files()[0]?.dataUrl)

  cleanups.push(render(() => <ComposerFilesButton files={store} />, document.body))
  await waitFor(() => !!document.querySelector('[data-slot="attachment-warning"]'))
  expect(document.querySelector('[data-slot="attachment-warning"]')!.textContent).toContain("switch")

  // 大附件仍在内存里可发送；移除后提示随列表一起消失。
  const huge = store.files()[1]!
  expect(huge.dataUrl).toStartWith("data:image/png;base64,")
  store.remove(huge.id)
  expect(store.warning()).toBeUndefined()
  await waitFor(() => !document.querySelector('[data-slot="attachment-warning"]'))
})

test("a blocked localStorage keeps the web attachment for this window and says so", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!
  const storage = localStorage
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.getItem(key),
      setItem: () => {
        throw new DOMException("storage full", "QuotaExceededError")
      },
      removeItem: (key: string) => storage.removeItem(key),
      key: (index: number) => storage.key(index),
      get length() {
        return storage.length
      },
    },
  })
  try {
    const store = createComposerFiles({ directory, storageKey })
    await store.add([webPng()])
    expect(store.files()).toHaveLength(1)
    expect(store.files()[0]?.dataUrl).toStartWith("data:image/png;base64,")
    expect(store.warning()).toBeTruthy()
    // 当窗可从 volatile 草稿恢复，但这不是持久保存。
    expect(readComposerFiles(readDraftValue(storageKey), directory)).toHaveLength(1)
    expect(storage.getItem(storageKey)).toBeNull()
  } finally {
    Object.defineProperty(globalThis, "localStorage", original)
  }
})

test("local document imports preserve workbook and Markdown bytes but store references only", async () => {
  const fake = fakeWriter()
  const key = `${storageKey}.local-documents`
  const options = { directory, storageKey: key, writeAttachment: fake.writeAttachment, localDocumentReferences: () => true }
  const store = createComposerFiles(options)
  const signature = new Uint8Array([0x50, 0x4b, 3, 4])
  await store.add([
    new File([signature], "季度表.XLSX", { type: "application/x-zip-compressed" }),
    new File(["# Release notes"], "notes.md", { type: "text/markdown" }),
  ])
  expect(store.error()).toBeUndefined()
  expect(fake.calls.map((call) => call.filename.split(".").at(-1))).toEqual(["xlsx", "md"])
  expect(fake.calls[0]?.data).toEqual(signature)
  expect(new TextDecoder().decode(fake.calls[1]?.data)).toBe("# Release notes")
  const saved = localStorage.getItem(key)!
  expect(saved).not.toContain("Release notes")
  expect(saved).not.toContain("base64")
  expect(store.files().map((part) => part.mime)).toEqual(Array(2).fill("application/x-redspace-document-reference"))
  expect(createComposerFiles(options).files()).toEqual(store.files())
  await store.add([new File(["not a workbook"], "bad.xlsx")])
  expect(fake.calls).toHaveLength(2)
  expect(store.error()).toBeTruthy()
})

test("remote local-file imports explain the limitation; workspace @ references still work without a writer", async () => {
  const fake = fakeWriter()
  const store = createComposerFiles({ directory, storageKey: `${storageKey}.remote-documents`, writeAttachment: fake.writeAttachment })
  await store.add([new File(["# Note"], "notes.md", { type: "text/markdown" })])
  expect(fake.calls).toHaveLength(0)
  expect(store.error()).toContain("@")
  for (const name of ["report.xlsx", "notes.md"]) {
    store.attachPath({ filename: name, path: `${directory}/${name}`, mime: "text/plain" })
  }
  expect(store.error()).toBeUndefined()
  expect(store.files().map(({ mime, size, source }) => [mime, size, source])).toEqual(
    Array(2).fill(["application/x-redspace-document-reference", 0, "workspace"]),
  )
  expect(readComposerFiles([{ ...store.files()[0], path: undefined, dataUrl: "data:text/plain;base64,AAAA" }], directory)).toEqual([])
})

test("range fields validate page and second limits while typing and allow zero only for media", () => {
  const files = createComposerFiles({
    directory, storageKey: storageKey + ".ranges", writeAttachment: fakeWriter().writeAttachment,
    localDocumentReferences: () => true, code: () => true,
  })
  for (const filename of ["guide.pdf", "clip.wav"]) {
    files.attachPath({ filename, path: directory + "/" + filename, mime: "text/plain" })
  }
  const added: string[] = []
  cleanups.push(render(() => <ComposerFileTray files={files} onRange={(text) => added.push(text)} />, document.body))
  const [pages, seconds] = document.querySelectorAll<HTMLButtonElement>(".composer-files-item button[aria-expanded]")
  const set = (field: HTMLInputElement, value: string) => {
    field.value = value
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  const insert = () => document.querySelector<HTMLButtonElement>(".composer-read-range button")!
  pages.click()
  const [from, to] = document.querySelectorAll<HTMLInputElement>(".composer-read-range input")
  expect(from.type).toBe("text")
  set(from, "0")
  expect(insert().disabled).toBe(true)
  set(from, "12")
  set(to, "22")
  expect(insert().disabled).toBe(true)
  set(to, "21")
  insert().click()
  seconds.click()
  const end = document.querySelectorAll<HTMLInputElement>(".composer-read-range input")[1]
  set(end, "")
  expect(insert().disabled).toBe(true)
  set(end, "60")
  insert().click()
  expect(added).toEqual(["guide.pdf · 12–21 pages", "clip.wav · 0–60 seconds"])
})

test("local Code keeps large native selections and workspace media as removable path-only references", async () => {
  const fake = fakeWriter()
  const options = {
    directory, storageKey: `${storageKey}.native`, writeAttachment: fake.writeAttachment, localDocumentReferences: () => true, code: () => true,
    pathForSelectedFile: (file: File) => `E:\\clips\\${file.name}`,
  }
  const store = createComposerFiles(options)
  const video = file("take #1.MP4", "video/mp4")
  Object.defineProperty(video, "size", { value: 2 ** 32 })
  const read = spyOn(video, "arrayBuffer")
  await store.add([video])
  expect(read).not.toHaveBeenCalled()
  expect(fake.calls).toHaveLength(0)
  const audio = { filename: "音.wav", path: `${directory}/音.wav`, mime: "text/plain" }
  store.attachPath(audio)
  store.attachPath(audio)
  expect(store.files().map(({ id, ...rest }) => rest)).toEqual([
    { filename: video.name, path: `E:\\clips\\${video.name}`, mime: MEDIA_REFERENCE_MIME, size: 0, source: "selected" },
    { ...audio, mime: MEDIA_REFERENCE_MIME, size: 0, source: "workspace" },
  ])
  const restored = createComposerFiles(options)
  expect(restored.files()).toEqual(store.files())
  restored.remove(restored.files()[0]!.id)
  expect(createComposerFiles(options).files()).toEqual(store.files().slice(1))
  for (const path of ["relative/take #1.MP4", "E:/../take #1.MP4", "//host/take #1.MP4", "E:/other.mp4"]) {
    expect(readComposerFiles([{ ...store.files()[0], path }], directory)).toEqual([])
  }
})

test("Codex intent survives restore but cannot bypass file, model, local or Code checks", async () => {
  const fake = fakeWriter()
  let supported = true
  let local = true
  let code = true
  const options = {
    directory, storageKey: `${storageKey}.codex`, writeAttachment: fake.writeAttachment,
    localDocumentReferences: () => local, code: () => code, codexVideoModel: () => supported,
  }
  const store = createComposerFiles(options)
  await store.add([file("sample.WEBM", "video/webm"), file("audio.wav", "audio/wav"), file("clip.mov", "video/quicktime")])
  for (const item of store.files()) store.setVideoChannel(item.id, true)
  const restored = createComposerFiles(options)
  expect(restored.files().map((item) => item.mime)).toEqual([CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME, MEDIA_REFERENCE_MIME])
  expect(restored.canSubmit()).toBe(true)
  const [video, ...other] = restored.files()
  expect(readComposerFiles(other.map((item) => ({ ...item, mime: CODEX_VIDEO_REFERENCE_MIME })), directory)).toEqual([])
  expect(readComposerFiles([{ ...video, path: undefined, dataUrl: `data:${CODEX_VIDEO_REFERENCE_MIME};base64,AAAA`, size: 3 }], directory)).toEqual([])
  local = false
  expect(restored.canSubmit()).toBe(false)
  local = true
  code = false
  expect(restored.canSubmit()).toBe(false)
  code = true
  supported = false
  expect(restored.canSubmit()).toBe(false)
  restored.setVideoChannel(video!.id, false)
  restored.setVideoChannel(video!.id, true)
  expect(restored.canSubmit()).toBe(true)
  expect(createComposerFiles(options).files()[0]?.mime).toBe(MEDIA_REFERENCE_MIME)
  expect(fake.calls).toHaveLength(3)
})

test("media fallback is bounded, rejects disguised archives and never embeds media in drafts", async () => {
  const fake = fakeWriter()
  const options = { directory, storageKey: `${storageKey}.fallback`, writeAttachment: fake.writeAttachment, localDocumentReferences: () => true, code: () => true }
  const store = createComposerFiles(options)
  const large = file("too-big.mov", "video/quicktime")
  Object.defineProperty(large, "size", { value: 2 ** 32 })
  await store.add([large, file("archive.mp4", "application/zip"), file("sound.wav", "audio/wav")])
  expect(fake.calls).toHaveLength(1)
  expect(store.files()[0]).toMatchObject({ filename: "sound.wav", mime: MEDIA_REFERENCE_MIME, size: 8 })
  expect(localStorage.getItem(options.storageKey)).not.toContain("base64")
  expect(createComposerFiles(options).files()).toEqual(store.files())
  expect(readComposerFiles([{ ...store.files()[0], path: undefined, dataUrl: `data:${MEDIA_REFERENCE_MIME};base64,AAAA`, size: 3 }], directory)).toEqual([])
})

test("non-local and non-Code composers cannot import media or resolve native paths", async () => {
  const fake = fakeWriter()
  let resolved = 0
  for (const code of [true, false]) {
    const store = createComposerFiles({
      directory, storageKey: `${storageKey}.blocked`, writeAttachment: fake.writeAttachment, code: () => code, localDocumentReferences: () => !code,
      pathForSelectedFile: () => { resolved++; return "D:/take.mp4" },
    })
    await store.add([file("take.mp4", "video/mp4")])
    store.attachPath({ filename: "take.mp4", path: `${directory}/take.mp4`, mime: "text/plain" })
    expect(store.files()).toEqual([])
    expect(store.error()).toContain("Code")
  }
  expect(resolved).toBe(0)
  expect(fake.calls).toHaveLength(0)
})
