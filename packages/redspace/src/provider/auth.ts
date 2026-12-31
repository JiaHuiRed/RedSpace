import type { AuthOAuthResult, Hooks } from "@redcode-ai/plugin"
import { serviceUse } from "@/effect/service-use"
import { Auth } from "@/auth"
import { authRevision } from "@/auth/revision"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { optionalOmitUndefined } from "@redcode-ai/core/schema"
import { Plugin } from "../plugin"
import { ProviderID } from "./schema"
import { Array as Arr, Effect, Layer, Record, Result, Context, Schema } from "effect"

const When = Schema.Struct({
  key: Schema.String,
  op: Schema.Literals(["eq", "neq"]),
  value: Schema.String,
})

const TextPrompt = Schema.Struct({
  type: Schema.Literal("text"),
  key: Schema.String,
  message: Schema.String,
  placeholder: optionalOmitUndefined(Schema.String),
  when: optionalOmitUndefined(When),
})

const SelectOption = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  hint: optionalOmitUndefined(Schema.String),
})

const SelectPrompt = Schema.Struct({
  type: Schema.Literal("select"),
  key: Schema.String,
  message: Schema.String,
  options: Schema.Array(SelectOption),
  when: optionalOmitUndefined(When),
})

const Prompt = Schema.Union([TextPrompt, SelectPrompt])

export class Method extends Schema.Class<Method>("ProviderAuthMethod")({
  type: Schema.Literals(["oauth", "api"]),
  label: Schema.String,
  prompts: optionalOmitUndefined(Schema.Array(Prompt)),
}) {}

export const Methods = Schema.Record(Schema.String, Schema.Array(Method))
export type Methods = typeof Methods.Type

export class Authorization extends Schema.Class<Authorization>("ProviderAuthAuthorization")({
  url: Schema.String,
  method: Schema.Literals(["auto", "code"]),
  instructions: Schema.String,
}) {}

export const AuthorizeInput = Schema.Struct({
  method: Schema.Finite.annotate({ description: "Auth method index" }),
  inputs: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({ description: "Prompt inputs" }),
})
export type AuthorizeInput = Schema.Schema.Type<typeof AuthorizeInput>

export const CallbackInput = Schema.Struct({
  method: Schema.Finite.annotate({ description: "Auth method index" }),
  code: Schema.optional(Schema.String).annotate({ description: "OAuth authorization code" }),
})
export type CallbackInput = Schema.Schema.Type<typeof CallbackInput>

export class OauthMissing extends Schema.TaggedError<OauthMissing>()("ProviderAuthOauthMissing", {
  providerID: ProviderID,
}) {}

export class OauthCodeMissing extends Schema.TaggedError<OauthCodeMissing>()("ProviderAuthOauthCodeMissing", {
  providerID: ProviderID,
}) {}

export class OauthCallbackFailed extends Schema.TaggedError<OauthCallbackFailed>()(
  "ProviderAuthOauthCallbackFailed",
  {},
) {}

export class ValidationFailed extends Schema.TaggedError<ValidationFailed>()("ProviderAuthValidationFailed", {
  field: Schema.String,
  message: Schema.String,
}) {}

export type Error = Auth.AuthError | OauthMissing | OauthCodeMissing | OauthCallbackFailed | ValidationFailed

type Hook = NonNullable<Hooks["auth"]>

export interface Interface {
  readonly methods: () => Effect.Effect<Methods>
  readonly authorize: (
    input: {
      providerID: ProviderID
    } & AuthorizeInput,
  ) => Effect.Effect<Authorization | undefined, Error>
  readonly callback: (input: { providerID: ProviderID } & CallbackInput) => Effect.Effect<void, Error>
}

interface State {
  hooks: Record<ProviderID, Hook>
  pending: Map<ProviderID, Attempt>
}

interface Attempt {
  method: number
  revision: number
  result?: AuthOAuthResult
  claimed?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@redcode/ProviderAuth") {}

export const use = serviceUse(Service)

export const layer: Layer.Layer<Service, never, Auth.Service | Plugin.Service | Config.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const auth = yield* Auth.Service
    const plugin = yield* Plugin.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("ProviderAuth.state")(function* () {
        const plugins = yield* plugin.list()
        const pending = new Map<ProviderID, Attempt>()
        yield* Effect.addFinalizer(() => Effect.sync(() => pending.clear()))
        return {
          hooks: Record.fromEntries(
            Arr.filterMap(plugins, (x) =>
              x.auth?.provider !== undefined
                ? Result.succeed([ProviderID.make(x.auth.provider), x.auth] as const)
                : Result.failVoid,
            ),
          ),
          pending,
        }
      }),
    )

    yield* Config.refreshOn(config, ["plugin"], state)

    const decode = Schema.decodeUnknownSync(Methods)
    const methods = Effect.fn("ProviderAuth.methods")(function* () {
      const hooks = (yield* InstanceState.get(state)).hooks
      return decode(
        Record.map(hooks, (item) =>
          item.methods.map((method) => ({
            type: method.type,
            label: method.label,
            ...(method.prompts && {
              prompts: method.prompts.map((prompt) => {
                if (prompt.type === "select") {
                  return {
                    type: "select" as const,
                    key: prompt.key,
                    message: prompt.message,
                    options: prompt.options,
                    ...(prompt.when && { when: prompt.when }),
                  }
                }
                return {
                  type: "text" as const,
                  key: prompt.key,
                  message: prompt.message,
                  ...(prompt.placeholder && { placeholder: prompt.placeholder }),
                  ...(prompt.when && { when: prompt.when }),
                }
              }),
            }),
          })),
        ),
      )
    })

    const authorize = Effect.fn("ProviderAuth.authorize")(function* (
      input: { providerID: ProviderID } & AuthorizeInput,
    ) {
      const { hooks, pending } = yield* InstanceState.get(state)
      const method = hooks[input.providerID].methods[input.method]
      if (method.type !== "oauth") return

      if (method.prompts && input.inputs) {
        for (const prompt of method.prompts) {
          if (prompt.type === "text" && prompt.validate && input.inputs[prompt.key] !== undefined) {
            const error = prompt.validate(input.inputs[prompt.key])
            if (error) return yield* new ValidationFailed({ field: prompt.key, message: error })
          }
        }
      }

      yield* auth.get(input.providerID).pipe(Effect.orDie)
      // Reserve the slot before opening the browser. An older authorize()
      // may finish after a newer one, even for the same method.
      const attempt: Attempt = { method: input.method, revision: authRevision(input.providerID) }
      pending.set(input.providerID, attempt)
      const result = yield* Effect.promise(() => method.authorize(input.inputs)).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          if (pending.get(input.providerID) === attempt &&
              (exit._tag === "Failure" || attempt.revision !== authRevision(input.providerID))) {
            pending.delete(input.providerID)
          }
        })),
      )
      if (pending.get(input.providerID) !== attempt) return yield* new OauthMissing({ providerID: input.providerID })
      attempt.result = result
      return {
        url: result.url,
        method: result.method,
        instructions: result.instructions,
      }
    })

    const callback = Effect.fn("ProviderAuth.callback")(function* (input: { providerID: ProviderID } & CallbackInput) {
      const pending = (yield* InstanceState.get(state)).pending
      const id = input.providerID
      const attempt = pending.get(id)
      const match = attempt?.result
      if (!attempt || !match || attempt.claimed || attempt.method !== input.method || attempt.revision !== authRevision(id))
        return yield* new OauthMissing({ providerID: id })
      if (match.method === "code" && !input.code) return yield* new OauthCodeMissing({ providerID: id })
      attempt.claimed = true
      const current = () => pending.get(id) === attempt && attempt.revision === authRevision(id)
      return yield* Effect.gen(function* () {
        const result = yield* Effect.promise(() =>
          match.method === "code" ? match.callback(input.code!) : match.callback(),
        )
        if (!current()) return yield* new OauthMissing({ providerID: id })
        if (!result || result.type !== "success") return yield* new OauthCallbackFailed({})
        if ("key" in result) {
          return yield* auth.set(id, {
            type: "api",
            key: result.key,
            ...(result.metadata ? { metadata: result.metadata } : {}),
          }, { current })
        }
        const { type: _, provider: __, refresh, access, expires, ...extra } = result
        yield* auth.set(id, { type: "oauth", access, refresh, expires, ...extra }, { current })
      }).pipe(Effect.ensuring(Effect.sync(() => {
        if (pending.get(id) === attempt) pending.delete(id)
      })))
    })

    return Service.of({ methods, authorize, callback })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(Layer.provide(Auth.defaultLayer), Layer.provide(Plugin.defaultLayer), Layer.provide(Config.defaultLayer)),
)

export * as ProviderAuth from "./auth"
