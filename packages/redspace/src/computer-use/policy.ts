import type { ComputerMode } from "@redcode-ai/core/computer-use"
import { createHash } from "node:crypto"
import { createReadStream, readFileSync, lstatSync } from "node:fs"
import { userInfo } from "node:os"
import { win32 } from "node:path"

// A ceiling, not a grant. No workspace config, executable basename, title, or
// model-supplied identifier can opt an app in. Desktop binaries can be pinned
// more narrowly than a publisher: exact path plus SHA-256 of the signed build.
type Cap = "deny" | ComputerMode
type Rule = { cap: Cap; aumid?: string; exe?: string; sha256?: string }
type Policy = { fallback: Cap; rules: Rule[] }
type Identity = { exe: string; aumid: string }
const caps: Cap[] = ["deny", "plan", "redmind", "auto"]
const invalid = "电脑操作应用策略无效，请检查本机 computer-use.policy.json。"

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  )
}

function path(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z]:\\[^:*?"<>|\p{Cc}]+\.exe$/iu.test(value) &&
    value.length <= 1024 &&
    value === win32.normalize(value)
  )
}

export function parsePolicy(input: string): Policy {
  const value: unknown = JSON.parse(input)
  if (
    !exact(value, ["fallback", "rules"]) ||
    !caps.includes(value.fallback as Cap) ||
    !Array.isArray(value.rules) ||
    value.rules.length > 128
  )
    throw new Error(invalid)
  for (const rule of value.rules) {
    if (!exact(rule, ["cap", "aumid", "exe", "sha256"]) || !caps.includes(rule.cap as Cap)) throw new Error(invalid)
    if (
      rule.aumid !== undefined &&
      (typeof rule.aumid !== "string" || !/^[a-z0-9_.-]+![a-z0-9_.-]+$/i.test(rule.aumid) || rule.aumid.length > 256)
    )
      throw new Error(invalid)
    if (rule.exe === undefined && rule.aumid === undefined) throw new Error(invalid)
    if (rule.exe !== undefined && !path(rule.exe)) throw new Error(invalid)
    if (
      rule.sha256 !== undefined &&
      (!rule.exe || typeof rule.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(rule.sha256))
    )
      throw new Error(invalid)
    // A path by itself may block access; it must never lift a restriction.
    if (rule.cap !== "deny" && rule.exe && !rule.sha256) throw new Error(invalid)
  }
  return value as Policy
}

async function digest(exe: string, signal: AbortSignal) {
  const hash = createHash("sha256")
  for await (const part of createReadStream(exe, { signal })) hash.update(part)
  return hash.digest("hex")
}

export async function ceiling(policy: Policy, identity: Identity, signal: AbortSignal, hash = digest): Promise<Cap> {
  if (!path(identity.exe)) return "deny"
  let sha: string | undefined
  let cap: Cap | undefined
  for (const rule of policy.rules) {
    if (rule.exe && rule.exe.toLowerCase() !== identity.exe.toLowerCase()) continue
    if (rule.aumid && rule.aumid !== identity.aumid) continue
    if (rule.sha256) {
      sha ??= await hash(identity.exe, signal).catch(() => "")
      if (!sha || sha !== rule.sha256.toLowerCase()) return "deny"
    }
    if (!cap || caps.indexOf(rule.cap) < caps.indexOf(cap)) cap = rule.cap
    if (cap === "deny") break
  }
  return cap ?? policy.fallback
}

export function localPolicy(
  file = win32.join(userInfo().homedir, "AppData", "Local", "RedSpace", "computer-use.policy.json"),
) {
  function read() {
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat) return
      if (!stat.isFile() || stat.size > 16384) throw new Error()
      return readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    } catch {
      throw new Error(invalid)
    }
  }
  const source = read()
  let policy: Policy | undefined
  try {
    if (source !== undefined) policy = parsePolicy(source)
  } catch {
    throw new Error(invalid)
  }
  return {
    policy,
    check() {
      if (source !== read()) throw new Error("电脑操作应用策略已改变，请重新授权。")
    },
  }
}
