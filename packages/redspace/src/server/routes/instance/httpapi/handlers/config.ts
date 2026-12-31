import { Auth } from "@/auth"
import { Plugin } from "@/plugin"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { budget } from "@/session/overflow"
import { Config } from "@/config/config"
import { NativeCompaction } from "@/config/native-compaction"
import { Provider } from "@/provider/provider"
import { voiceRoute } from "@/provider/astra-media"
import { sameSuggestionProvider } from "@/session/composer-suggestion"
import * as InstanceState from "@/effect/instance-state"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { InstanceHttpApi } from "../api"
import { markInstanceForDisposal } from "../lifecycle"

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const flags = yield* RuntimeFlags.Service
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service
    const plugins = yield* Plugin.Service
    const auth = yield* Auth.Service

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* configSvc.get()
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      yield* configSvc.update(ctx.payload)
      yield* markInstanceForDisposal(yield* InstanceState.context)
      return ctx.payload
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* (ctx: { query: { purpose?: "composer-suggestion" } }) {
      let providers = yield* providerSvc.list()
      const project = yield* configSvc.get()
      const native = project.compaction?.native?.enabled ? NativeCompaction.resolve(project.compaction.native) : undefined
      if (ctx.query.purpose === "composer-suggestion") {
        const global = yield* configSvc.getGlobal()
        const credentials = yield* auth.all().pipe(Effect.orDie)
        providers = Object.fromEntries(
          Object.entries(providers).filter(
            ([id]) => credentials[id]?.type !== "oauth" && sameSuggestionProvider(id, project, global),
          ),
        )
      }
      return {
        providers: Object.values(providers).map((provider) => {
          const visible = Provider.toPublicInfo(provider)
          if (ctx.query.purpose) return visible
          const desktopVoice = provider.id === "openai" && process.versions.electron && process.env.REDCODE_CLIENT === "desktop"
          for (const [id, model] of Object.entries(visible.models)) {
            model.autoCompaction = budget({ cfg: project, model, outputTokenMax: flags.outputTokenMax }, native)
            // Only the desktop copy gets the route tag. Never add it to the SDK's model options.
            const route = desktopVoice && voiceRoute(provider.models[id])
            if (route) model.options.redspaceVoiceRoute = route
          }
          return visible
        }),
        default: Provider.defaultModelIDs(providers),
      }
    })

    return handlers.handle("get", get).handle("update", update).handle("providers", providers)
      .handle("plugins", () => plugins.status?.() ?? Effect.succeed([]))
  }),
)
