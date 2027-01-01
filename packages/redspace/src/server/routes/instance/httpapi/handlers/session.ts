import { messageForDisplay } from "@redcode-ai/core/util/message-display"
import { Agent } from "@/agent/agent"
import * as path from "node:path"
import * as WebQaPreview from "@/session/webqa-preview"
import { partForDisplay } from "@redcode-ai/core/util/tool-diagnostics"
import { Auth } from "@/auth"
import { Bus } from "@/bus"
import { Command } from "@/command"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { Provider } from "@/provider/provider"
import { voiceRoute } from "@/provider/astra-media"
import { isCompanionChat } from "@/session/companion"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { SessionChanges } from "@/session/changes"
import { Config } from "@/config/config"
import { NativeCompaction } from "@/config/native-compaction"
import * as Database from "@/storage/db"
import * as SessionQuery from "@/tool/session-query"
import { ContextSnapshot } from "@/session/context-snapshot"
import * as ComposerSuggestion from "@/session/composer-suggestion"
import * as FlightRecorder from "@/session/flight-recorder"
import { Goal } from "@/session/goal"
import { thumbnail } from "@/image/thumbnail"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { noteBabyInput } from "@/session/token-baby"
import { SessionRevert } from "@/session/revert"
import { SessionBranch } from "@/session/branch"
import { SessionRunState } from "@/session/run-state"
import { SideChat } from "@/session/side-chat"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import * as SessionOutline from "@/session/outline"
import * as SessionUsage from "@/session/usage"
import { MessageID, PartID, SessionID } from "@/session/schema"
import * as Recovery from "@/session/recovery"
import { InstanceState } from "@/effect/instance-state"
import { sniffAttachmentMime } from "@/util/media"
import { NamedError } from "@redcode-ai/core/util/error"
import { Cause, Effect, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import * as Sse from "effect/encoding/Sse"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/http-api"
import { InstanceHttpApi } from "../api"
import {
  CommandPayload,
  ChangesQuery,
  DiffQuery,
  FlightRecorderQuery,
  FlightRecorderRowsQuery,
  FlightRecorderSummaryQuery,
  ForkPayload,
  InitPayload,
  ListQuery,
  MessageQuery,
  MessagesQuery,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  SummarizePayload,
  ToolAttachmentParams,
  ToolAttachmentQuery,
  UpdatePayload,
  UsageQuery,
} from "../groups/session"
import { ConflictError, InvalidRequestError, PermissionNotFoundError, notFound } from "../errors"
import * as SessionError from "./session-errors"
import { eventData } from "./sse-encode"
import { readToolAttachment, referenceToolAttachments } from "./tool-attachment"

function messageView(message: MessageV2.WithParts, query: typeof MessageQuery.Type) {
  if (!query.view && !query.attachments) return message
  return {
    ...message,
    info: query.view ? messageForDisplay(message.info) : message.info,
    parts: message.parts.map((part) => {
      const displayed = query.view ? partForDisplay(part) : part
      return query.attachments ? referenceToolAttachments(displayed) : displayed
    }),
  }
}

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const providers = yield* Provider.Service
    const config = yield* Config.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const streamSideChat = yield* SideChat.make
    const suggestComposer = yield* ComposerSuggestion.make
    const revertSvc = yield* SessionRevert.Service
    const branchSvc = yield* SessionBranch.Service
    const runState = yield* SessionRunState.Service
    const permissionSvc = yield* Permission.Service
    const statusSvc = yield* SessionStatus.Service
    const todoSvc = yield* Todo.Service
    const goalSvc = yield* Goal.Service
    const summary = yield* SessionSummary.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope
    const authSvc = yield* Auth.Service

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      const limit = ctx.query.limit
      const paged = limit !== undefined && Number.isSafeInteger(limit) && limit > 0 && limit < Number.MAX_SAFE_INTEGER
      const rows = yield* session.list({
        directory: ctx.query.scope === "project" || ctx.query.scope === "global" ? undefined : ctx.query.directory,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        cursor: ctx.query.cursor,
        archivedOnly: ctx.query.archivedOnly,
        mode: ctx.query.mode,
        search: ctx.query.search,
        limit: paged ? limit + 1 : limit,
        withUserMessages: ctx.query.withUserMessages,
      })
      if (!paged || rows.length <= limit) return rows
      const page = rows.slice(0, limit)
      return HttpServerResponse.jsonUnsafe(page, {
        headers: {
          "Access-Control-Expose-Headers": "X-Next-Cursor",
          "X-Next-Cursor": Session.listCursor(page[page.length - 1]!),
        },
      })
    })

    // 260901 cc 项目维度的用量聚合。作用域取 InstanceState.context 的 project.id —— 与
    //   Session.list 的 project scope 同一个口径，所以一个项目的多个 worktree 会被算在一起，
    //   跟侧边栏选中一个项目时的语义一致。
    const usage = Effect.fn("SessionHttpApi.usage")(function* (ctx: { query: typeof UsageQuery.Type }) {
      const instance = yield* InstanceState.context
      return yield* SessionUsage.aggregate({
        projectID: instance.project.id,
        range: ctx.query.range ?? "all",
        now: Date.now(),
      })
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      return Object.fromEntries(yield* statusSvc.list())
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    // 260918 Red before 接受两种形态：服务端游标，或一条消息的 id。
    //   前端在 message_trimmed 场景手里只有「内存里最旧那条」的 id 与 time——游标对客户端不透明，
    //   不该让它复刻 base64url(JSON) 编码；以前把裸 id 直接喂 cursor.decode，JSON.parse 抛错 →
    //   每轮 400（9/15 与 9/17 各爆过一次上万次请求的自动重试风暴）。这里把 id 补上 time_created
    //   换成游标——分页比较用的是 (time_created, id) 复合键，两者缺一不可。
    const messageCursor = Effect.fnUntraced(function* (sessionID: SessionID, raw: string) {
      const decoded = yield* Effect.try({
        try: () => MessageV2.cursor.decode(raw),
        catch: () => "not-a-cursor" as const,
      }).pipe(Effect.orElseSucceed(() => undefined))
      if (decoded) return MessageV2.cursor.encode(decoded)
      return MessageV2.cursor.fromMessageID(sessionID, raw as MessageID)
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* requireSession(ctx.params.sessionID)
    })

    const changes = Effect.fn("SessionHttpApi.changes")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof ChangesQuery.Type
    }) {
      const info = yield* requireSession(ctx.params.sessionID)
      const resolved = SessionChanges.resolve((yield* config.get()).session_changes)
      const display = ctx.query.window === "display-v1" && ctx.query.until === undefined
      const idle = display && resolved.enabled && (yield* statusSvc.get(ctx.params.sessionID)).type === "idle"
      const page = SessionChanges.page({
        sessionID: ctx.params.sessionID,
        after: ctx.query.after ?? -1,
        until: ctx.query.until,
        limit: ctx.query.limit ?? resolved.page_size,
        now: Date.now(),
        config: resolved,
      })
      if (!display || !session.readWindow) return page
      return { ...page, window: session.readWindow(info, page.latest, idle && page.oldest !== null) }
    })

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* session.children(ctx.params.sessionID)
    })

    const recoveryAccess = Effect.fnUntraced(function* (id: SessionID) {
      const existing = yield* requireSession(id)
      const instance = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      if (
        existing.projectID !== instance.project.id ||
        existing.workspaceID !== workspace ||
        existing.directory !== instance.directory
      ) return yield* notFound("Session not found")
      return { existing, instance }
    })

    const recovery = Effect.fn("SessionHttpApi.recovery")(function* ({ params }: { params: { sessionID: SessionID } }) {
      yield* recoveryAccess(params.sessionID)
      if (yield* runState.isBusy(params.sessionID)) return {}
      const pending = Recovery.view(params.sessionID)
      return pending ? { pending } : {}
    })

    const decideRecovery = Effect.fn("SessionHttpApi.decideRecovery")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof Recovery.Decision.Type
    }) {
      const id = ctx.params.sessionID
      const { existing, instance } = yield* recoveryAccess(id)
      if (yield* runState.isBusy(id)) return "stale" as const
      let canRead = (_file: string) => false
      if (ctx.payload.action === "resume") {
        const user = Recovery.source(id, ctx.payload.version)
        if (!user) return "stale" as const
        const agent = yield* (yield* Agent.Service).get(user.agent)
        if (!agent) return "unverified" as const
        const rules = Permission.applySwitches(existing.permission ?? [], user.tools ?? {}, agent.permission)
        canRead = (file) => Permission.evaluate("read", path.relative(instance.worktree, path.join(existing.directory, file)), agent.permission, rules).action === "allow"
      }
      const decision = yield* Effect.promise(() => Recovery.decide(id, ctx.payload, canRead))
      if (decision.result === "resuming") {
        yield* promptSvc.loop({ sessionID: id }, undefined, decision.run).pipe(
          Effect.ensuring(Effect.sync(() => Recovery.release(decision.run))),
          Effect.catchCause((cause) => bus.publish(Session.Event.Error, {
            sessionID: id, error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
          })),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      }
      return decision.result
    }, Effect.uninterruptible)

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const goal = Effect.fn("SessionHttpApi.goal")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      const pinned = yield* goalSvc.get(ctx.params.sessionID)
      // 大多数会话没钉目标，这里 404 是常态而不是异常。不返回一个 status:"cleared" 的空壳：
      // 「没钉过」和「钉过又清掉」在自动续跑那边是两回事（后者的 turn_count/tokens_used 仍在），
      // 用一个假对象抹平会让 UI 把从没设过目标的会话画成「目标已清除」。
      if (!pinned) return yield* notFound(`No goal pinned for session ${ctx.params.sessionID}`)
      return pinned
    })

    const contextInspect = Effect.fn("SessionHttpApi.contextInspect")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      // 260829 cc get → load：内存 miss 时回盘（context-snapshot 落盘那段见该文件头）。
      // 此前纯内存，重启或被 evictor 回收之后打开旧会话必然落到下面这个 404，UI 掉回
      // 看不见 system 与 tool schema 的客户端估算。
      const snapshot = yield* ContextSnapshot.load(ctx.params.sessionID)
      // 只留最后一轮：会话从来没发过请求时两边都没有。这里 404 而不是返回空对象——空对象
      // 会被 UI 画成「构成全是 0」，那是在说谎；404 让 UI 老实显示「等下一轮请求」。
      if (!snapshot) return yield* notFound(`No context snapshot yet for session ${ctx.params.sessionID}`)
      return snapshot
    })

    const flightRecorder = Effect.fn("SessionHttpApi.flightRecorder")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof FlightRecorderQuery.Type
    }) {
      const existing = yield* requireSession(ctx.params.sessionID)
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      // session.get 是全局主键查询；必须再对照实例项目/工作区，否则知道别项目 session id 即可读记录。
      if (existing.projectID !== instance.project.id)
        return yield* notFound(`Session not found: ${ctx.params.sessionID}`)
      if (workspaceID !== undefined && existing.workspaceID !== workspaceID)
        return yield* notFound(`Session not found: ${ctx.params.sessionID}`)
      const page = FlightRecorder.page(
        ctx.params.sessionID,
        { projectID: instance.project.id, workspaceID },
        ctx.query.source ?? "steps",
        ctx.query.limit,
        ctx.query.before,
      )
      if (!page) return yield* new HttpApiError.BadRequest({})
      return page
    })

    // 261126 Red 全局观测的作用域只来自 InstanceState：project.id 由实例决定，WorkspaceRef 由
    // 工作区路由中间件提供。query 只带收窄筛选，不存在可扩大数据范围的 project 参数。
    const invalidFlightRange = (query: { from?: number; to?: number }) =>
      query.from !== undefined && query.to !== undefined && query.from > query.to

    const flightRecorderSummary = Effect.fn("SessionHttpApi.flightRecorderSummary")(function* (ctx: {
      query: typeof FlightRecorderSummaryQuery.Type
    }) {
      if (invalidFlightRange(ctx.query)) return yield* new HttpApiError.BadRequest({})
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const summary = FlightRecorder.overview(
        { projectID: instance.project.id, workspaceID },
        {
          from: ctx.query.from,
          to: ctx.query.to,
          providerID: ctx.query.providerID,
          modelID: ctx.query.modelID,
          sessionID: ctx.query.sessionID,
          workspaceID: ctx.query.workspaceID,
        },
        ctx.query.before,
      )
      if (!summary) return yield* new HttpApiError.BadRequest({})
      return summary
    })

    const flightRecorderRows = Effect.fn("SessionHttpApi.flightRecorderRows")(function* (ctx: {
      query: typeof FlightRecorderRowsQuery.Type
    }) {
      if (invalidFlightRange(ctx.query)) return yield* new HttpApiError.BadRequest({})
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const page = FlightRecorder.pageGlobal(
        { projectID: instance.project.id, workspaceID },
        {
          from: ctx.query.from,
          to: ctx.query.to,
          providerID: ctx.query.providerID,
          modelID: ctx.query.modelID,
          sessionID: ctx.query.sessionID,
          workspaceID: ctx.query.workspaceID,
        },
        ctx.query.source ?? "steps",
        ctx.query.limit,
        ctx.query.before,
      )
      if (!page) return yield* new HttpApiError.BadRequest({})
      return page
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({
        sessionID: ctx.params.sessionID,
        messageID: ctx.query.messageID,
        scope: ctx.query.scope,
        patch: ctx.query.patch,
        file: ctx.query.file,
      })
    })

    // 260901 cc 轮次目录。刻意**不经过 requireSession** —— 会话不存在时返回空目录即可，
    //   导航栏拿不到内容自己就不渲染，为一条纯只读的辅助数据把整个会话页顶成错误页不划算。
    const outline = Effect.fn("SessionHttpApi.outline")(function* (ctx: { params: { sessionID: SessionID } }) {
      return SessionOutline.build(ctx.params.sessionID)
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      // 261009 Red 按参数存在性校验方向，空字符串也不能绕过互斥与游标校验。
      if (
        (ctx.query.before !== undefined || ctx.query.after !== undefined) &&
        (ctx.query.limit === undefined ||
          ctx.query.limit === 0 ||
          (ctx.query.before !== undefined && ctx.query.after !== undefined))
      )
        return yield* new HttpApiError.BadRequest({})
      const before =
        ctx.query.before !== undefined ? yield* messageCursor(ctx.params.sessionID, ctx.query.before) : undefined
      if (ctx.query.before !== undefined && !before) return yield* new HttpApiError.BadRequest({})
      const after =
        ctx.query.after !== undefined ? yield* messageCursor(ctx.params.sessionID, ctx.query.after) : undefined
      if (ctx.query.after !== undefined && !after) return yield* new HttpApiError.BadRequest({})
      yield* requireSession(ctx.params.sessionID)
      const view = (items: MessageV2.WithParts[]) =>
        ctx.query.view || ctx.query.attachments ? items.map((item) => messageView(item, ctx.query)) : items
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        const items = yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID, attachments: ctx.query.attachments }))
        return view(items)
      }

      // 260529 Red compacted 会话初始加载只返回 compaction summary 及之后的消息
      const compactionAfter = before || after ? undefined : yield* session.latestCompactionCursor(ctx.params.sessionID)

      const page = yield* SessionError.mapStorageNotFound(
        MessageV2.page({
          sessionID: ctx.params.sessionID,
          limit: ctx.query.limit,
          attachments: ctx.query.attachments,
          before,
          after: after ?? compactionAfter,
          direction: after ? "newer" : undefined,
        }),
      )
      const items = view(page.items)
      if (!page.cursor) return items

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.set(after ? "after" : "before", page.cursor)
      return HttpServerResponse.jsonUnsafe(items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor",
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
      query: typeof MessageQuery.Type
    }) {
      const item = yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID, attachments: ctx.query.attachments }),
      )
      return messageView(item, ctx.query)
    })

    const toolAttachment = Effect.fn("SessionHttpApi.toolAttachment")(function* (ctx: {
      params: typeof ToolAttachmentParams.Type
      query: typeof ToolAttachmentQuery.Type
    }) {
      const part = MessageV2.getPart(ctx.params)
      const preview = ctx.query.variant === "thumbnail"
      const attachment = part && readToolAttachment(part, ctx.params.index, preview)
      if (!attachment) return yield* notFound("Tool attachment not found")

      const fallback = /^image\/[a-z0-9.+-]+$/i.test(attachment.mime) ? attachment.mime : "application/octet-stream"
      const mime = sniffAttachmentMime(attachment.bytes, fallback)
      const image = preview
        ? yield* Effect.tryPromise(() => thumbnail(attachment.bytes, mime)).pipe(Effect.orElseSucceed(() => undefined))
        : { bytes: attachment.bytes, mime }
      if (!image) return yield* notFound("Tool attachment thumbnail is unavailable")

      return HttpServerResponse.uint8Array(image.bytes, {
        contentType: image.mime,
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Security-Policy": "sandbox",
          "X-Content-Type-Options": "nosniff",
        },
      })
    })

    // 261114 Red 消息树分支 Phase 3 切换器。InvalidBranch 是客户端把不可切换的
    //   消息喂了进来（非 user / 未物化 / 父不在可见路径）→ 400；RevertPending 是
    //   会话状态冲突（待截断标记未清理）→ 409，先 unrevert 或发下一条消息。
    const messageVersions = Effect.fn("SessionHttpApi.messageVersions")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* branchSvc.versions({ sessionID: ctx.params.sessionID })
    })

    const selectVersion = Effect.fn("SessionHttpApi.selectVersion")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* branchSvc.select({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }).pipe(
        Effect.catchTag("SnapshotRestoreError", SessionError.snapshot),
        Effect.catchTag("InvalidBranch", (error) => new InvalidRequestError({ message: error.message })),
        Effect.catchTag(
          "RevertPending",
          (error) =>
            new ConflictError({
              message: "session has a pending revert; send a message or unrevert before switching branches",
              resource: error.sessionID,
            }),
        ),
        Effect.catchTag("NotFoundError", (error) => notFound(error.message)),
        Effect.catchTag("SessionBusyError", SessionError.busy),
      )
    })

    const searchHistory = Effect.fn("SessionHttpApi.searchHistory")(function* (ctx: {
      query: { q: string; cursor?: string; limit?: number }
    }) {
      const instance = yield* InstanceState.context
      const workspaceID = yield* InstanceState.workspaceID
      const limits = NativeCompaction.resolve((yield* config.get()).compaction?.native)
      const spec = yield* Effect.try({
        try: () =>
          SessionQuery.resolveHistory(
            ctx.query,
            { projectID: instance.project.id, directory: instance.directory, workspaceID },
            limits,
          ),
        catch: () =>
          ctx.query.cursor !== undefined
            ? new InvalidRequestError({ message: "Invalid cursor for this workspace or query", field: "cursor" })
            : new InvalidRequestError({ message: "Expected a nonblank query and a limit from 1 to 20" }),
      })
      const raw = yield* Database.use((db) => SessionQuery.run(db, spec, new AbortController().signal))
      if (!("results" in raw)) return { results: [], scannedParts: 0 }
      return {
        results: raw.results.map(({ directory, ...hit }) => hit),
        scannedParts: raw.scannedParts,
        ...(raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
      }
    })

    // 261115 Red UX-15 会话全文搜索：复用 session_query 工具的 resolve/run（同一套有界
    // 扫描与预算判据），把面向模型取证的逻辑接到 HTTP 只读端点。扫描是字面子串、
    // 大小写敏感；nextCursor 需要客户端带着同样的 q 续传。
    const searchSession = Effect.fn("SessionHttpApi.searchSession")(function* (ctx: {
      params: { sessionID: SessionID }
      query: { q: string; cursor?: string; limit?: number }
    }) {
      // 261122 Red 第三批：用会话记录里的目录做作用域，与库内值同源——请求头的目录
      // 形态（大小写/重音/分隔符）不再参与比较，旧数据无需迁移。
      const session = yield* requireSession(ctx.params.sessionID)
      const spec = SessionQuery.resolve(
        {
          operation: "search",
          query: ctx.query.q,
          session_id: ctx.params.sessionID,
          cursor: ctx.query.cursor,
          limit: ctx.query.limit,
        },
        session.directory,
        ctx.params.sessionID,
        NativeCompaction.resolve((yield* config.get()).compaction?.native),
      )
      const raw = yield* Database.use((db) =>
        SessionQuery.run(db, { ...spec, selectedBranchOnly: true }, new AbortController().signal),
      )
      // run 的返回是 read/search 两种形状的联合；本端点固定 search，用 in 判据收窄，不 cast。
      if (!("results" in raw)) return { results: [], scannedParts: 0 }
      const nextCursor = "nextCursor" in raw ? raw.nextCursor : undefined
      return {
        results: raw.results.map((hit) => ({
          sessionID: hit.sessionID,
          messageID: hit.messageID,
          partID: hit.partID,
          role: hit.role,
          createdAt: hit.createdAt,
          offset: hit.offset,
          text: hit.text,
          ...(hit.nextOffset !== undefined ? { nextOffset: hit.nextOffset } : {}),
        })),
        scannedParts: raw.scannedParts,
        ...(nextCursor ? { nextCursor } : {}),
      }
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      return yield* shareSvc.create(ctx.payload).pipe(
        Effect.catchTag("InvalidSoul", (error) => new InvalidRequestError({ message: error.message, field: "soul" })),
        Effect.catchTag(
          "InvalidCompanion",
          (error) => new InvalidRequestError({ message: error.message, field: "companionID" }),
        ),
        Effect.catchTag("NotFoundError", (error) => notFound(error.message)),
      )
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* tryParseJson(body)
      const decoded = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      const payload = decoded
        ? {
            ...decoded,
            permission: decoded.permission ? [...decoded.permission] : undefined,
          }
        : decoded
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      // 260820 Red session.remove 对不存在的 id 是静默返回（级联/重复删除要幂等，见 session/session.ts 的 remove），
      // 所以 404 只能在这一层守：与同文件 update 一致，先 requireSession 再删。
      yield* requireSession(ctx.params.sessionID)
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      // 260814 Red unarchive 优先于 time.archived：两者同时传属调用方矛盾，取"取消"更安全
      // （撤销可再归档，反之会让用户以为没生效）。setArchived 的 time: null = 清掉时间戳。
      if (ctx.payload.unarchive) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: null })
      } else if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      return yield* session.fork({ sessionID: ctx.params.sessionID, messageID: ctx.payload?.messageID }).pipe(
        Effect.catchTag("NotFoundError", (error) => notFound(error.message)),
        Effect.catchTag(
          "InvalidCompanion",
          (error) => new InvalidRequestError({ message: error.message, field: "companionID" }),
        ),
      )
    })

    const forkRaw = Effect.fn("SessionHttpApi.forkRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* fork({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(ForkPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* fork({ params: ctx.params, payload })
    })

    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* promptSvc.cancel(ctx.params.sessionID)
      return true
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      yield* SessionError.mapStorageNotFound(
        promptSvc.summarize({
          sessionID: ctx.params.sessionID,
          model: { providerID: ctx.payload.providerID, modelID: ctx.payload.modelID, variant: ctx.payload.variant },
          auto: ctx.payload.auto ?? false,
          background: ctx.payload.background,
        }),
      )
      return true
    })

    const sideChat = Effect.fn("SessionHttpApi.sideChat")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: SideChat.Input
      request: HttpServerRequest.HttpServerRequest
    }) {
      const signal = ctx.request.source instanceof Request ? ctx.request.source.signal : undefined
      const events = yield* streamSideChat(ctx.params.sessionID, ctx.payload, signal)
      return HttpServerResponse.stream(
        events.pipe(Stream.map(eventData), Stream.pipeThroughChannel(Sse.encode()), Stream.encodeText),
        {
          contentType: "text/event-stream",
          headers: {
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff",
          },
        },
      )
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const message = yield* promptSvc
        .prompt({
          ...ctx.payload,
          sessionID: ctx.params.sessionID,
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    // This marker only identifies a locally submitted prompt. Output counts and
    // tool results always come from the live processor, never from the client.
    function noteLocalInput(request: HttpServerRequest.HttpServerRequest, sessionID: SessionID, payload: typeof PromptPayload.Type) {
      const source = request.headers["x-redspace-input"]
      if (payload.noReply || !payload.messageID) return
      if (
        (source === "desktop" && process.versions.electron && process.env.REDCODE_CLIENT === "desktop") ||
        (source === "tui" && process.env.REDCODE_PROCESS_ROLE === "worker")
      ) {
        noteBabyInput(sessionID, payload.messageID)
        return true
      }
    }

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
      request: HttpServerRequest.HttpServerRequest
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      const local = noteLocalInput(ctx.request, ctx.params.sessionID, ctx.payload)
      const voice = ctx.request.headers["x-redspace-voice"]
      if (voice !== undefined) {
        const { model, parts } = ctx.payload
        const file = parts[0]
        if (!local || ctx.request.headers["x-redspace-input"] !== "desktop" || !isCompanionChat(current) ||
          !model || model.providerID !== "openai" || file?.type !== "file" || file.mime !== "audio/wav" ||
          file.source || !file.url.startsWith("data:audio/wav;base64,") || file.url.length > 1_920_082 ||
          parts.slice(1).some((p) => p.type !== "text" || !p.ignored || p.text !== ""))
          return yield* new HttpApiError.BadRequest({})
        const selected = yield* providers.getModel(model.providerID, model.modelID).pipe(
          Effect.mapError(() => new HttpApiError.BadRequest({})),
        )
        if (voiceRoute(selected) !== voice) return yield* new HttpApiError.BadRequest({})
      }
      yield* promptSvc.prompt({
        ...ctx.payload, sessionID: ctx.params.sessionID, [SessionPrompt.localInput]: local, [SessionPrompt.voiceInput]: voice,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            // 260915 Red cause 对象直接进日志会被 JSON 序列化成 defect:{}（Error 的
            // message 不可枚举），现场全丢；必须落 Cause.pretty 全文才有诊断价值。
            yield* Effect.logError("prompt_async failed").pipe(
              Effect.annotateLogs({ sessionID: ctx.params.sessionID, cause: Cause.pretty(cause) }),
            )
            yield* bus.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    // 261031 Red 打断发送：服务端单请求串行「取消 → 提交 → 起新轮」，客户端不参与顺序控制。
    const interruptPrompt = Effect.fn("SessionHttpApi.interruptPrompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
      request: HttpServerRequest.HttpServerRequest
    }) {
      yield* requireSession(ctx.params.sessionID)
      const local = noteLocalInput(ctx.request, ctx.params.sessionID, ctx.payload)
      yield* promptSvc.interruptPrompt({ ...ctx.payload, sessionID: ctx.params.sessionID, [SessionPrompt.localInput]: local }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("interrupt_prompt failed").pipe(
              Effect.annotateLogs({ sessionID: ctx.params.sessionID, cause: Cause.pretty(cause) }),
            )
            yield* bus.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* promptSvc
        .command({ ...ctx.payload, sessionID: ctx.params.sessionID })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID }))
    })

    const revise = Effect.fn("SessionHttpApi.revise")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
      payload: typeof SessionRevert.Revision.Type
    }) {
      const sessionID = ctx.params.sessionID
      yield* requireSession(sessionID)
      const result = yield* revertSvc.revise({ ...ctx.payload, ...ctx.params }).pipe(
        Effect.catchTag("SessionBusyError", SessionError.busy),
        Effect.catchTag("SnapshotRestoreError", SessionError.snapshot),
        Effect.catchTag("RevisionConflict", (error) => Effect.fail(new ConflictError({ message: error.message }))),
      )
      if (ctx.payload.action === "edit") {
        yield* promptSvc.loop({ sessionID }).pipe(
          Effect.catchCause((cause) => bus.publish(Session.Event.Error, {
            sessionID, error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
          })),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      }
      return result
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }).pipe(
        Effect.catchTag("SessionBusyError", SessionError.busy),
        Effect.catchTag("SnapshotRestoreError", SessionError.snapshot),
      )
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* revertSvc.unrevert({ sessionID: ctx.params.sessionID }).pipe(
        Effect.catchTag("SessionBusyError", SessionError.busy),
        Effect.catchTag("SnapshotRestoreError", SessionError.snapshot),
      )
    })

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { sessionID: SessionID; permissionID: PermissionID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* permissionSvc.reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response }).pipe(
        Effect.catchTag("Permission.NotFoundError", (error) =>
          Effect.fail(
            new PermissionNotFoundError({
              requestID: String(error.requestID),
              message: `Permission request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* session.removeMessage(ctx.params)
      return true
    })

    const queuedError = <A, R>(effect: Effect.Effect<A, Session.QueuedMessageConflict | Session.NotFound, R>) =>
      effect.pipe(
        Effect.catchTag("QueuedMessageConflict", (error) =>
          Effect.fail(new ConflictError({ message: `Message is no longer queued: ${error.messageID}` })),
        ),
        Effect.catchTag("NotFoundError", (error) => Effect.fail(notFound(error.message))),
      )

    const deliverQueuedMessage = Effect.fn("SessionHttpApi.deliverQueuedMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* queuedError(session.deliverQueuedMessage(ctx.params))
      yield* Effect.gen(function* () {
        let cancelled = false
        const onCancelled = Effect.sync(() => {
          cancelled = true
        })
        const result = yield* promptSvc.loop({ sessionID: ctx.params.sessionID }, onCancelled)
        if (cancelled || (result.info.role === "assistant" && result.info.error)) return
        // 260927 Red 若 ensureRunning 只等待了即将结束的旧 Runner，显式送达状态仍为 steer；
        // 让本 handler 在旧 Runner 退出后再接手一次，覆盖最后一步的竞争窗口。
        const current = yield* MessageV2.get(ctx.params).pipe(
          Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
        )
        if (current?.info.role === "user" && current.info.delivery === "steer") {
          yield* promptSvc.loop({ sessionID: ctx.params.sessionID }, onCancelled)
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("queued delivery failed").pipe(
            Effect.annotateLogs({ sessionID: ctx.params.sessionID, cause: Cause.pretty(cause) }),
          ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return true
    })

    const editQueuedMessage = Effect.fn("SessionHttpApi.editQueuedMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
      payload: { text: string }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* queuedError(session.editQueuedMessage({ ...ctx.params, text: ctx.payload.text }))
    })

    const cancelQueuedMessage = Effect.fn("SessionHttpApi.cancelQueuedMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* queuedError(session.cancelQueuedMessage(ctx.params))
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof MessageV2.Part.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const payload = ctx.payload as MessageV2.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      return yield* session.updatePart(payload)
    })

    // 260531 Red TTS 朗读功能 handler
    const tts = Effect.fn("SessionHttpApi.tts")(function* (ctx: {
      payload: { text: string; providerID: string; modelID: string }
    }) {
      const { text, providerID, modelID } = ctx.payload
      if (!text) return yield* new HttpApiError.BadRequest({})

      const buffer = yield* Effect.promise(async () => {
        const auth = Effect.runSync(authSvc.get(providerID))
        const apiKey = (auth as any)?.key
        if (!apiKey) throw new Error("No API key for TTS provider")

        const res = await fetch("https://api.xiaomi.com/v1/audio/speech", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: modelID,
            input: text.slice(0, 5000),
            voice: "alloy",
            response_format: "wav",
          }),
        })
        if (!res.ok) throw new Error(`TTS API error: ${res.status}`)
        return new Uint8Array(await res.arrayBuffer())
      })

      return HttpServerResponse.uint8Array(buffer, {
        headers: { "Content-Type": "audio/wav", "Access-Control-Allow-Origin": "*" },
      })
    })

    return handlers
      .handle("list", list)
      .handle("usage", usage)
      .handle("status", status)
      .handle("get", get)
      .handle("children", children)
      .handle("recovery", recovery)
      .handle("decideRecovery", decideRecovery)
      .handle("todo", todo)
      .handle("goal", goal)
      .handle("contextInspect", contextInspect)
      .handle("flightRecorder", flightRecorder)
      .handle("flightRecorderSummary", flightRecorderSummary)
      .handle("flightRecorderRows", flightRecorderRows)
      .handle("diff", diff)
      .handleRaw("webQaPreview", (ctx) =>
        Effect.gen(function* () {
          const directory = yield* InstanceState.directory
          return HttpServerResponse.jsonUnsafe(
            { snapshot: WebQaPreview.read(directory, ctx.params.sessionID, ctx.query.after) ?? undefined },
            { headers: { "Cache-Control": "private, no-store" } },
          )
        }),
      )
      .handle("outline", outline)
      .handle("messages", messages)
      .handle("messageVersions", messageVersions)
      .handle("selectVersion", selectVersion)
      .handle("query", searchSession)
      .handle("searchHistory", searchHistory)
      .handle("changes", changes)
      .handle("message", message)
      .handle("toolAttachment", toolAttachment)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw)
      .handle("abort", abort)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("composerSuggestion", ({ params, payload, request }) =>
        suggestComposer(params.sessionID, payload, request.source instanceof Request ? request.source.signal : undefined),
      )
      .handle("sideChat", sideChat)
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("interruptPrompt", interruptPrompt)
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("revise", revise)
      .handle("unrevert", unrevert)
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deliverQueuedMessage", deliverQueuedMessage)
      .handle("editQueuedMessage", editQueuedMessage)
      .handle("cancelQueuedMessage", cancelQueuedMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
      .handle("tts", tts)
  }),
)
