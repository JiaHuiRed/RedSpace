import { Reminder } from "@/reminder/reminder"
import { Config } from "@/config/config"
import { BusEvent } from "@/bus/bus-event"
import { PermissionID } from "@/permission/schema"
import { QuestionID } from "@/question/schema"
import { SessionID } from "@/session/schema"
import { SyncEvent } from "@/sync"
import "@/server/event"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/http-api"
import { UnknownError } from "../errors"
import { described } from "./metadata"

const GlobalHealth = Schema.Struct({
  healthy: Schema.Literal(true),
  version: Schema.String,
})

const activityOwner = { directory: Schema.String, sessionID: SessionID }
const SessionActivity = Schema.Struct({
  statuses: Schema.Array(Schema.Struct({ ...activityOwner, type: Schema.Literals(["busy", "retry"]) })),
  permissions: Schema.Array(Schema.Struct({ ...activityOwner, id: PermissionID })),
  questions: Schema.Array(Schema.Struct({ ...activityOwner, id: QuestionID })),
})

export const GlobalRuntimeStats = Schema.Struct({
  sampledAt: NonNegativeInt,
  server: Schema.Struct({
    uptimeSeconds: Schema.Finite,
    rssBytes: NonNegativeInt,
    heapUsedBytes: NonNegativeInt,
    heapTotalBytes: NonNegativeInt,
    externalBytes: NonNegativeInt,
  }),
  instances: Schema.Struct({ registered: NonNegativeInt }),
  mcp: Schema.Struct({
    local: NonNegativeInt,
    remote: NonNegativeInt,
    connecting: NonNegativeInt,
    deferred: NonNegativeInt,
    failed: NonNegativeInt,
    disabled: NonNegativeInt,
  }),
  lsp: Schema.Struct({ connected: NonNegativeInt, starting: NonNegativeInt, broken: NonNegativeInt }),
  pty: Schema.Struct({
    running: NonNegativeInt,
    exited: NonNegativeInt,
    subscribers: NonNegativeInt,
    bufferChars: NonNegativeInt,
  }),
  background: Schema.Struct({ running: NonNegativeInt, tasks: NonNegativeInt }),
  sessions: Schema.Struct({
    busy: NonNegativeInt,
    retry: NonNegativeInt,
    permissions: NonNegativeInt,
    questions: NonNegativeInt,
  }),
  recorder: Schema.Struct({
    pending: NonNegativeInt,
    capacity: NonNegativeInt,
    dropped: NonNegativeInt,
    batches: NonNegativeInt,
    lastWriteMs: Schema.Finite,
    cleanupFailures: NonNegativeInt,
    cleanupDeleted: NonNegativeInt,
    cleanupActive: Schema.Boolean,
    ready: Schema.Boolean,
    configFailed: Schema.Boolean,
  }),
}).annotate({ identifier: "GlobalRuntimeStats" })

const GlobalEventSchema = Schema.Struct({
  directory: Schema.String,
  project: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  payload: Schema.Union([...BusEvent.effectPayloads(), ...SyncEvent.effectPayloads()]),
}).annotate({ identifier: "GlobalEvent" })

export const GlobalUpgradeInput = Schema.Struct({
  target: Schema.optional(Schema.String),
})

const GlobalUpgradeResult = Schema.Union([
  Schema.Struct({
    success: Schema.Literal(true),
    version: Schema.String,
  }),
  Schema.Struct({
    success: Schema.Literal(false),
    error: Schema.String,
  }),
])

const GlobalStorage = Schema.Struct({
  fileBytes: NonNegativeInt,
  walBytes: NonNegativeInt,
  pageBytes: NonNegativeInt,
  freeBytes: NonNegativeInt,
  uniqueFiles: NonNegativeInt,
  storedBytes: NonNegativeInt,
  references: NonNegativeInt,
  sourceBytes: NonNegativeInt,
  historyBytes: Schema.optional(NonNegativeInt),
  mediaBytes: Schema.optional(NonNegativeInt),
  historyVolumes: Schema.optional(NonNegativeInt),
  mediaVolumes: Schema.optional(NonNegativeInt),
  mediaPayloadBytes: Schema.optional(NonNegativeInt),
  historyEnabled: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "GlobalStorage" })

const attachmentMode = Schema.Literals(["duplicates", "compact"])
const GlobalAttachmentInput = Schema.Struct({
  action: Schema.Literals(["scan", "continue", "apply", "cancel"]),
  mode: Schema.optional(attachmentMode),
  token: Schema.optional(Schema.String),
}).annotate({ identifier: "GlobalAttachmentInput" })

const GlobalAttachmentProgress = Schema.Struct({
  phase: Schema.Literals(["scanning", "ready", "applying", "done", "expired", "cancelled", "busy"]),
  mode: attachmentMode,
  token: Schema.String,
  scannedParts: NonNegativeInt,
  inlineFiles: NonNegativeInt,
  inlineBytes: NonNegativeInt,
  duplicates: NonNegativeInt,
  duplicateBytes: NonNegativeInt,
  targetFiles: NonNegativeInt,
  targetParts: NonNegativeInt,
  estimatedPayloadSavingsBytes: NonNegativeInt,
  changedParts: NonNegativeInt,
  skippedParts: NonNegativeInt,
}).annotate({ identifier: "GlobalAttachmentProgress" })

export const GlobalPaths = {
  storage: "/global/storage",
  storageAttachments: "/global/storage/attachments",
  health: "/global/health",
  sessionActivity: "/global/session-activity",
  runtimeStats: "/global/runtime-stats",
  event: "/global/event",
  config: "/global/config",
  dispose: "/global/dispose",
  upgrade: "/global/upgrade",
} as const

export const GlobalApi = HttpApi.make("global").add(
  HttpApiGroup.make("global")
    .add(
      HttpApiEndpoint.get("health", GlobalPaths.health, {
        success: described(GlobalHealth, "Health information"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.health",
          summary: "Get health",
          description: "Get health information about the RedCode server.",
        }),
      ),
      HttpApiEndpoint.get("sessionActivity", GlobalPaths.sessionActivity, {
        success: described(SessionActivity, "Active session states and pending request IDs by directory"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.sessionActivity",
          summary: "Get live session activity",
          description: "Read this server's active sessions and pending requests without starting directory instances.",
        }),
      ),
      HttpApiEndpoint.get("runtimeStats", GlobalPaths.runtimeStats, {
        success: described(GlobalRuntimeStats, "Server process memory and aggregate resource counts"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.runtimeStats",
          summary: "Get runtime statistics",
          description: "Read server process memory and resource counts without starting directory instances.",
        }),
      ),
      HttpApiEndpoint.get("storage", GlobalPaths.storage, {
        success: described(GlobalStorage, "Database footprint and shared attachment totals in bytes"),
        error: HttpApiError.InternalServerError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.storage",
          summary: "Get storage usage",
          description: "Measure database pages, WAL and shared attachment bytes without scanning message bodies.",
        }),
      ),
      HttpApiEndpoint.post("storageAttachments", GlobalPaths.storageAttachments, {
        payload: GlobalAttachmentInput,
        success: described(GlobalAttachmentProgress, "Attachment scan or migration progress"),
        error: HttpApiError.InternalServerError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.storageAttachments",
          summary: "Inspect or compact historical attachments",
          description: "Set mode on scan only: duplicates (default), or compact to also move single originals of at least 64 KiB. Continue, apply or cancel with the preview token. Estimated payload savings exclude SQLite overhead.",
        }),
      ),
      HttpApiEndpoint.get("event", GlobalPaths.event, {
        success: GlobalEventSchema,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.event",
          summary: "Get global events",
          description:
            "Subscribe to global server-sent events. On Accept: text/event-stream, attachments=reference opts in to tool attachment references and sync=omit omits workspace replication events. Both parameters are optional.",
        }),
      ),
      HttpApiEndpoint.get("configGet", GlobalPaths.config, {
        success: described(Config.Info, "Get global config info"),
        // 261106 Red 自审计：全局配置加载失败（损坏/解析错误）时如实 500 携带原因，
        // 服务端内部仍降级启动，但客户端能看到配置为什么没生效。
        error: UnknownError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.get",
          summary: "Get global configuration",
          description: "Retrieve the current global RedCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.patch("configUpdate", GlobalPaths.config, {
        payload: Config.Info,
        success: described(Config.Info, "Successfully updated global config"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.update",
          summary: "Update global configuration",
          description: "Update global RedCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.delete("configPermissionRemove", `${GlobalPaths.config}/permission/:key`, {
        params: { key: Schema.String },
        success: described(Schema.Boolean, "Permission override removed"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.permissionRemove",
          summary: "Remove permission override",
          description:
            "Delete a single permission override from the global config files (including the local override layer) so the inherited rule applies again.",
        }),
      ),
      HttpApiEndpoint.get("reminderList", "/global/reminder", {
        success: Schema.Struct({ reminders: Schema.Array(Reminder.State), history: Schema.Array(Reminder.Run) }),
      }).annotate(OpenApi.Identifier, "global.reminder.list"),
      HttpApiEndpoint.post("reminderCreate", "/global/reminder", {
        payload: Reminder.Input,
        success: Reminder.State,
        error: HttpApiError.BadRequest,
      }).annotate(OpenApi.Identifier, "global.reminder.create"),
      HttpApiEndpoint.post("reminderAction", "/global/reminder/:id/action", {
        params: { id: Schema.String },
        payload: Schema.Struct({ action: Reminder.Action }),
        success: Schema.Boolean,
        error: HttpApiError.NotFound,
      }).annotate(OpenApi.Identifier, "global.reminder.action"),
      HttpApiEndpoint.post("reminderAnnounce", "/global/reminder/announce", {
        success: Schema.Array(Reminder.Run),
      }).annotate(OpenApi.Identifier, "global.reminder.announce"),
      HttpApiEndpoint.post("dispose", GlobalPaths.dispose, {
        success: described(Schema.Boolean, "Global disposed"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.dispose",
          summary: "Dispose instance",
          description: "Clean up and dispose all RedCode instances, releasing all resources.",
        }),
      ),
      HttpApiEndpoint.post("upgrade", GlobalPaths.upgrade, {
        payload: GlobalUpgradeInput,
        success: described(GlobalUpgradeResult, "Upgrade result"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.upgrade",
          summary: "Upgrade redcode",
          description: "Upgrade redcode to the specified version or latest if not specified.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "global", description: "Global server routes." })),
)
