import * as Capacity from "@/storage/capacity"
import { Reminder } from "@/reminder/reminder"
import { Config } from "@/config/config"
import { GlobalBus } from "@/bus/global"
import { ConfigServer } from "@/config/server"
import { EffectBridge } from "@/effect/bridge"
import { Bus } from "@/bus"
import { BackgroundJob } from "@/background/job"
import { Installation } from "@/installation"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { InstanceStore } from "@/project/instance-store"
import { Pty } from "@/pty"
import { Question } from "@/question"
import * as Recorder from "@/session/flight-request-writer"
import { SessionStatus } from "@/session/status"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { InstallationVersion } from "@redcode-ai/core/installation/version"
import * as Log from "@redcode-ai/core/util/log"
import { Clock, Effect, Option, Schema } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiError } from "effect/http-api"
import * as Sse from "effect/encoding/Sse"
import { UnknownError } from "../errors"
import { RootHttpApi } from "../api"
import { GlobalUpgradeInput } from "../groups/global"
import { eventData } from "./sse-encode"
import { globalEventStream } from "./global-event-stream"

const log = Log.create({ service: "server" })

function parseBody(body: string) {
  try {
    return JSON.parse(body || "{}") as unknown
  } catch {
    return undefined
  }
}

function eventResponse(
  limits: ReturnType<typeof ConfigServer.resolveEventBuffer>,
  options: Parameters<typeof globalEventStream>[1],
) {
  log.info("global event connected")
  const heartbeat = Stream.tick("10 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => eventData({ payload: { id: Bus.createID(), type: "server.heartbeat", properties: {} } })),
  )

  return HttpServerResponse.stream(
    globalEventStream(limits, options).pipe(
      Stream.merge(heartbeat, { haltStrategy: "left" }),
      Stream.pipeThroughChannel(Sse.encode()),
      Stream.encodeText,
      Stream.ensuring(Effect.sync(() => log.info("global event disconnected"))),
    ),
    {
      contentType: "text/event-stream",
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
        Vary: "Accept",
      },
    },
  )
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const installation = yield* Installation.Service
    const statuses = yield* SessionStatus.Service
    const permissions = yield* Permission.Service
    const questions = yield* Question.Service
    const instances = yield* InstanceStore.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const pty = yield* Pty.Service
    const background = yield* BackgroundJob.Service
    const bridge = yield* EffectBridge.make()

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion }
    })

    const sessionActivity = () =>
      Effect.all({
        statuses: statuses.listActive(),
        permissions: permissions.listPendingIDs(),
        questions: questions.listPendingIDs(),
      })

    const runtimeStats = Effect.fn("GlobalHttpApi.runtimeStats")(function* () {
      // Only inspect live caches. A directory lookup here would start the services being measured.
      const activity = yield* sessionActivity()
      const sessions = {
        busy: 0,
        retry: 0,
        permissions: activity.permissions.length,
        questions: activity.questions.length,
      }
      for (const status of activity.statuses) sessions[status.type]++
      const resources = yield* Effect.all({
        instances: instances.runtimeStats,
        mcp: mcp.runtimeStats,
        lsp: lsp.runtimeStats,
        pty: pty.runtimeStats,
        background: background.runtimeStats,
      })
      const recording = Recorder.stats()
      const memory = process.memoryUsage()
      return {
        sampledAt: Date.now(),
        server: {
          uptimeSeconds: process.uptime(),
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
          externalBytes: memory.external,
        },
        ...resources,
        sessions,
        recorder: {
          pending: recording.pending,
          capacity: Recorder.MAX_PENDING,
          dropped: recording.dropped,
          batches: recording.batches,
          lastWriteMs: recording.lastWriteMs,
          cleanupFailures: recording.cleanup.failures,
          cleanupDeleted: recording.cleanup.deleted,
          cleanupActive: recording.cleanup.active,
          ready: recording.cleanup.ready,
          configFailed: recording.cleanup.configError !== undefined,
        },
      }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* (ctx: { request: HttpServerRequest.HttpServerRequest }) {
      const parameters = (ctx.request.headers.accept ?? "").split(",").flatMap((entry) => {
        const [mediaType, ...parameters] = entry.split(";").map((value) => value.trim())
        return mediaType === "text/event-stream" ? parameters : []
      })
      return eventResponse(ConfigServer.resolveEventBuffer((yield* config.getGlobal()).server), {
        attachmentReferences: parameters.includes("attachments=reference"),
        omitSync: parameters.includes("sync=omit"),
      })
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      // 261106 Red 自审计：全局配置损坏（JSONC 语法错误等）时服务端内部降级 {} 保启动，
      // 但 configGet 必须把失败如实暴露——前端 bootstrap 对全局慢查询失败有 toast 通道，
      // 用户能直接看到解析错误，而不是设置静默失效。
      const failed = yield* config.getGlobalError()
      if (Option.isSome(failed)) return yield* Effect.fail(new UnknownError({ message: failed.value }))
      return yield* config.getGlobal()
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      const result = yield* config.updateGlobal(ctx.payload)
      if (result.changed && !Config.isThresholdPatch(ctx.payload))
        bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const configPermissionRemove = Effect.fn("GlobalHttpApi.configPermissionRemove")(
      function* (ctx: { params: { key: string } }) {
        const result = yield* config.removeGlobalPermission(ctx.params.key)
        if (result.files.length > 0) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
        return result.files.length > 0
      },
    )

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return {
          status: 400,
          body: { success: false as const, error: "Unknown installation method" },
        }
      }
      const target = ctx.payload.target || (yield* installation.latest(method))
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ status: 200, body: { success: true as const, version: target } }),
        Effect.catch((err) =>
          Effect.succeed({
            status: 500,
            body: {
              success: false as const,
              error: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
      )
      if (!result.body.success) return result
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return result
    })

    const upgradeRaw = Effect.fn("GlobalHttpApi.upgradeRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const json = parseBody(body)
      if (json === undefined) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const payload = yield* Schema.decodeUnknownEffect(GlobalUpgradeInput)(json).pipe(
        Effect.map((payload) => ({ valid: true as const, payload })),
        Effect.catch(() => Effect.succeed({ valid: false as const })),
      )
      if (!payload.valid) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const result = yield* upgrade({ payload: payload.payload })
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
    })

    return handlers
      .handle("health", health)
      .handle("sessionActivity", sessionActivity)
      .handle("runtimeStats", runtimeStats)
      .handle("storage", () =>
        Effect.try({ try: Capacity.stats, catch: () => new HttpApiError.InternalServerError({}) }),
      )
      .handle("storageAttachments", ({ payload }) =>
        Effect.try({ try: () => Capacity.attachments(payload), catch: () => new HttpApiError.InternalServerError({}) }),
      )
      .handleRaw("event", event)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("configPermissionRemove", configPermissionRemove)
      .handle("reminderList", () => Effect.sync(() => ({ reminders: Reminder.list(), history: Reminder.history() })))
      .handle("reminderCreate", ({ payload }) =>
        Effect.gen(function* () {
          const result = Reminder.create(payload, yield* Clock.currentTimeMillis)
          if (!result) return yield* new HttpApiError.BadRequest({})
          return result
        }),
      )
      .handle("reminderAction", ({ params, payload }) =>
        Effect.gen(function* () {
          if (!Reminder.act(params.id, payload.action, yield* Clock.currentTimeMillis))
            return yield* new HttpApiError.NotFound({})
          return true
        }),
      )
      .handle("reminderAnnounce", () => Clock.currentTimeMillis.pipe(Effect.map(Reminder.announce)))
      .handle("dispose", dispose)
      .handleRaw("upgrade", upgradeRaw)
  }),
)
