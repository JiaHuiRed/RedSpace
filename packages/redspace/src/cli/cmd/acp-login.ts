import { Auth } from "../../auth"
import { CliError } from "../effect-cmd"
import { UI } from "../ui"
import * as Prompt from "../effect/prompt"
import { ModelsDev } from "@redcode-ai/core/models-dev"

import { map, pipe, sortBy, values } from "remeda"
import { Config } from "@/config/config"
import { Plugin } from "../../plugin"
import type { Hooks } from "@redcode-ai/plugin"
import { errorMessage } from "@/util/error"
import { Effect, Option } from "effect"

type PluginAuth = NonNullable<Hooks["auth"]>

const promptValue = <Value>(value: Option.Option<Value>) => {
  if (Option.isNone(value)) return Effect.die(new UI.CancelledError())
  return Effect.succeed(value.value)
}

const put = Effect.fn("Cli.acp.put")(function* (key: string, info: Auth.Info) {
  const auth = yield* Auth.Service
  yield* Effect.orDie(auth.set(key, info))
})

const cliTry = <Value>(message: string, fn: () => PromiseLike<Value>) =>
  Effect.tryPromise({
    try: fn,
    catch: (error) => new CliError({ message: message + errorMessage(error) }),
  })

const handlePluginAuth = Effect.fn("Cli.acp.pluginAuth")(function* (plugin: { auth: PluginAuth }, provider: string) {
  const index =
    plugin.auth.methods.length <= 1
      ? 0
      : yield* promptValue(
          yield* Prompt.select({
            message: "Login method",
            options: plugin.auth.methods.map((x, index) => ({ label: x.label, value: index })),
          }),
        )
  const method = plugin.auth.methods[index]

  yield* Effect.sleep("10 millis")
  const inputs: Record<string, string> = {}
  if (method.prompts) {
    for (const prompt of method.prompts) {
      if (prompt.when) {
        const value = inputs[prompt.when.key]
        if (value === undefined) continue
        const matches = prompt.when.op === "eq" ? value === prompt.when.value : value !== prompt.when.value
        if (!matches) continue
      }
      if (prompt.condition && !prompt.condition(inputs)) continue
      if (prompt.type === "select") {
        const value = yield* Prompt.select({
          message: prompt.message,
          options: prompt.options,
        })
        inputs[prompt.key] = yield* promptValue(value)
        continue
      }
      const value = yield* Prompt.text({
        message: prompt.message,
        placeholder: prompt.placeholder,
        validate: prompt.validate ? (v) => prompt.validate!(v ?? "") : undefined,
      })
      inputs[prompt.key] = yield* promptValue(value)
    }
  }

  if (method.type === "oauth") {
    const authorize = yield* cliTry("Failed to authorize: ", () => method.authorize(inputs))

    if (authorize.url) {
      yield* Prompt.log.info("Go to: " + authorize.url)
    }

    if (authorize.method === "auto") {
      if (authorize.instructions) {
        yield* Prompt.log.info(authorize.instructions)
      }
      const spinner = Prompt.spinner()
      yield* spinner.start("Waiting for authorization...")
      const result = yield* cliTry("Failed to authorize: ", () => authorize.callback())
      if (result.type === "failed") {
        yield* spinner.stop("Failed to authorize", 1)
      }
      if (result.type === "success") {
        const saveProvider = result.provider ?? provider
        if ("refresh" in result) {
          const { type: _, provider: __, refresh, access, expires, ...extraFields } = result
          yield* put(saveProvider, {
            type: "oauth",
            refresh,
            access,
            expires,
            ...extraFields,
          })
        }
        if ("key" in result) {
          yield* put(saveProvider, {
            type: "api",
            key: result.key,
            ...(result.metadata ? { metadata: result.metadata } : {}),
          })
        }
        yield* spinner.stop("Login successful")
      }
    }

    if (authorize.method === "code") {
      const code = yield* Prompt.text({
        message: "Paste the authorization code here: ",
        validate: (x) => (x && x.length > 0 ? undefined : "Required"),
      })
      const authorizationCode = yield* promptValue(code)
      const result = yield* cliTry("Failed to authorize: ", () => authorize.callback(authorizationCode))
      if (result.type === "failed") {
        yield* Prompt.log.error("Failed to authorize")
      }
      if (result.type === "success") {
        const saveProvider = result.provider ?? provider
        if ("refresh" in result) {
          const { type: _, provider: __, refresh, access, expires, ...extraFields } = result
          yield* put(saveProvider, {
            type: "oauth",
            refresh,
            access,
            expires,
            ...extraFields,
          })
        }
        if ("key" in result) {
          yield* put(saveProvider, {
            type: "api",
            key: result.key,
            ...(result.metadata ? { metadata: result.metadata } : {}),
          })
        }
        yield* Prompt.log.success("Login successful")
      }
    }

    yield* Prompt.outro("Done")
    return true
  }

  if (method.type === "api") {
    const key = yield* Prompt.password({
      message: "Enter your API key",
      validate: (x) => (x && x.length > 0 ? undefined : "Required"),
    })
    const apiKey = yield* promptValue(key)

    const metadata = Object.keys(inputs).length ? { metadata: inputs } : {}
    const authorizeApi = method.authorize
    if (!authorizeApi) {
      yield* put(provider, {
        type: "api",
        key: apiKey,
        ...metadata,
      })
      yield* Prompt.outro("Done")
      return true
    }

    const result = yield* cliTry("Failed to authorize: ", () => authorizeApi(inputs))
    if (result.type === "failed") {
      yield* Prompt.log.error("Failed to authorize")
    }
    if (result.type === "success") {
      const saveProvider = result.provider ?? provider
      const merged = { ...(metadata.metadata ?? {}), ...(result.metadata ?? {}) }
      yield* put(saveProvider, {
        type: "api",
        key: result.key ?? apiKey,
        ...(Object.keys(merged).length ? { metadata: merged } : {}),
      })
      yield* Prompt.log.success("Login successful")
    }
    yield* Prompt.outro("Done")
    return true
  }

  return false
})

export function resolvePluginProviders(input: {
  hooks: Hooks[]
  existingProviders: Record<string, unknown>
  disabled: Set<string>
  enabled?: Set<string>
  providerNames: Record<string, string | undefined>
}): Array<{ id: string; name: string }> {
  const seen = new Set<string>()
  const result: Array<{ id: string; name: string }> = []

  for (const hook of input.hooks) {
    if (!hook.auth) continue
    const id = hook.auth.provider
    if (seen.has(id)) continue
    seen.add(id)
    if (Object.hasOwn(input.existingProviders, id)) continue
    if (input.disabled.has(id)) continue
    if (input.enabled && !input.enabled.has(id)) continue
    result.push({
      id,
      name: input.providerNames[id] ?? id,
    })
  }

  return result
}

// Invoked only by ACP clients advertising terminal-auth. No URL commands or
// non-interactive credential management are exposed from this entry.
export const login = Effect.fn("Cli.acp.login")(function* () {
  const authSvc = yield* Auth.Service
  UI.empty()
  yield* Prompt.intro("Add credential")
  const cfgSvc = yield* Config.Service
  const pluginSvc = yield* Plugin.Service
  const modelsDev = yield* ModelsDev.Service
  yield* Effect.ignore(modelsDev.refresh(true))

  const config = yield* cfgSvc.get()

  const disabled = new Set(config.disabled_providers ?? [])
  const enabled = config.enabled_providers ? new Set(config.enabled_providers) : undefined

  const allProviders = yield* modelsDev.get()
  const providers: Record<string, (typeof allProviders)[string]> = {}
  for (const [key, value] of Object.entries(allProviders)) {
    if ((enabled ? enabled.has(key) : true) && !disabled.has(key)) providers[key] = value
  }
  const hooks = yield* pluginSvc.list()

  const priority: Record<string, number> = {
    redcode: 0,
    openai: 1,
    "github-copilot": 2,
    google: 3,
    anthropic: 4,
    openrouter: 5,
    vercel: 6,
  }
  const pluginProviders = resolvePluginProviders({
    hooks,
    existingProviders: providers,
    disabled,
    enabled,
    providerNames: Object.fromEntries(Object.entries(config.provider ?? {}).map(([id, p]) => [id, p.name])),
  })
  const options = [
    ...pipe(
      providers,
      values(),
      sortBy(
        (x) => priority[x.id] ?? 99,
        (x) => x.name ?? x.id,
      ),
      map((x) => ({
        label: x.name,
        value: x.id,
        hint: {
          redcode: "recommended",
          openai: "ChatGPT Plus/Pro or API key",
        }[x.id],
      })),
    ),
    ...pluginProviders.map((x) => ({
      label: x.name,
      value: x.id,
      hint: "plugin",
    })),
  ]

  let provider = yield* promptValue(
    yield* Prompt.autocomplete({
      message: "Select provider",
      maxItems: 8,
      options: [...options, { value: "other", label: "Other" }],
    }),
  )

  const plugin = hooks.findLast((x) => x.auth?.provider === provider)
  if (plugin && plugin.auth) {
    const handled = yield* handlePluginAuth({ auth: plugin.auth! }, provider)
    if (handled) return
  }

  if (provider === "other") {
    provider = (yield* promptValue(
      yield* Prompt.text({
        message: "Enter provider id",
        validate: (x) => (x && x.match(/^[0-9a-z-]+$/) ? undefined : "a-z, 0-9 and hyphens only"),
      }),
    )).replace(/^@ai-sdk\//, "")

    const customPlugin = hooks.findLast((x) => x.auth?.provider === provider)
    if (customPlugin && customPlugin.auth) {
      const handled = yield* handlePluginAuth({ auth: customPlugin.auth! }, provider)
      if (handled) return
    }

    yield* Prompt.log.warn(
      `This only stores a credential for ${provider} - you will need configure it in redcode.json, check the docs for examples.`,
    )
  }

  if (provider === "amazon-bedrock") {
    yield* Prompt.log.info(
      "Amazon Bedrock authentication priority:\n" +
        "  1. Bearer token (AWS_BEARER_TOKEN_BEDROCK or /connect)\n" +
        "  2. AWS credential chain (profile, access keys, IAM roles, EKS IRSA)\n\n" +
        "Configure via redcode.json options (profile, region, endpoint) or\n" +
        "AWS environment variables (AWS_PROFILE, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_WEB_IDENTITY_TOKEN_FILE).",
    )
  }

  if (provider === "vercel") {
    yield* Prompt.log.info("You can create an api key at https://vercel.link/ai-gateway-token")
  }

  if (["cloudflare", "cloudflare-ai-gateway"].includes(provider)) {
    yield* Prompt.log.info(
      "Cloudflare AI Gateway can be configured with CLOUDFLARE_GATEWAY_ID, CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN environment variables. Read more: https://redcode.dev/docs/providers/#cloudflare-ai-gateway",
    )
  }

  const key = yield* Prompt.password({
    message: "Enter your API key",
    validate: (x) => (x && x.length > 0 ? undefined : "Required"),
  })
  const apiKey = yield* promptValue(key)
  yield* Effect.orDie(authSvc.set(provider, { type: "api", key: apiKey }))

  yield* Prompt.outro("Done")
})
