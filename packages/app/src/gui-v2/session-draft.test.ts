import { expect, test } from "bun:test"
import { pathKey } from "@/utils/path-key"
import { MAX_WEB_PERSIST_BYTES, type ComposerFile } from "./composer-files"
import {
  localSessionDrafts,
  newDraftAttemptKey,
  newDraftFilesKey,
  newDraftKey,
  newDraftSessionKey,
  newDraftSoulKey,
  newDraftTextKey,
  readDraftFiles,
  readDraftIdentity,
  readDraftSession,
  readDraftSoul,
  readDraftText,
  readStoredSend,
  writeDraftFiles,
  writeDraftIdentity,
  writeDraftSession,
  writeDraftSoul,
  writeDraftText,
  writeStoredSend,
} from "./session-draft"
import { readerDraftKey, readerUnconfirmedKey } from "./session-reader"

const server = "desktop:local"
const directory = "D:/gui-v2-draft-unit"
const owner = "proj_draft_unit"
const mode = "code" as const

function reset() {
  localStorage.clear()
}

function attachment(name = "note.txt"): ComposerFile {
  return {
    id: "prt_unitfile",
    filename: name,
    mime: "text/plain",
    path: `${directory}/.attachments/${name}`,
    size: 4,
  }
}

test("the new-draft bucket includes server, mode, owner and the exact directory", () => {
  const key = newDraftKey(server, mode, owner, "D:/Repo")
  expect(key.startsWith("RedCode.gui-v2.new-draft.v1:")).toBe(true)
  expect(key).toBe(newDraftKey(server, mode, owner, "D:\\Repo\\"))
  expect(key).not.toBe(newDraftKey(server, mode, "other", "D:/Repo"))
  expect(key).not.toBe(newDraftKey(server, "chat", owner, "D:/Repo"))
  expect(key).not.toBe(newDraftKey("other-server", mode, owner, "D:/Repo"))
  expect(key).not.toBe(newDraftKey(server, mode, owner, "D:/Repo2"))
})

test("draft text, files, soul and prepared session round-trip with validation", () => {
  reset()
  const bucket = newDraftKey(server, mode, owner, directory)
  writeDraftText(newDraftTextKey(bucket), "hello")
  expect(readDraftText(newDraftTextKey(bucket))).toBe("hello")

  writeDraftFiles(newDraftFilesKey(bucket), [attachment()])
  expect(readDraftFiles(newDraftFilesKey(bucket), directory).map((file) => file.filename)).toEqual(["note.txt"])
  // 指向本目录 .attachments 之外的记录不能恢复。
  localStorage.setItem(newDraftFilesKey(bucket), JSON.stringify([{ ...attachment(), path: "D:/elsewhere/note.txt" }]))
  expect(readDraftFiles(newDraftFilesKey(bucket), directory)).toEqual([])

  writeDraftSoul(bucket, "soul_1")
  expect(readDraftSoul(bucket)).toBe("soul_1")
  writeDraftSoul(bucket, undefined)
  expect(readDraftSoul(bucket)).toBeUndefined()

  writeDraftSession(bucket, {
    id: "ses_1",
    directory,
    projectID: owner,
    mode: "code",
    soul: "soul_1",
  })
  expect(readDraftSession(bucket)).toEqual({
    id: "ses_1",
    directory,
    projectID: owner,
    mode: "code",
    soul: "soul_1",
  })
  localStorage.setItem(newDraftSessionKey(bucket), JSON.stringify({ id: "ses_1", mode: "nope" }))
  expect(readDraftSession(bucket)).toBeUndefined()
})

test("stored sends keep their stable ids, status and staged attachment references", () => {
  reset()
  const key = newDraftAttemptKey(newDraftKey(server, mode, owner, directory))
  writeStoredSend(key, {
    text: "first",
    messageID: "msg_1",
    partID: "prt_1",
    status: "pending",
    files: [attachment()],
  })
  expect(readStoredSend(key, directory)).toMatchObject({
    text: "first",
    messageID: "msg_1",
    partID: "prt_1",
    status: "pending",
    files: [{ filename: "note.txt" }],
  })
  localStorage.setItem(key, JSON.stringify({ text: "first", messageID: "msg_1", partID: "prt_1", status: "sent" }))
  expect(readStoredSend(key, directory)).toBeUndefined()
})

test("draft identity stores only model/effort/agent identifiers and ignores invalid records", () => {
  reset()
  const bucket = newDraftKey(server, mode, owner, directory)
  writeDraftIdentity(bucket, {
    model: { providerID: "prov", modelID: "m1" },
    variant: "max",
    agent: "plan",
  })
  expect(readDraftIdentity(bucket)).toEqual({
    model: { providerID: "prov", modelID: "m1" },
    variant: "max",
    agent: "plan",
  })
  // 只存选择标识，不夹带目录或凭据字段。
  expect(Object.keys(JSON.parse(localStorage.getItem(`${bucket}:identity`)!)).toSorted()).toEqual([
    "agent",
    "model",
    "variant",
  ])

  writeDraftIdentity(bucket, { model: { providerID: "", modelID: "" }, agent: "" })
  expect(readDraftIdentity(bucket)).toBeUndefined()
  localStorage.setItem(`${bucket}:identity`, JSON.stringify({ model: { providerID: "prov", modelID: "m1" }, agent: 7 }))
  expect(readDraftIdentity(bucket)).toEqual({ model: { providerID: "prov", modelID: "m1" } })

  writeDraftIdentity(bucket, { model: { providerID: "prov", modelID: "m1" } })
  writeDraftIdentity(bucket, undefined)
  expect(readDraftIdentity(bucket)).toBeUndefined()
})

test("local draft ids come only from this server and exact directory, and need content", () => {
  reset()
  localStorage.setItem(readerDraftKey(server, directory, "ses_text"), "draft")
  localStorage.setItem(
    readerUnconfirmedKey(server, directory, "ses_send"),
    JSON.stringify({ text: "unconfirmed", messageID: "msg", partID: "prt", status: "pending" }),
  )
  localStorage.setItem(`${readerDraftKey(server, directory, "ses_files")}:files`, JSON.stringify([attachment()]))
  localStorage.setItem(readerDraftKey(server, directory, "ses_empty"), "")
  localStorage.setItem(readerDraftKey(server, "D:/elsewhere", "ses_other_dir"), "draft")
  localStorage.setItem(readerDraftKey("other-server", directory, "ses_other_server"), "draft")
  localStorage.setItem(readerUnconfirmedKey(server, directory, "ses_empty_send"), "{}")

  expect(localSessionDrafts(server, directory).toSorted()).toEqual(["ses_files", "ses_send", "ses_text"])
  expect(localSessionDrafts(server, "D:\\gui-v2-draft-unit\\").toSorted()).toEqual([
    "ses_files",
    "ses_send",
    "ses_text",
  ])
  expect(pathKey(directory)).toBe(pathKey("D:\\gui-v2-draft-unit\\"))
})

test("storage rejection keeps the local draft, and a failed transfer leaves the target untouched", () => {
  const source = newDraftTextKey("storage-rejection-test")
  const target = newDraftTextKey("storage-rejection-target")
  writeDraftText(source, "original")
  const bucket = newDraftKey(server, mode, "retry-owner", directory)
  const prepared = { id: "ses_first", directory, projectID: "retry-owner", mode }
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!
  const storage = localStorage
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.getItem(key),
      setItem: () => { throw new DOMException("storage full", "QuotaExceededError") },
    },
  })
  try {
    expect(writeDraftText(source, "newest")).toBe(false)
    expect(readDraftText(source)).toBe("newest")
    expect(writeDraftText(target, "newest", false)).toBe(false)
    expect(readDraftText(target)).toBe("")
    writeDraftSession(bucket, prepared)
    expect(readDraftSession(bucket)).toEqual(prepared)
    storage.setItem(newDraftSessionKey(bucket), JSON.stringify({ ...prepared, id: "ses_newer" }))
    expect(readDraftSession(bucket)?.id).toBe("ses_newer")
  } finally {
    Object.defineProperty(globalThis, "localStorage", original)
    writeDraftText(source, "")
    writeDraftSession(bucket, undefined)
  }
})

// Web 附件没有路径，只有 data URL；读写都要保留正文，超出有界保存上限则整份不写。
function webAttachment(id = "prt_webfile", size = 8): ComposerFile {
  return {
    id,
    filename: "screen.png",
    mime: "image/png",
    dataUrl: "data:image/png;base64,UE5HQllURVM=",
    size,
  }
}

test("web attachment data URLs round-trip through the files slot and the send slot", () => {
  reset()
  const bucket = newDraftKey(server, mode, owner, directory)
  const file = webAttachment()
  expect(writeDraftFiles(newDraftFilesKey(bucket), [file])).toBe(true)
  expect(readDraftFiles(newDraftFilesKey(bucket), directory)).toEqual([file])

  const key = newDraftAttemptKey(bucket)
  expect(
    writeStoredSend(key, { text: "", messageID: "msg_web", partID: "prt_web", status: "pending", files: [file] }),
  ).toBe(true)
  expect(readStoredSend(key, directory)?.files).toEqual([file])
})

test("oversized web data URLs never reach localStorage, and a transfer is all-or-nothing", () => {
  reset()
  const bucket = newDraftKey(server, mode, owner, directory)
  const small = webAttachment("prt_small1")
  const huge = { ...webAttachment("prt_huge1", MAX_WEB_PERSIST_BYTES + 1) }

  const filesKey = newDraftFilesKey(bucket)
  localStorage.setItem(filesKey, "keep")
  expect(writeDraftFiles(filesKey, [small, huge])).toBe(false)
  expect(localStorage.getItem(filesKey)).toBe("keep")

  const attemptKey = newDraftAttemptKey(bucket)
  expect(
    writeStoredSend(attemptKey, { text: "", messageID: "msg_web", partID: "prt_huge1", status: "pending", files: [huge] }),
  ).toBe(false)
  expect(localStorage.getItem(attemptKey)).toBeNull()
})

test("a large inline send stays in its own window, is discoverable, and cannot be transferred to disk", () => {
  reset()
  const key = readerUnconfirmedKey(server, directory, "ses_big")
  const size = MAX_WEB_PERSIST_BYTES + 2
  const image = { ...webAttachment("prt_big1", size), dataUrl: "data:image/png;base64," + "AAAA".repeat(size / 3) }
  const copy = { text: "original", messageID: "msg_big", partID: image.id, status: "pending" as const, files: [image] }
  try {
    expect(writeStoredSend(key, copy, true)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(localSessionDrafts(server, directory)).toEqual(["ses_big"])
    expect(localSessionDrafts("other", directory)).toEqual([])
    expect(readStoredSend(key, directory)?.files?.[0]?.dataUrl === image.dataUrl).toBe(true)
    const target = readerUnconfirmedKey(server, directory, "ses_dest")
    expect(writeStoredSend(target, copy)).toBe(false)
    expect(readStoredSend(target, directory)).toBeUndefined()
    // A later disk writer must neither evict the window copy nor get erased by its cleanup.
    localStorage.setItem(key, JSON.stringify({ ...copy, files: [], messageID: "msg_other", partID: "prt_other" }))
    expect(readStoredSend(key, directory)?.messageID).toBe("msg_big")
    writeStoredSend(key, undefined)
    expect(readStoredSend(key, directory)?.messageID).toBe("msg_other")
  } finally {
    writeStoredSend(key, undefined)
  }
})
