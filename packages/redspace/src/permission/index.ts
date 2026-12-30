import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { ConfigPermission } from "@/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { ProjectID } from "@/project/schema"
import { MessageID, SessionID } from "@/session/schema"
import { PermissionTable, SessionTable } from "@/session/session.sql"
import { randomUUID } from "node:crypto"
import {
  mobileRead,
  mobileReadMatches,
  mobileApprovalPolicyEpoch,
  prepareMobileRead,
  type MobileReadIntent,
  type MobileRead,
} from "./mobile-read"
import { Database } from "@/storage/db"
import { eq } from "drizzle-orm"
import * as Log from "@redcode-ai/core/util/log"
import { Wildcard } from "@redcode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Schema, Context, Option, ScopedCache } from "effect"
import os from "os"
import { PermissionV2 } from "@redcode-ai/core/permission"
import { PermissionID } from "./schema"
import { Plugin } from "@/plugin"

const log = Log.create({ service: "permission" })

// 260904 cc 跨实例登记：requestID → 拥有它的那份实例状态。
// pending 表按实例（目录）分。隔离 worktree 里的子代理发出的 ask 落在 worktree 实例的表里，
// 而 TUI/GUI 的回复按 workspace 路由，落到的是父目录那个实例——本实例查不到就一律
// NotFoundError，表现是弹窗点了、按了都没反应。昨天 e3dffe24 只堵了「发错 workspace」
// 这半边，「同 workspace、不同实例目录」这半边靠这张表：reply 在本实例找不到就按登记
// 去拥有者那份状态里处理。登记随 pending 同生共死（ask 登记，reply / 中断 / 实例销毁注销）。
const owners = new Map<PermissionID, State>()

export const Action = PermissionV2.Action.annotate({ identifier: "PermissionAction" })
export type Action = Schema.Schema.Type<typeof Action>

export const Rule = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: Action,
}).annotate({ identifier: "PermissionRule" })
export type Rule = Schema.Schema.Type<typeof Rule>

export const Ruleset = Schema.Array(Rule).annotate({ identifier: "PermissionRuleset" })
export type Ruleset = Schema.Schema.Type<typeof Ruleset>

// Pure data; nothing checks class identity. As `Schema.Struct` + type alias,
// `Permission.ask` can trust its already-typed input and skip the inner
// `decodeUnknownSync` that would otherwise throw uncaught on any structural
// mismatch. Same pattern as `Question.Request` in PR #28570.
export const Request = Schema.Struct({
  id: PermissionID,
  sessionID: SessionID,
  permission: Schema.String,
  patterns: Schema.Array(Schema.String),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  always: Schema.Array(Schema.String),
  tool: Schema.optional(
    Schema.Struct({
      messageID: MessageID,
      callID: Schema.String,
    }),
  ),
}).annotate({ identifier: "PermissionRequest" })
export type Request = Schema.Schema.Type<typeof Request>

export const Reply = Schema.Literals(["once", "always", "reject"])
export type Reply = Schema.Schema.Type<typeof Reply>

const reply = {
  reply: Reply,
  message: Schema.optional(Schema.String),
}

export const ReplyBody = Schema.Struct(reply).annotate({ identifier: "PermissionReplyBody" })
export type ReplyBody = Schema.Schema.Type<typeof ReplyBody>

export const Approval = Schema.Struct({
  projectID: ProjectID,
  patterns: Schema.Array(Schema.String),
}).annotate({ identifier: "PermissionApproval" })
export type Approval = Schema.Schema.Type<typeof Approval>

export const Event = {
  Asked: BusEvent.define("permission.asked", Request),
  Replied: BusEvent.define(
    "permission.replied",
    Schema.Struct({
      sessionID: SessionID,
      requestID: PermissionID,
      reply: Reply,
    }),
  ),
}

export class RejectedError extends Schema.TaggedError<RejectedError>()("PermissionRejectedError", {}) {
  override get message() {
    return "The user rejected permission to use this specific tool call."
  }
}

export class CorrectedError extends Schema.TaggedError<CorrectedError>()("PermissionCorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return `The user rejected permission to use this specific tool call with the following feedback: ${this.feedback}`
  }
}

export class DeniedError extends Schema.TaggedError<DeniedError>()("PermissionDeniedError", {
  ruleset: Schema.Any,
}) {
  override get message() {
    return (
      `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(this.ruleset)}\n` +
      // 261025 Red 确定性拒绝必须带「勿重试」引导：deny 重试必然同败，只会喂大
      // tool-failure-guard 的失败预算（实测四路子代理撞 external_directory deny 各自
      // 重试到熔断，额度白烧）。模型第一次失败就该转向或上报，而不是换参数再撞。
      `This denial is deterministic — retrying the same call will fail identically and burns budget. ` +
      `Do not retry this call; change the approach, use a different tool, or stop and report the constraint.`
    )
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Permission.NotFoundError", {
  requestID: PermissionID,
}) {}

export type Error = DeniedError | RejectedError | CorrectedError

export const AskInput = Schema.Struct({
  ...Request.fields,
  id: Schema.optional(PermissionID),
  ruleset: Ruleset,
}).annotate({ identifier: "PermissionAskInput" })
export type AskInput = Schema.Schema.Type<typeof AskInput>

export const ReplyInput = Schema.Struct({
  requestID: PermissionID,
  ...reply,
}).annotate({ identifier: "PermissionReplyInput" })
export type ReplyInput = Schema.Schema.Type<typeof ReplyInput>

export const MobileCard = Schema.Struct({
  requestID: PermissionID,
  ticket: Schema.String,
  path: Schema.String,
  line: Schema.Number,
  lines: Schema.Number,
  expiresAt: Schema.Number,
})
export const MobileReply = Schema.Struct({
  requestID: PermissionID,
  sessionID: SessionID,
  ticket: Schema.String,
  expiresAt: Schema.Number,
  decision: Schema.Literals(["once", "reject"]),
})
export interface Interface {
  readonly mobilePending?: (sessionID: SessionID) => Effect.Effect<ReadonlyArray<Schema.Schema.Type<typeof MobileCard>>>
  readonly mobileReply?: (input: Schema.Schema.Type<typeof MobileReply>) => Effect.Effect<boolean>
  readonly ask: (input: AskInput) => Effect.Effect<void, Error>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
  readonly listPendingIDs: () => Effect.Effect<Array<{ directory: string; sessionID: SessionID; id: PermissionID }>>
}

interface PendingEntry {
  info: Request
  deferred: Deferred.Deferred<void, RejectedError | CorrectedError>
  mobile?: {
    intent: MobileReadIntent
    proof?: MobileRead
    ticket: string
    expiresAt: number
    createdAt: number
    epoch: number
    session: string
    approved: string
    ruleset: Ruleset
  }
}

interface State {
  pending: Map<PermissionID, PendingEntry>
  approved: Rule[]
}

// Match the paths the tool is actually about to write, not the text of a patch.
// A move includes both paths and a multi-file patch needs only one decision.
const secret = /(?:^|[\\/])(?:(?:\.env|credentials|id_rsa|id_ed25519)(?:\.|[\\/]|$)|[^\\/]+\.(?:pem|key|p12|pfx|p8)(?:\.|$))/i
const qualityConfig = /(?:^|[\\/])(?:\.(?:oxlint|eslint|prettier|stylelint|markdownlint)rc(?:\.(?:jsonc?|[cm]?js|ya?ml|toml))?|(?:eslint|prettier|stylelint)\.config\.(?:[cm]?[jt]s|json)|\.?ruff\.toml|biome\.jsonc?|\.biomerc|\.markdownlint(?:-cli2)?\.(?:jsonc?|ya?ml)|\.editorconfig)$/i

export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
  return PermissionV2.evaluate(permission, pattern, ...rulesets)
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Permission") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        const row = Database.use((db) =>
          db.select().from(PermissionTable).where(eq(PermissionTable.project_id, ctx.project.id)).get(),
        )
        const state = {
          pending: new Map<PermissionID, PendingEntry>(),
          approved: [...(row?.data ?? [])],
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              yield* Deferred.fail(item.deferred, new RejectedError())
            }
            for (const id of state.pending.keys()) owners.delete(id)
            state.pending.clear()
          }),
        )

        return state
      }),
    )

    function sessionPolicy(sessionID: SessionID, directory: string) {
      const row = Database.use((db) =>
        db
          .select({
            directory: SessionTable.directory,
            permission: SessionTable.permission,
            agent: SessionTable.agent,
            mode: SessionTable.mode,
            parent: SessionTable.parent_id,
            companion: SessionTable.companion_id,
          })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get(),
      )
      if (!row || row.directory !== directory || row.mode !== "code" || row.parent || row.companion) return
      return JSON.stringify(row)
    }

    function mobileCurrent(entry: PendingEntry, owner: State, directory: string, sessionID: SessionID) {
      const card = entry.mobile
      const now = Date.now()
      if (
        !card ||
        entry.info.sessionID !== sessionID ||
        entry.info.permission !== "read" ||
        card.intent.directory !== directory ||
        now < card.createdAt ||
        now >= card.expiresAt ||
        card.epoch !== mobileApprovalPolicyEpoch() ||
        sessionPolicy(sessionID, directory) !== card.session ||
        JSON.stringify(owner.approved) !== card.approved
      )
        return
      if (
        entry.info.patterns.length !== 1 ||
        evaluate(entry.info.permission, entry.info.patterns[0]!, card.ruleset, owner.approved).action !== "ask"
      )
        return
      return card
    }

    const mobilePending = Effect.fn("Permission.mobilePending")(function* (sessionID: SessionID) {
      const owner = yield* InstanceState.get(state)
      const { directory } = yield* InstanceState.context
      const cards: Array<Schema.Schema.Type<typeof MobileCard>> = []
      let checked = 0
      for (const entry of owner.pending.values()) {
        const mobile = mobileCurrent(entry, owner, directory, sessionID)
        if (!mobile) continue
        if (++checked > 8) return []
        const cached = mobile.proof
        if (cached) {
          if (!(yield* Effect.promise(() => mobileReadMatches(cached)))) {
            // Retire only the phone ticket. Never rebind the same request to a changed file.
            entry.mobile = undefined
            continue
          }
        } else {
          const intent = mobile.intent
          const proof = yield* Effect.promise(() =>
            prepareMobileRead(intent.directory, intent.file, intent.offset, intent.limit),
          )
          mobile.proof ??= proof
        }
        if (!mobile.proof) continue
        if (owner.pending.get(entry.info.id) !== entry || mobileCurrent(entry, owner, directory, sessionID) !== mobile)
          continue
        cards.push({
          requestID: entry.info.id,
          ticket: mobile.ticket,
          path: mobile.proof.relative,
          line: mobile.proof.offset,
          lines: mobile.proof.lines,
          expiresAt: mobile.expiresAt,
        })
      }
      return cards
    })

    const mobileReply = Effect.fn("Permission.mobileReply")(function* (input: Schema.Schema.Type<typeof MobileReply>) {
      const owner = yield* InstanceState.get(state)
      const { directory } = yield* InstanceState.context
      const item = owner.pending.get(input.requestID)
      if (!item || !Number.isSafeInteger(input.expiresAt) || Date.now() >= input.expiresAt) return false
      const card = mobileCurrent(item, owner, directory, input.sessionID)
      const proof = card?.proof
      if (!card || !proof || card.ticket !== input.ticket) return false
      if (!(yield* Effect.promise(() => mobileReadMatches(proof)))) return false
      // After the last asynchronous check, compare and remove in one turn. Do
      // not use the desktop reply path: its reject cascades to sibling requests.
      if (
        owner.pending.get(input.requestID) !== item ||
        mobileCurrent(item, owner, directory, input.sessionID) !== card ||
        Date.now() >= input.expiresAt
      )
        return false
      owners.delete(input.requestID)
      owner.pending.delete(input.requestID)
      if (input.decision === "once") {
        card.intent.approved = proof
        yield* Deferred.succeed(item.deferred, undefined)
      } else {
        yield* Deferred.fail(item.deferred, new RejectedError())
      }
      yield* bus.publish(Event.Replied, {
        sessionID: input.sessionID,
        requestID: input.requestID,
        reply: input.decision,
      })
      return true
    })

    const ask = Effect.fn("Permission.ask")(function* (input: AskInput) {
      const owner = yield* InstanceState.get(state)
      const { approved, pending } = owner
      const { ruleset, ...request } = input
      const edit = request.permission === "edit"
      const sensitive = (edit || request.permission === "delete") && request.patterns.some((p) => secret.test(p))
      const redline = sensitive || (edit && request.patterns.some((p) => qualityConfig.test(p))) ||
        request.metadata.redline === true
      // Never send a secret-bearing diff or per-file patches to approval events or denial hooks.
      const metadata = sensitive ? { filepath: request.patterns.join(", "), redline: true }
        : redline ? { ...request.metadata, redline: true } : request.metadata
      let needsAsk = redline

      for (const pattern of request.patterns) {
        const rule = evaluate(request.permission, pattern, ruleset, redline ? [] : approved)
        log.info("evaluated", { permission: request.permission, action: rule.action })
        if (rule.action === "deny") {
          const pluginOpt = yield* Effect.serviceOption(Plugin.Service)
          if (Option.isSome(pluginOpt)) {
            yield* pluginOpt.value
              .trigger(
                "permission.denied",
                {
                  permission: request.permission,
                  pattern,
                  metadata: JSON.stringify(metadata),
                  sessionID: request.sessionID ?? "",
                },
                {},
              )
              .pipe(Effect.catch(() => Effect.void))
          }
          return yield* new DeniedError({
            ruleset: ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
          })
        }
        if (rule.action === "allow") continue
        needsAsk = true
      }

      if (!needsAsk) return

      const id = request.id ?? PermissionID.ascending()
      const info: Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        metadata,
        always: redline ? [] : request.always,
        tool: request.tool,
      }
      log.info("asking", { id, permission: info.permission, patternCount: info.patterns.length })

      const deferred = yield* Deferred.make<void, RejectedError | CorrectedError>()
      const proof = mobileRead(input)
      const directory = (yield* InstanceState.context).directory
      const session =
        proof &&
        info.permission === "read" &&
        info.patterns.length === 1 &&
        info.tool &&
        !request.id &&
        proof.directory === directory
          ? sessionPolicy(info.sessionID, directory)
          : undefined
      const now = Date.now()
      pending.set(id, {
        info,
        deferred,
        ...(proof &&
          session && {
            mobile: {
              intent: proof,
              ticket: randomUUID(),
              createdAt: now,
              expiresAt: now + 120_000,
              epoch: mobileApprovalPolicyEpoch(),
              session,
              approved: JSON.stringify(approved),
              ruleset: ruleset.map((rule) => ({ ...rule })),
            },
          }),
      })
      owners.set(id, owner)
      yield* bus.publish(Event.Asked, info)
      return yield* Effect.ensuring(
        Deferred.await(deferred),
        // 260903 cc 中断时补一条 replied 事件。原来这里只 pending.delete、不发事件：
        // 提问方的 fiber 被打断（explore 子代理超时兑底就会打断——tool/task.ts 的
        // Effect.timeoutOption 掐掉主模型那次运行）时，服务端这条 pending 没了，
        // 而 TUI/GUI 只靠 permission.replied 摘弹窗 —— 弹窗于是永远留在屏幕上，
        // 点它 reply 的是一个已经不在 pending 里的 requestID，NotFoundError，
        // 调用点又是 void 不看返回，表现就是「点击和按键都失灵」。
        // delete 返回 false = 正常 reply 路径已经删过并发过事件了，别重复发。
        Effect.suspend(() => {
          owners.delete(id)
          if (!pending.delete(id)) return Effect.void
          return bus.publish(Event.Replied, {
            sessionID: info.sessionID,
            requestID: id,
            reply: "reject",
          })
        }),
      )
    })

    const reply = Effect.fn("Permission.reply")(function* (input: ReplyInput) {
      const local = yield* InstanceState.get(state)
      // 本实例没有就查跨实例登记（见文件头 owners）：拿到的是拥有者那份状态，
      // 下面的 pending / approved 全部对它操作，「始终允许」也记进拥有者。
      const owner = local.pending.has(input.requestID) ? local : owners.get(input.requestID)
      if (owner && owner !== local) log.info("reply routed to owning instance", { requestID: input.requestID })
      const { approved, pending } = owner ?? local
      const existing = pending.get(input.requestID)
      if (!existing) return yield* new NotFoundError({ requestID: input.requestID })

      owners.delete(input.requestID)
      pending.delete(input.requestID)

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message ? new CorrectedError({ feedback: input.message }) : new RejectedError(),
        )
        yield* bus.publish(Event.Replied, {
          sessionID: existing.info.sessionID,
          requestID: existing.info.id,
          reply: input.reply,
        })

        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          owners.delete(id)
          pending.delete(id)
          yield* Deferred.fail(item.deferred, new RejectedError())
          yield* bus.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
        }
        return
      }

      const decision = existing.info.metadata.redline === true ? "once" : input.reply
      yield* Deferred.succeed(existing.deferred, undefined)
      yield* bus.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: decision,
      })
      if (decision === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }

      // 260810 cc audit R6: "始终允许"此前只 push 内存数组从不回写——state 初始化时明明
      // 从 PermissionTable 读 approved（有表、有读、有加载），唯独没有写入方（全仓唯一
      // 写入是一次性 json 迁移），重启后所有 always 全部重问，且用户无从分辨是设计还是
      // bug。这里按 (permission, pattern) 去重后整表 upsert；action 取末条与 evaluate 的
      // findLast 语义一致。
      const ctx = yield* InstanceState.context
      const deduped = new Map<string, Rule>()
      // 260824 cc 分隔符写成转义而不是裸 0x00 字节。运行时值完全相同，但裸字节会让
      // 整个文件被 grep/ripgrep 判成 binary、对不加 -a 的全仓搜索隐身 —— 本模块因此
      // 隐身过一次（见 reference_tool_input_escape_hazard）。选 NUL 当分隔符本身是对的：
      // permission 与 pattern 里都不可能出现它，拼 Map key 不会撞。
      for (const rule of approved) deduped.set(`${rule.permission}\u0000${rule.pattern}`, rule)
      const data = [...deduped.values()]
      Database.use((db) =>
        db
          .insert(PermissionTable)
          .values({ project_id: ctx.project.id, data })
          .onConflictDoUpdate({ target: PermissionTable.project_id, set: { data } })
          .run(),
      )

      for (const [id, item] of pending.entries()) {
        if (item.info.sessionID !== existing.info.sessionID || item.info.metadata.redline === true) continue
        const ok = item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
        if (!ok) continue
        owners.delete(id)
        pending.delete(id)
        yield* Deferred.succeed(item.deferred, undefined)
        yield* bus.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    const listPendingIDs = Effect.fn("Permission.listPendingIDs")(function* () {
      const entries = yield* ScopedCache.entries(state.cache)
      return entries.flatMap(([directory, { pending }]) =>
        Array.from(pending, ([id, { info }]) => ({ directory, sessionID: info.sessionID, id })),
      )
    })

    return Service.of({ ask, reply, list, listPendingIDs, mobilePending, mobileReply })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermission.Info) {
  const ruleset: Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: Ruleset[]): Rule[] {
  return [...PermissionV2.merge(...rulesets)]
}

// 261108 Red 审计 RC-NEW-01：tools 开关是「本次请求」的临时收紧，不写回 session.permission。
// enabled=false 追加 deny 覆盖（收紧永远合法）；enabled=true 只在继承规则（含 agent 级）里
// 完全没有同名规则时补 allow，继承的 deny/ask 永远不会被提升。调用方每轮现算，会话因此可逆——
// 同一会话从允许 → 临时禁用 → 重新启用能回到原状态，不会变成只能关不能开的单向开关。
export function applySwitches(ruleset: Ruleset, switches: Record<string, boolean>, prior: Ruleset = []): Rule[] {
  const rules = [...ruleset]
  for (const [tool, enabled] of Object.entries(switches)) {
    if (!enabled) {
      if (rules.some((rule) => rule.permission === tool && rule.action === "deny" && rule.pattern === "*")) continue
      rules.push({ permission: tool, action: "deny", pattern: "*" })
      continue
    }
    if ([...prior, ...rules].some((rule) => Wildcard.match(tool, rule.permission))) continue
    rules.push({ permission: tool, action: "allow", pattern: "*" })
  }
  return rules
}

export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
  const hidden = PermissionV2.disabled(tools, ruleset)
  // workspace_visit checks session_query for the selected workspace at execution time.
  // A visit-only deny leaves history available. Leave scoped exceptions to ctx.ask.
  if (tools.includes("workspace_visit") && PermissionV2.disabled(["session_query"], ruleset).size)
    hidden.add("workspace_visit")
  return hidden
}

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as Permission from "."
