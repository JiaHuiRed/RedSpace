import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ceiling, localPolicy, parsePolicy } from "../../src/computer-use/policy"

const exe = "C:\\Apps\\Notes.exe"
const aumid = "Example.Notes_Family!Notes"
const sha256 = "a".repeat(64)
const signal = new AbortController().signal

test("a local application ceiling only accepts stable identities, most restrictive match wins", async () => {
  const rules = [
    { aumid, cap: "redmind" },
    { exe, sha256, cap: "plan" },
  ]
  const read = (extra: object[] = []) => parsePolicy(JSON.stringify({ fallback: "deny", rules: [...rules, ...extra] }))
  const digest = async () => sha256
  expect(await ceiling(read(), { exe, aumid }, signal, digest)).toBe("plan")
  expect(await ceiling(read(), { exe: exe.toUpperCase(), aumid: "" }, signal, digest)).toBe("plan")
  expect(await ceiling(read(), { exe: "C:\\Other\\Notes.exe", aumid: "" }, signal, digest)).toBe("deny")
  expect(await ceiling(read(), { exe, aumid }, signal, async () => "b".repeat(64))).toBe("deny")
  expect(await ceiling(read([{ exe, cap: "deny" }]), { exe, aumid }, signal, digest)).toBe("deny")
  expect(await ceiling(read(), { exe: "C:\\Windows\\Notes.exe", aumid }, signal, digest)).toBe("redmind")
  for (const rule of [{ exe }, { exe: "Notes.exe", sha256 }, { exe, sha256: "*" }, { aumid: "*" }, { title: "Notes" }])
    expect(() => read([{ cap: "auto", ...rule }])).toThrow()
})

test("policy creation, replacement or removal invalidates an existing selection", () => {
  const dir = mkdtempSync(join(tmpdir(), "cua-policy-"))
  const file = join(dir, "policy.json")
  try {
    const earlier = localPolicy(file)
    expect(earlier.policy).toBeUndefined()
    writeFileSync(file, '\uFEFF{"fallback":"plan","rules":[]}')
    expect(() => earlier.check()).toThrow("重新授权")
    const current = localPolicy(file)
    expect(current.policy?.fallback).toBe("plan")
    current.check()
    for (const data of ['{"fallback":"auto","rules":[],"grant":true}', "bad", "x".repeat(16_385)]) {
      writeFileSync(file, data)
      expect(() => current.check()).toThrow()
      expect(() => localPolicy(file)).toThrow("策略无效")
    }
    rmSync(file)
    expect(() => current.check()).toThrow("重新授权")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
