import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { credentialLock } from "./lock"
import path from "path"
import { Effect, Layer, Option, Record, Result, Schema, Context, Semaphore } from "effect"
import { advanceAuth } from "./revision"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import { Global } from "@redcode-ai/core/global"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import * as Log from "@redcode-ai/core/util/log"

const log = Log.create({ service: "auth" })

export const OAUTH_DUMMY_KEY = "redcode-oauth-dummy-key"

const file = path.join(Global.Path.data, "auth.json")

const fail = (message: string) => (cause: unknown) => new AuthError({ message, cause })

/**
 * 261015 Red 解析 REDCODE_AUTH_CONTENT 覆盖值（审计 A07）。
 *
 * 返回 undefined 表示「这份覆盖值不可用」，调用方据此回落到磁盘凭据。
 * 放在 Effect 外的普通 helper 里有两层原因：① 本包明文禁止在 Effect.gen 内写 try/catch；
 * ② all() 的契约是 `Record<string, Info>`，把解析留在 Effect 管道外才保得住那个推断类型
 * （塞进管道会让成功类型塌成别的联合，连带打崩 set/remove 里的索引访问）。
 *
 * 导出只为让测试直接驱动（纯函数、参数化，不动进程环境）——与文件路径共用同一个 Info 解码。
 */
export function parseEnvAuthContent(content: string): Record<string, Info> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    // 261015 Red 语法错必须响：静默吞掉会让「设了 REDCODE_AUTH_CONTENT 却没生效」查不出来
    // （AGENTS.md：误配置要响）。
    log.warn("REDCODE_AUTH_CONTENT is not valid JSON, falling back to stored credentials")
    return undefined
  }
  // 261015 Red 合法 JSON ≠ 合法凭据：顶层必须是普通对象、每项必须解得出 Oauth/Api/WellKnown。
  // 此前直接 `as Record<string, Info>`，于是 `null` / `[]` / `0` / `{"openai":1}` 都被冒充成凭据
  // 返回 —— `null` 那种还会让调用方的 `(...)[providerID]` 当场抛。任一项不合法就整体忽略这次覆盖
  // （凭据不做半套应用），warn 只报键名：值里可能有密钥。
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    log.warn("REDCODE_AUTH_CONTENT rejected: expected a provider→credential object", { keys: authKeys(parsed) })
    return undefined
  }
  const decoded = decodeAuthRecord(parsed)
  if (Option.isSome(decoded)) return decoded.value
  log.warn("REDCODE_AUTH_CONTENT rejected: provider entries must be valid credentials", { keys: authKeys(parsed) })
  return undefined
}

/** warn 用的安全投影：只取顶层键名，不含任何值。 */
function authKeys(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return []
  return Object.keys(value).slice(0, 10)
}

export class Oauth extends Schema.Class<Oauth>("OAuth")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
  accountId: Schema.optional(Schema.String),
  enterpriseUrl: Schema.optional(Schema.String),
}) {}

export class Api extends Schema.Class<Api>("ApiAuth")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export class WellKnown extends Schema.Class<WellKnown>("WellKnownAuth")({
  type: Schema.Literal("wellknown"),
  key: Schema.String,
  token: Schema.String,
}) {}

export const Info = Schema.Union([Oauth, Api, WellKnown]).annotate({ discriminator: "type", identifier: "Auth" })
export type Info = Schema.Schema.Type<typeof Info>

// 261015 Red 环境覆盖值与磁盘 auth.json 用**同一个**解码口径：值是 Schema 类实例，与文件路径
// (`decode(value)`) 产出的形状一致，set() 写回磁盘时序列化行为也一致。
const decodeAuthRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Info))

export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

// All workspaces and service layers in this process share one auth.json.
// Serialize the read/check/replace, never the upstream OAuth request.
const writes = Semaphore.makeUnsafe(1)
const disk = credentialLock(file)
let stamp: string | undefined
let known: Map<string, string> | undefined

// Compare only in process. Never persist, log or export credential fingerprints.
function observe(data: Record<string, unknown>, ownWrite?: string) {
  const next = new Map(Object.entries(data).map(([key, value]) =>
    [key, createHash("sha256").update(JSON.stringify(value)).digest("hex")] as const))
  if (known) {
    for (const id of new Set([...known.keys(), ...next.keys()])) {
      if (id !== ownWrite && known.get(id) !== next.get(id)) advanceAuth(id)
    }
  }
  known = next
}

async function diskStamp() {
  const info = await stat(file, { bigint: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  return info ? [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size].join("/") : "missing"
}

// Workspace workers receive an environment snapshot. Rotate in memory for the
// life of that exact override, without mutating inherited env or local auth.json.
let injectedSource: string | undefined
const rotations = new Map<string, Info>()

function injectedCredentials() {
  const content = process.env.REDCODE_AUTH_CONTENT
  if (content !== injectedSource) {
    rotations.clear()
    injectedSource = undefined
  }
  if (!content) return
  const records = parseEnvAuthContent(content)
  if (!records) return
  for (const [id, info] of rotations) records[id] = structuredClone(info)
  return records
}

export type WriteCondition = {
  current: (stored: Info | undefined) => boolean
  rotation?: boolean
}

export interface Interface {
  readonly sync?: () => Effect.Effect<void, AuthError>
  readonly get: (providerID: string) => Effect.Effect<Info | undefined, AuthError>
  readonly all: () => Effect.Effect<Record<string, Info>, AuthError>
  readonly set: (key: string, info: Info, condition?: WriteCondition) => Effect.Effect<void, AuthError>
  readonly remove: (key: string) => Effect.Effect<void, AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Auth") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fsys = yield* AppFileSystem.Service
    const decode = Schema.decodeUnknownOption(Info)

    const read = Effect.fn("Auth.read")(function* (current: string) {
      const data = current === "missing" ? {} : yield* fsys.readJson(file).pipe(Effect.orElseSucceed(() => undefined))
      const valid = data && typeof data === "object" && !Array.isArray(data)
      const records = valid ? data as Record<string, unknown> : {}
      observe(records)
      // A transient read failure is not a durable credential change. Retry on the next lookup.
      stamp = valid ? current : undefined
      return Record.filterMap(records, (value) => Result.fromOption(decode(value), () => undefined))
    })
    const version = Effect.tryPromise({ try: diskStamp, catch: fail("Cannot inspect auth data") })
    const sync = Effect.fn("Auth.sync")(function* () {
      if (!known || injectedCredentials()) return
      const current = yield* version
      if (stamp !== current) yield* read(current)
    }, writes.withPermits(1))
    const all = Effect.fn("Auth.all")(function* () {
      const fromEnv = injectedCredentials()
      if (fromEnv) return fromEnv
      return yield* read(yield* version)
    }, writes.withPermits(1))

    const get = Effect.fn("Auth.get")(function* (providerID: string) {
      return (yield* all())[providerID]
    })

    const update = (key: string, info?: Info, condition?: WriteCondition) =>
      writes.withPermits(1)(Effect.gen(function* () {
        const norm = key.replace(/\/+$/, "")
        // A refresh can return another account. Persist the new token, but revoke
        // the old login's in-flight requests and recording routes in that case.
        const rotation = (previous: Info | undefined) => condition?.rotation && previous?.type === "oauth" &&
          info?.type === "oauth" && (!previous.accountId || previous.accountId === info.accountId)
        if (condition?.rotation && info) {
          const injected = injectedCredentials()
          if (injected) {
            if (!condition.current(injected[norm])) {
              return yield* new AuthError({ message: "Authentication changed during this request" })
            }
            injectedSource = process.env.REDCODE_AUTH_CONTENT
            rotations.set(norm, structuredClone(info))
            advanceAuth(norm, rotation(injected[norm]))
            return
          }
        }
        return yield* disk(Effect.gen(function* () {
          // Never merge a process-only environment override into the on-disk file.
          const raw = yield* fsys.readFileStringSafe(file).pipe(Effect.mapError(fail("Failed to read auth data")))
          const data = raw === undefined ? {} : yield* Effect.try({
            try: () => {
              const value = JSON.parse(raw)
              if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid auth data")
              return value as Record<string, unknown>
            },
            catch: () => new AuthError({ message: "Failed to parse auth data" }),
          })
          observe(data)
          const previous = condition && Option.getOrUndefined(decode(data[norm]))
          if (condition && !condition.current(previous)) {
            return yield* new AuthError({ message: "Authentication changed during this request" })
          }
          delete data[key]
          delete data[norm]
          delete data[norm + "/"]
          const next = info ? { ...data, [norm]: info } : data
          yield* fsys.writeFileStringAtomic(file, JSON.stringify(next, null, 2), 0o600).pipe(
            Effect.mapError(fail("Failed to write auth data")),
            Effect.tap(() => Effect.sync(() => {
              observe(next, norm)
              stamp = undefined
              advanceAuth(norm, rotation(previous))
            })),
            Effect.uninterruptible,
          )
        }))
      }))

    const set = Effect.fn("Auth.set")(function* (key: string, info: Info, condition?: WriteCondition) {
      yield* update(key, info, condition)
    })
    const remove = Effect.fn("Auth.remove")(function* (key: string) {
      yield* update(key)
    })

    return Service.of({ get, all, set, remove, sync })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer))

export * as Auth from "."
