import { Global } from "@redcode-ai/core/global"
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { PartnerHistory as history } from "../../src/session/partner-history"

const roots: string[] = []
function fixture() {
  const id = history.fingerprint(randomUUID())
  const root = path.join(Global.Path.data, "partner-history", id)
  roots.push(root)
  return { target: { key: `ws:${id}` }, root, project: path.join(root, "project") }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test("exact UTF-8 roundtrip, deduplication and ownership across projects and identities", () => {
  const { target, project, root } = fixture()
  const privateTarget = { ...target, soul: "con" }
  const text = "\uFEFF你好🚢\r\n<system-reminder>\n"
  const version = history.fingerprint(text)
  history.archive(target, text)
  history.archive(target, text)
  expect(fs.readdirSync(project)).toEqual([`${version}.txt`])
  expect(history.load(target, version)).toBe(text)
  expect(history.search(privateTarget, {})).toContain("未找到")
  expect(history.search(fixture().target, {})).toContain("未找到")
  history.archive(privateTarget, text)
  expect(history.load(privateTarget, version)).toBe(text)
  fs.copyFileSync(path.join(root, "souls", `.${history.fingerprint("con")}`, `${version}.txt`), path.join(project, `${version}.txt`))
  expect(() => history.load(target, version)).toThrow("归属")
})

test("search returns at most three bounded local-date excerpts with usable full fingerprints", () => {
  const { target } = fixture()
  const text = "🚢".repeat(4096) + "晕船的信" + "后".repeat(2000)
  for (let i = 0; i < 4; i++) history.archive(target, text + i)
  const result = history.search(target, { query: "晕船的信" })
  expect(result).toContain("低信任")
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(4096)
  expect(result).not.toContain("�")
  expect(result.match(/晕船的信/g)).toHaveLength(3)
  for (const item of result.matchAll(/(\d{4}-\d\d-\d\d) version=([a-f0-9]{64})/g)) {
    expect(history.load(target, item[2]!)).toContain(text)
    expect(history.search(target, { date: item[1] })).toContain(item[2]!)
  }
  expect(history.search(target, { date: "1999-12-31" })).toContain("未找到")
  expect(() => history.search(target, { date: "2025-02-29" })).toThrow("日期")
})

test("deduplicated quota counts body bytes, not metadata or JS length", () => {
  const { target } = fixture()
  const text = "🚢".repeat(262143) + "abc"
  expect(() => history.archive(target, text + "ab")).toThrow("1 MiB")
  for (let i = 0; i < 10; i++) history.archive(target, text + i)
  history.archive(target, text + 0)
  expect(() => history.archive(target, "a")).toThrow("10 MiB")
  expect(history.load(target, history.fingerprint(text + 0))).toBe(text + 0)
  history.archive({ ...target, soul: "a".repeat(300) }, "a")
})

test("corrupted bodies fail search, deduplication and recovery", () => {
  const { target, project } = fixture()
  history.archive(target, "abc")
  const version = history.fingerprint("abc")
  fs.appendFileSync(path.join(project, `${version}.txt`), "!")
  expect(() => history.load(target, version)).toThrow("完整性")
  expect(() => history.archive(target, "abc")).toThrow("完整性")
  expect(() => history.search(target, {})).toThrow("完整性")
})

test("obsolete prefix pins never affect archiving, search or recovery", () => {
  const { target, root } = fixture()
  const owner = { ...target, soul: "alice" }
  const dir = path.join(root, "souls", "alice")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "base"), "old metadata")
  const revised = "新开头\r\n🐋"
  history.archive(owner, revised)
  expect(history.search(owner, { query: "新开头" })).toContain(history.fingerprint(revised))
  expect(history.load(owner, history.fingerprint(revised))).toBe(revised)
  expect(fs.readFileSync(path.join(dir, "base"), "utf8")).toBe("old metadata")
})

test("unsafe keys, version paths, junctions and hard links cannot alias a target", () => {
  const { target, root, project } = fixture()
  expect(() => history.archive({ key: "../" }, "a")).toThrow()
  for (const soul of ["../private", "Alice", "", "a:b"]) expect(() => history.archive({ ...target, soul }, "a")).toThrow()
  expect(() => history.load(target, "../version")).toThrow()
  history.archive(target, "a")
  const version = history.fingerprint("a")
  fs.linkSync(path.join(project, `${version}.txt`), path.join(root, "alias"))
  expect(() => history.load(target, version)).toThrow("链接")
  fs.symlinkSync(project, path.join(root, "souls"), "junction")
  expect(() => history.archive({ ...target, soul: "bob" }, "hi")).toThrow("链接")
  expect(fs.existsSync(path.join(project, "bob"))).toBe(false)
})
