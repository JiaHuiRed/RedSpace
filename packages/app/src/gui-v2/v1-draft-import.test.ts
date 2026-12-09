import { expect, test } from "bun:test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { PersistTesting } from "@/utils/persist"
import { pathKey } from "@/utils/path-key"
import { newDraftFilesKey, newDraftKey, newDraftTextKey, readerDraftKey } from "./session-draft"
import { composerFiles, importV1Drafts, promptText, webV1Store, type V1DraftImportResult } from "./v1-draft-import"

const serverKey = "local"
const directory = "D:/v1-import/proj"
const sessionID = "ses_v1_draft"

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => (values.has(key) ? values.get(key)! : null),
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  }
}

function rawStore(files: Record<string, Record<string, string>>) {
  return {
    keys: async (name: string) => Object.keys(files[name] ?? {}),
    get: async (name: string, key: string) => files[name]?.[key] ?? null,
  }
}

function v1Storage() {
  return PersistTesting.workspaceStorage(pathKey(base64Encode(directory)))
}

function serverStore() {
  return JSON.stringify({ projects: { local: [{ worktree: directory, expanded: true }] } })
}

const prompt = JSON.stringify({
  prompt: [
    { type: "text", content: "先看一下 ", start: 0, end: 5 },
    { type: "file", content: "", path: "src/app.ts", start: 5, end: 6 },
    { type: "text", content: " 再跑测试", start: 6, end: 11 },
  ],
  cursor: 11,
})

const media = JSON.stringify({
  attachments: [
    {
      type: "image",
      id: "img_1",
      filename: "shot.png",
      mime: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      size: 3,
    },
  ],
})

// V1 只贴图不写字时正文是空 parts，图片单独落在媒体 store。
const imageOnly = JSON.stringify({ prompt: [], cursor: 0 })
const imageOnlyFiles = [
  { id: "img_1", filename: "shot.png", mime: "image/png", dataUrl: "data:image/png;base64,QUJD", size: 3 },
]
const mediaKey = (key: string) => `prompt:${v1Storage()}:${key}:images.v1`

function run(storage: Storage, files: Record<string, Record<string, string>>, projectID = "proj_1") {
  return importV1Drafts({
    store: rawStore(files),
    serverKey,
    storage,
    resolveProjectID: async () => projectID,
  })
}

test("V1 会话稿正文和图片迁到 V2 同位置", async () => {
  expect(composerFiles(JSON.parse(media))).toHaveLength(1)
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: prompt },
    "RedCode.media.dat": { [`prompt:${v1Storage()}:session:${sessionID}:prompt:images.v1`]: media },
  }
  const result = await run(storage, files)

  expect(promptText(JSON.parse(prompt))).toBe("先看一下 [src/app.ts] 再跑测试")
  expect(result).toEqual({ directories: 1, drafts: 1, conflicts: 0, skipped: 0 })
  expect(storage.getItem(readerDraftKey(serverKey, directory, sessionID))).toBe("先看一下 [src/app.ts] 再跑测试")
  const images = JSON.parse(storage.getItem(`${readerDraftKey(serverKey, directory, sessionID)}:files`) ?? "[]")
  expect(images).toEqual([
    { id: "img_1", filename: "shot.png", mime: "image/png", dataUrl: "data:image/png;base64,QUJD", size: 3 },
  ])
})

test("V1 纯图片稿迁到 V2 同位置（正文为空）", async () => {
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: imageOnly },
    "RedCode.media.dat": { [mediaKey(`session:${sessionID}:prompt`)]: media },
  }
  const result = await run(storage, files)

  const target = readerDraftKey(serverKey, directory, sessionID)
  expect(result).toEqual({ directories: 1, drafts: 1, conflicts: 0, skipped: 0 })
  expect(storage.getItem(target)).toBe("")
  expect(JSON.parse(storage.getItem(`${target}:files`) ?? "[]")).toEqual(imageOnlyFiles)
})

test("V1 只落了媒体键的纯图片稿也能迁", async () => {
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: {},
    "RedCode.media.dat": { [mediaKey(`session:${sessionID}:prompt`)]: media },
  }
  const result = await run(storage, files)

  const target = readerDraftKey(serverKey, directory, sessionID)
  expect(result.drafts).toBe(1)
  expect(JSON.parse(storage.getItem(`${target}:files`) ?? "[]")).toEqual(imageOnlyFiles)
})

test("V2 只有附件时不覆盖，旧稿进冲突槽", async () => {
  const storage = memoryStorage()
  const target = readerDraftKey(serverKey, directory, sessionID)
  const kept = [{ id: "img_v2", filename: "v2.png", mime: "image/png", dataUrl: "data:image/png;base64,VjI=", size: 3 }]
  storage.setItem(`${target}:files`, JSON.stringify(kept))
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: prompt },
    "RedCode.media.dat": { [mediaKey(`session:${sessionID}:prompt`)]: media },
  }
  const result = await run(storage, files)

  expect(result.conflicts).toBe(1)
  expect(storage.getItem(target)).toBeNull()
  expect(JSON.parse(storage.getItem(`${target}:files`) ?? "[]")).toEqual(kept)
  const imported = storage.getItem(
    `RedCode.gui-v2.imported.v1:${JSON.stringify([serverKey, pathKey(directory), sessionID])}`,
  )
  expect(JSON.parse(imported ?? "{}").files).toEqual(imageOnlyFiles)
})

test("V2 附件槽清空后的空数组不算有稿", async () => {
  const storage = memoryStorage()
  const target = readerDraftKey(serverKey, directory, sessionID)
  storage.setItem(`${target}:files`, "[]")
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: prompt },
  }
  const result = await run(storage, files)

  expect(result.drafts).toBe(1)
  expect(storage.getItem(target)).toBe("先看一下 [src/app.ts] 再跑测试")
})

test("V2 新建桶只有附件时同样不覆盖", async () => {
  const storage = memoryStorage()
  const bucket = newDraftKey(serverKey, "code", "proj_42", directory)
  storage.setItem(newDraftFilesKey(bucket), JSON.stringify(imageOnlyFiles))
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { "workspace:prompt": prompt },
  }
  const result = await run(storage, files, "proj_42")

  expect(result.conflicts).toBe(1)
  expect(storage.getItem(newDraftTextKey(bucket))).toBeNull()
  expect(JSON.parse(storage.getItem(newDraftFilesKey(bucket)) ?? "[]")).toEqual(imageOnlyFiles)
})

test("V1 新建稿迁到项目的新建草稿桶", async () => {
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { "workspace:prompt": prompt },
  }
  const result = await run(storage, files, "proj_42")

  expect(result.drafts).toBe(1)
  expect(storage.getItem(newDraftTextKey(newDraftKey(serverKey, "code", "proj_42", directory)))).toContain("再跑测试")
})

test("V2 已有稿不覆盖，旧稿单独保留且原存储不动", async () => {
  const storage = memoryStorage()
  const target = readerDraftKey(serverKey, directory, sessionID)
  storage.setItem(target, "V2 正在写的")
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: prompt },
  }
  const result = await run(storage, files)

  expect(result.conflicts).toBe(1)
  expect(storage.getItem(target)).toBe("V2 正在写的")
  expect(
    JSON.parse(
      storage.getItem(`RedCode.gui-v2.imported.v1:${JSON.stringify([serverKey, pathKey(directory), sessionID])}`) ??
        "{}",
    ).text,
  ).toContain("再跑测试")
  expect(files[v1Storage()][`session:${sessionID}:prompt`]).toBe(prompt)
})

test("二次运行不重复导入也不再读取旧图片", async () => {
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    "RedCode.media.dat": { [mediaKey(`session:${sessionID}:prompt`)]: media },
    [v1Storage()]: { [`session:${sessionID}:prompt`]: prompt },
  }
  const first: V1DraftImportResult = await run(storage, files)
  storage.setItem(readerDraftKey(serverKey, directory, sessionID), "改过的 V2 稿")
  const store = rawStore(files)
  const payloadReads: string[] = []
  const second = await importV1Drafts({
    storage,
    serverKey,
    resolveProjectID: async () => "project",
    store: {
      ...store,
      get: async (name, key) => {
        if (name === "RedCode.media.dat" || name === v1Storage()) payloadReads.push(key)
        return store.get(name, key)
      },
    },
  })
  expect(payloadReads).toEqual([])

  expect(first.drafts).toBe(1)
  expect(second).toEqual({ directories: 1, drafts: 0, conflicts: 0, skipped: 0 })
  expect(storage.getItem(readerDraftKey(serverKey, directory, sessionID))).toBe("改过的 V2 稿")
})

test("拿不到项目 ID 时保留原稿并跳过", async () => {
  const storage = memoryStorage()
  const files: Record<string, Record<string, string>> = {
    "RedCode.global.dat": { server: serverStore() },
    [v1Storage()]: { "workspace:prompt": prompt },
  }
  const result = await importV1Drafts({
    store: rawStore(files),
    serverKey,
    storage,
    resolveProjectID: async () => undefined,
  })

  expect(result).toEqual({ directories: 1, drafts: 0, conflicts: 0, skipped: 1 })
  expect(files[v1Storage()]["workspace:prompt"]).toBe(prompt)
})

test("web 存储按 storage:key 前缀读写", async () => {
  const storage = memoryStorage()
  storage.setItem("RedCode.workspace.a.dat:session:x:prompt", "body")
  const store = webV1Store(storage)

  expect(await store.keys("RedCode.workspace.a.dat")).toEqual(["session:x:prompt"])
  expect(await store.get("RedCode.workspace.a.dat", "session:x:prompt")).toBe("body")
})

test("损坏值与空正文跳过", () => {
  expect(promptText({ prompt: "nope" })).toBe("")
  expect(promptText({ prompt: [{ type: "file", path: "x" }] })).toBe("[x]")
  expect(composerFiles({ attachments: [{ type: "image", id: "a" }] })).toEqual([])
})
