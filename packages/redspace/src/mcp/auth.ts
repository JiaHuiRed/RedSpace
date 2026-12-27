import { credentialLock } from "@/auth/lock"
import { createKeyedLock } from "@/util/keyed-lock"
import path from "path"
import { serviceUse } from "@/effect/service-use"
import { Global } from "@redcode-ai/core/global"
import { Effect, Layer, Context, Option, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"

export const Tokens = Schema.Struct({
  accessToken: Schema.mutableKey(Schema.String),
  refreshToken: Schema.mutableKey(Schema.optional(Schema.String)),
  expiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  scope: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Tokens = Schema.Schema.Type<typeof Tokens>

export const ClientInfo = Schema.Struct({
  clientId: Schema.mutableKey(Schema.String),
  clientSecret: Schema.mutableKey(Schema.optional(Schema.String)),
  clientIdIssuedAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  clientSecretExpiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
})
export type ClientInfo = Schema.Schema.Type<typeof ClientInfo>

export const Entry = Schema.Struct({
  tokens: Schema.mutableKey(Schema.optional(Tokens)),
  clientInfo: Schema.mutableKey(Schema.optional(ClientInfo)),
  codeVerifier: Schema.mutableKey(Schema.optional(Schema.String)),
  oauthState: Schema.mutableKey(Schema.optional(Schema.String)),
  serverUrl: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Entry = Schema.Schema.Type<typeof Entry>

const decodeAuthData = Schema.decodeUnknownOption(Schema.Record(Schema.String, Entry))
type AuthData = Record<string, Entry>

const filepath = path.join(Global.Path.data, "mcp-auth.json")

// Every server shares this one file. Serialize its read-modify-write section,
// never the browser wait, discovery or token exchange.
const local = createKeyedLock<string>().withLock(filepath)
const disk = credentialLock(filepath)
const mutate = <A, E, R>(effect: Effect.Effect<A, E, R>) => local(disk(effect))

export interface Interface {
  readonly all: () => Effect.Effect<Record<string, Entry>>
  readonly get: (mcpName: string) => Effect.Effect<Entry | undefined>
  readonly getForUrl: (mcpName: string, serverUrl: string) => Effect.Effect<Entry | undefined>
  readonly set: (mcpName: string, entry: Entry, serverUrl?: string) => Effect.Effect<void>
  readonly remove: (mcpName: string) => Effect.Effect<void>
  readonly finishAttempt: (name: string, url: string, state: string) => Effect.Effect<boolean>
  readonly invalidate: (name: string, url: string, type: "all" | "client" | "tokens", state?: string) => Effect.Effect<void>
  readonly updateTokens: (mcpName: string, tokens: Tokens, serverUrl?: string, expectedState?: string) => Effect.Effect<void>
  readonly updateClientInfo: (mcpName: string, clientInfo: ClientInfo, serverUrl?: string, expectedState?: string) => Effect.Effect<void>
  readonly updateCodeVerifier: (mcpName: string, codeVerifier: string, serverUrl?: string, expectedState?: string) => Effect.Effect<void>
  readonly clearCodeVerifier: (mcpName: string, expectedState?: string) => Effect.Effect<void>
  readonly updateOAuthState: (mcpName: string, oauthState: string, serverUrl?: string) => Effect.Effect<void>
  readonly getOAuthState: (mcpName: string) => Effect.Effect<string | undefined>
  readonly clearOAuthState: (mcpName: string, expectedState?: string) => Effect.Effect<void>
  readonly isTokenExpired: (mcpName: string) => Effect.Effect<boolean | null>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/McpAuth") {}

export const use = serviceUse(Service)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service

    const all = Effect.fn("McpAuth.all")(function* () {
      return yield* fs.readJson(filepath).pipe(
        Effect.map((data): AuthData => Option.getOrElse(decodeAuthData(data), () => ({}) as AuthData) as AuthData),
        Effect.catch(() => Effect.succeed({} as AuthData)),
      )
    })

    const get = Effect.fn("McpAuth.get")(function* (mcpName: string) {
      const data = yield* all()
      return data[mcpName]
    })

    const getForUrl = Effect.fn("McpAuth.getForUrl")(function* (mcpName: string, serverUrl: string) {
      const entry = yield* get(mcpName)
      if (!entry) return undefined
      if (!entry.serverUrl) return undefined
      if (entry.serverUrl !== serverUrl) return undefined
      return entry
    })

    const stored = Effect.fn("McpAuth.stored")(function* () {
      const raw = yield* fs.readFileStringSafe(filepath).pipe(Effect.orDie)
      if (raw === undefined) return {} as AuthData
      const data = yield* Effect.try(() => decodeAuthData(JSON.parse(raw))).pipe(Effect.orDie)
      if (Option.isNone(data)) return yield* Effect.die(new Error("Invalid MCP credential file"))
      return data.value as AuthData
    })

    const set = Effect.fn("McpAuth.set")(function* (mcpName: string, entry: Entry, serverUrl?: string) {
      const data = yield* stored()
      const next = serverUrl ? { ...entry, serverUrl } : entry
      yield* fs.writeFileStringAtomic(filepath, JSON.stringify({ ...data, [mcpName]: next }, null, 2), 0o600)
        .pipe(Effect.orDie, Effect.uninterruptible)
    })

    const remove = Effect.fn("McpAuth.remove")(function* (mcpName: string) {
      const data = yield* stored()
      delete data[mcpName]
      yield* fs.writeFileStringAtomic(filepath, JSON.stringify(data, null, 2), 0o600)
        .pipe(Effect.orDie, Effect.uninterruptible)
    })

    const finishAttempt = Effect.fn("McpAuth.finishAttempt")(function* (name: string, url: string, state: string) {
      const entry = yield* getForUrl(name, url)
      if (!entry || entry.oauthState !== state) return false
      delete entry.oauthState
      delete entry.codeVerifier
      yield* set(name, entry)
      return true
    }, mutate)

    // A failed exchange can complete after another login. Check ownership in
    // the same critical section as deletion, including for a full reset.
    const invalidate = Effect.fn("McpAuth.invalidate")(function* (
      name: string, url: string, type: "all" | "client" | "tokens", state?: string,
    ) {
      const entry = yield* getForUrl(name, url)
      if (!entry || entry.oauthState !== state) return
      if (type === "all" && !state) return yield* remove(name)
      if (type !== "client") delete entry.tokens
      if (type !== "tokens") delete entry.clientInfo
      yield* set(name, entry)
    }, mutate)

    const updateField = <K extends keyof Entry>(field: K, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string, value: NonNullable<Entry[K]>, serverUrl?: string, expectedState?: string) {
        const previous = yield* get(mcpName)
        const entry = (serverUrl && previous?.serverUrl !== serverUrl ? undefined : previous) ?? {}
        if (expectedState && entry.oauthState !== expectedState) return yield* Effect.die(new Error("OAuth attempt expired"))
        entry[field] = value
        yield* set(mcpName, entry, serverUrl)
      }, mutate)

    const clearField = (field: keyof Entry, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string, expectedState?: string) {
        const entry = yield* get(mcpName)
        if (entry && (!expectedState || entry.oauthState === expectedState)) {
          delete entry[field]
          yield* set(mcpName, entry)
        }
      }, mutate)

    const updateTokens = updateField("tokens", "updateTokens")
    const updateClientInfo = updateField("clientInfo", "updateClientInfo")
    const updateCodeVerifier = updateField("codeVerifier", "updateCodeVerifier")
    const updateOAuthState = updateField("oauthState", "updateOAuthState")
    const clearCodeVerifier = clearField("codeVerifier", "clearCodeVerifier")
    const clearOAuthState = clearField("oauthState", "clearOAuthState")

    const getOAuthState = Effect.fn("McpAuth.getOAuthState")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      return entry?.oauthState
    })

    const isTokenExpired = Effect.fn("McpAuth.isTokenExpired")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      if (!entry?.tokens) return null
      if (!entry.tokens.expiresAt) return false
      return entry.tokens.expiresAt < Date.now() / 1000
    })

    return Service.of({
      all,
      get,
      getForUrl,
      finishAttempt,
      invalidate,
      set: (...args) => mutate(set(...args)),
      remove: name => mutate(remove(name)),
      updateTokens,
      updateClientInfo,
      updateCodeVerifier,
      clearCodeVerifier,
      updateOAuthState,
      getOAuthState,
      clearOAuthState,
      isTokenExpired,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer))

export * as McpAuth from "./auth"
