import { expired, RunOwner } from "./run-owner"
import { createLiveWindow } from "./live-window"
import { profileDirectory } from "@redcode-ai/core/profile"
import { companionSelection, isCompanionAgent } from "@redcode-ai/core/util/companion-agent"
import { Slug } from "@redcode-ai/core/util/slug"
import { serviceUse } from "@/effect/service-use"
import path from "path"
import { BackgroundJob } from "@/background/job"
import { ShellJobs } from "@/shell/jobs"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Decimal } from "decimal.js"
import type { ProviderMetadata, Usage } from "@redcode-ai/llm"
import { InstallationVersion } from "@redcode-ai/core/installation/version"

import { Database, type TxOrDb } from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { eq } from "drizzle-orm"
import { and } from "drizzle-orm"
import { exists } from "drizzle-orm"
import { gte } from "drizzle-orm"
import { isNotNull, isNull } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { sql } from "drizzle-orm"
import { like } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { notExists } from "drizzle-orm"
import { or } from "drizzle-orm"
import { SyncEvent } from "../sync"
import type { SQL } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "./session.sql"
import { ProjectTable } from "../project/project.sql"
import { Storage } from "@/storage/storage"
import * as Log from "@redcode-ai/core/util/log"
import { MessageV2 } from "./message-v2"
import { ComputerPrivacy } from "./computer-privacy"
import { hasExplicitBranches, materialize, visiblePath } from "./message-tree"
import { PromptPin } from "./prompt-pin"
import * as Recovery from "./recovery"
import * as ContextCompaction from "./context-compaction"
import type { InstanceContext } from "../project/instance-context"
import { projectRoot } from "../project/root"
import { InstanceState } from "@/effect/instance-state"
import { Snapshot } from "@/snapshot"
import { ProjectID } from "../project/schema"
import { WorkspaceID } from "../control-plane/schema"
import { SessionID, MessageID, PartID } from "./schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { resolveTieredCost } from "@/provider/tiered-pricing"

import type { Provider } from "@/provider/provider"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Global } from "@redcode-ai/core/global"
import { Effect, Layer, Option, Context, Schema, Types } from "effect"
import { createKeyedLock } from "@/util/keyed-lock"
import { NonNegativeInt, optionalOmitUndefined } from "@redcode-ai/core/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Soul } from "@/soul"
import { Companion } from "@/companion/companion"
import { MAX_SOUL_BYTES, type Info as SoulInfo } from "@/soul/schema"
import { saveSoulVersion } from "./soul"
import { WorkspacePartner } from "./workspace-partner"

const log = Log.create({ service: "session" })

// Keep the primary attempt's terminal notification until its task decides whether it can switch.
export type PendingQuotaFallback = { promptID: MessageID; notify?: Effect.Effect<void> }
export const PendingQuotaFallback = Context.Reference<PendingQuotaFallback | undefined>(
  "redspace/Session.PendingQuotaFallback",
  { defaultValue: () => undefined },
)

const parentTitlePrefix = "New session - "
const childTitlePrefix = "Child session - "

function createDefaultTitle(isChild = false) {
  return (isChild ? childTitlePrefix : parentTitlePrefix) + new Date().toISOString()
}

export function isDefaultTitle(title: string) {
  return new RegExp(
    `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
  ).test(title)
}

type SessionRow = typeof SessionTable.$inferSelect

export function fromRow(row: SessionRow): Info {
  const summary =
    row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
      ? {
          additions: row.summary_additions ?? 0,
          deletions: row.summary_deletions ?? 0,
          files: row.summary_files ?? 0,
          diffs: row.summary_diffs ?? undefined,
        }
      : undefined
  const share = row.share_url ? { url: row.share_url } : undefined
  const revert = row.revert ?? undefined
  return {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    path: row.path ?? undefined,
    parentID: row.parent_id ?? undefined,
    title: row.title,
    agent: row.mode === "chat" && row.companion_id && !row.parent_id
      ? companionSelection(row.agent ?? undefined) : row.agent ?? undefined,
    client: row.client ?? undefined,
    soul: row.soul ?? undefined,
    soulBodyHash: row.soul_body_hash ?? undefined,
    mode: row.mode,
    companionID: row.companion_id ?? undefined,
    model: row.model
      ? {
          id: ModelID.make(row.model.id),
          providerID: ProviderID.make(row.model.providerID),
          variant: row.model.variant,
        }
      : undefined,
    version: row.version,
    summary,
    cost: row.cost,
    costCny: row.cost_cny ?? undefined,
    costUsd: row.cost_usd ?? undefined,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
        ...(row.tokens_cache_covered == null ? {} : { covered: row.tokens_cache_covered }),
      },
    },
    share,
    revert,
    permission: row.permission ? [...row.permission] : undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  }
}

export function toRow(info: Info) {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID,
    parent_id: info.parentID,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    client: info.client,
    soul: info.soul,
    soul_body_hash: info.soulBodyHash,
    mode: info.mode ?? "code",
    companion_id: info.companionID,
    model: info.model,
    version: info.version,
    share_url: info.share?.url,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs,
    cost: info.cost ?? 0,
    cost_cny: info.costCny ?? null,
    cost_usd: info.costUsd ?? null,
    tokens_input: (info.tokens ?? EmptyTokens).input,
    tokens_output: (info.tokens ?? EmptyTokens).output,
    tokens_reasoning: (info.tokens ?? EmptyTokens).reasoning,
    tokens_cache_read: (info.tokens ?? EmptyTokens).cache.read,
    tokens_cache_write: (info.tokens ?? EmptyTokens).cache.write,
    tokens_cache_covered: info.tokens?.cache.covered ?? null,
    revert: info.revert ?? null,
    permission: info.permission,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function getForkedTitle(title: string): string {
  const match = title.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) {
    const base = match[1]
    const num = parseInt(match[2], 10)
    return `${base} (fork #${num + 1})`
  }
  return `${title} (fork #1)`
}

function sessionPath(worktree: string, cwd: string) {
  return path.relative(path.resolve(worktree), cwd).replaceAll("\\", "/")
}

const Summary = Schema.Struct({
  additions: Schema.Finite,
  deletions: Schema.Finite,
  files: Schema.Finite,
  diffs: optionalOmitUndefined(Schema.Array(Snapshot.FileDiff)),
})

const Tokens = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cache: Schema.Struct({
    read: Schema.Finite,
    write: Schema.Finite,
    miss: Schema.optional(Schema.Finite),
    covered: Schema.optional(Schema.Finite),
  }),
})

const EmptyTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } }

export function resolveDefaultSoul(soul: Soul.Interface, client: string) {
  return Effect.gen(function* () {
    const preferred = yield* soul.defaultForClient(client)
    if (yield* soul.get(preferred)) return preferred
    return (yield* soul.list())[0]?.id
  })
}

const Share = Schema.Struct({
  url: Schema.String,
})

// Legacy HTTP accepted negative values here. Keep archive timestamps permissive
// while excluding non-finite values that cannot round-trip through JSON.
export const ArchivedTimestamp = Schema.Finite

const Time = Schema.Struct({
  created: NonNegativeInt,
  updated: NonNegativeInt,
  compacting: optionalOmitUndefined(NonNegativeInt),
  archived: optionalOmitUndefined(ArchivedTimestamp),
})

const Revert = Schema.Struct({
  messageID: MessageID,
  partID: optionalOmitUndefined(PartID),
  snapshot: optionalOmitUndefined(Schema.String),
  diff: optionalOmitUndefined(Schema.String),
})

const Model = Schema.Struct({
  id: ModelID,
  providerID: ProviderID,
  variant: optionalOmitUndefined(Schema.String),
})

export const Mode = Schema.Literals(["code", "chat"])
export type Mode = Schema.Schema.Type<typeof Mode>

export const Info = Schema.Struct({
  id: SessionID,
  slug: Schema.String,
  projectID: ProjectID,
  workspaceID: optionalOmitUndefined(WorkspaceID),
  directory: Schema.String,
  path: optionalOmitUndefined(Schema.String),
  parentID: optionalOmitUndefined(SessionID),
  summary: optionalOmitUndefined(Summary),
  cost: optionalOmitUndefined(Schema.Finite),
  // 260930 Red 分币种账。双双为 undefined = 未回填的旧行（backfill 见 data-migration.ts）；
  // 归属完成后 costCny + costUsd 之和等于 cost。客户端据此按桶显示，不再从消息窗口猜币种。
  costCny: optionalOmitUndefined(Schema.Finite),
  costUsd: optionalOmitUndefined(Schema.Finite),
  tokens: optionalOmitUndefined(Tokens),
  share: optionalOmitUndefined(Share),
  title: Schema.String,
  agent: optionalOmitUndefined(Schema.String),
  client: optionalOmitUndefined(Schema.String),
  soul: optionalOmitUndefined(Schema.String),
  soulBodyHash: optionalOmitUndefined(Schema.String),
  // 261117 Red Older sync events have no product mode; their persisted default is Code.
  mode: optionalOmitUndefined(Mode),
  companionID: optionalOmitUndefined(Schema.String),
  model: optionalOmitUndefined(Model),
  version: Schema.String,
  time: Time,
  permission: optionalOmitUndefined(Permission.Ruleset),
  revert: optionalOmitUndefined(Revert),
}).annotate({ identifier: "Session" })
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const ProjectInfo = Schema.Struct({
  id: ProjectID,
  name: optionalOmitUndefined(Schema.String),
  worktree: Schema.String,
}).annotate({ identifier: "ProjectSummary" })
export type ProjectInfo = Types.DeepMutable<Schema.Schema.Type<typeof ProjectInfo>>

export const GlobalInfo = Schema.Struct({
  ...Info.fields,
  project: Schema.NullOr(ProjectInfo),
}).annotate({ identifier: "GlobalSession" })
export type GlobalInfo = Types.DeepMutable<Schema.Schema.Type<typeof GlobalInfo>>

export const CreateInput = Schema.optional(
  Schema.Struct({
    parentID: Schema.optional(SessionID),
    title: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    model: Schema.optional(Model),
    permission: Schema.optional(Permission.Ruleset),
    workspaceID: Schema.optional(WorkspaceID),
    soul: Schema.optional(Schema.String),
    mode: Schema.optional(Mode),
    companionID: Schema.optional(Schema.String),
  }),
)
export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

export const ForkInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
})
export const GetInput = SessionID
export const ChildrenInput = SessionID
export const RemoveInput = SessionID
export const SetTitleInput = Schema.Struct({ sessionID: SessionID, title: Schema.String })
// 260814 Red time 三态：数字=归档、null=取消归档（清掉时间戳）、缺省=不动。
// 原本只有 optional 不可空，等于归档是单向的——GUI 只能归档、无法撤销。
// 存储层本就支持（projectors.ts 的写入只过滤 undefined，null 会照常落库）。
export const SetArchivedInput = Schema.Struct({
  sessionID: SessionID,
  time: Schema.optional(Schema.NullOr(ArchivedTimestamp)),
})
export const SetPermissionInput = Schema.Struct({
  sessionID: SessionID,
  permission: Permission.Ruleset,
})
export const SetRevertInput = Schema.Struct({
  sessionID: SessionID,
  revert: Schema.optional(Revert),
  summary: Schema.optional(Summary),
})
export const MessagesInput = Schema.Struct({
  sessionID: SessionID,
  limit: Schema.optional(NonNegativeInt),
})
export type ListInput = {
  directory?: string
  scope?: "project" | "global"
  path?: string
  workspaceID?: WorkspaceID
  roots?: boolean
  start?: number
  cursor?: string
  archivedOnly?: boolean
  mode?: "code" | "chat"
  search?: string
  limit?: number
  /** 按持久化 user message 收窄：true 只要有过用户消息的会话，false 只要还没有的（空草稿）。缺省不过滤。 */
  withUserMessages?: boolean
}

const CreatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: Info,
})

const UpdatedShare = Schema.Struct({
  url: Schema.optional(Schema.NullOr(Schema.String)),
})

const UpdatedTime = Schema.Struct({
  created: Schema.optional(Schema.NullOr(NonNegativeInt)),
  updated: Schema.optional(Schema.NullOr(NonNegativeInt)),
  compacting: Schema.optional(Schema.NullOr(NonNegativeInt)),
  archived: Schema.optional(Schema.NullOr(ArchivedTimestamp)),
})

const UpdatedInfo = Schema.Struct({
  id: Schema.optional(Schema.NullOr(SessionID)),
  slug: Schema.optional(Schema.NullOr(Schema.String)),
  projectID: Schema.optional(Schema.NullOr(ProjectID)),
  workspaceID: Schema.optional(Schema.NullOr(WorkspaceID)),
  directory: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  parentID: Schema.optional(Schema.NullOr(SessionID)),
  summary: Schema.optional(Schema.NullOr(Summary)),
  cost: Schema.optional(Schema.Finite),
  tokens: Schema.optional(Tokens),
  share: Schema.optional(UpdatedShare),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Model)),
  version: Schema.optional(Schema.NullOr(Schema.String)),
  time: Schema.optional(UpdatedTime),
  permission: Schema.optional(Schema.NullOr(Permission.Ruleset)),
  revert: Schema.optional(Schema.NullOr(Revert)),
})

const UpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: UpdatedInfo,
})

export const Event = {
  Created: SyncEvent.define({
    type: "session.created",
    version: 1,
    aggregate: "sessionID",
    schema: CreatedEventSchema,
  }),
  Updated: SyncEvent.define({
    type: "session.updated",
    version: 1,
    aggregate: "sessionID",
    schema: UpdatedEventSchema,
    busSchema: CreatedEventSchema,
  }),
  Deleted: SyncEvent.define({
    type: "session.deleted",
    version: 1,
    aggregate: "sessionID",
    schema: CreatedEventSchema,
  }),
  Diff: BusEvent.define(
    "session.diff",
    Schema.Struct({
      sessionID: SessionID,
      diff: Schema.Array(Snapshot.FileDiff),
    }),
  ),
  Error: BusEvent.define(
    "session.error",
    Schema.Struct({
      sessionID: Schema.optional(SessionID),
      // Reuses MessageV2.Assistant.fields.error (already Schema.optional) so
      // the derived zod keeps the same discriminated-union shape on the bus.
      error: MessageV2.Assistant.fields.error,
    }),
  ),
  // 260710 Red 文本重复检测事件：通知 GUI 弹 toast
  LoopDetected: BusEvent.define(
    "session.loop_detected",
    Schema.Struct({
      sessionID: SessionID,
      type: Schema.Literals(["ngram", "nudge", "replan", "stop"]),
      textLen: Schema.Number,
    }),
  ),
}

export function plan(input: { slug: string; time: { created: number } }, instance: InstanceContext) {
  const base = instance.project.vcs
    ? path.join(instance.worktree, profileDirectory(), "plans")
    : path.join(Global.Path.data, "plans")
  return path.join(base, [input.time.created, input.slug].join("-") + ".md")
}

export const getUsage = (input: {
  model: Provider.Model
  usage: Usage
  metadata?: ProviderMetadata
  /** 请求时刻（epoch ms）——命中峰谷定价旁路表时按此刻查价；缺省走静态 model.cost。 */
  time?: number
}) => {
  const safe = (value: number) => {
    if (!Number.isFinite(value)) return 0
    return Math.max(0, value)
  }
  const inputTokens = safe(input.usage.inputTokens ?? 0)
  const outputTokens = safe(input.usage.outputTokens ?? 0)
  const reasoningTokens = safe(input.usage.reasoningTokens ?? 0)

  const reportedRead = input.usage.cacheReadInputTokens ?? input.metadata?.["deepseek"]?.["promptCacheHitTokens"]
  const cacheReadInputTokens = safe(Number(reportedRead ?? 0))
  const hasRead = typeof reportedRead === "number" && Number.isSafeInteger(reportedRead) && reportedRead >= 0
  // 261126 Red FR-02: DeepSeek's promptCacheMissTokens is uncached input already included in
  // usage.inputTokens, not a cache write. Never route it here; only forward accounting changes,
  // historical step-finish rows keep their old split (no ledger backfill).
  const cacheWriteInputTokens = safe(
    Number(
      input.usage.cacheWriteInputTokens ??
        input.metadata?.["anthropic"]?.["cacheCreationInputTokens"] ??
        // google-vertex-anthropic returns metadata under "vertex" key
        // (AnthropicMessagesLanguageModel custom provider key from 'vertex.anthropic.messages')
        input.metadata?.["vertex"]?.["cacheCreationInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["bedrock"]?.["usage"]?.["cacheWriteInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["venice"]?.["usage"]?.["cacheCreationInputTokens"] ??
        0,
    ),
  )

  // DeepSeek API may return cached_tokens > prompt_tokens (KV cache aggregate vs
  // per-request prompt), which makes adjustedInputTokens collapse to 0 and misses
  // all input billing. Cap cacheRead to the remaining input after cache write,
  // so the sum of both never exceeds inputTokens.
  // 261126 Red FR-02: cap cache read to the input left after real cache writes; DeepSeek
  // miss tokens stay in adjustedInputTokens (normal uncached input), not in cache.write.
  const adjustedCacheCap = Math.max(0, inputTokens - cacheWriteInputTokens)
  const cappedCacheRead = Math.min(cacheReadInputTokens, adjustedCacheCap)

  const adjustedInputTokens = safe(inputTokens - cappedCacheRead - cacheWriteInputTokens)

  // miss = total prompt - cache hit - cache write. For DeepSeek (write=0),
  // miss equals adjustedInputTokens (the fresh/non-cached tokens).
  // DeepSeek cache read tokens are now handled upstream in ai-sdk.ts via
  // raw.prompt_cache_hit_tokens from the AI SDK usage response.
  const cacheMissInputTokens = adjustedInputTokens

  const contextTokens = inputTokens

  const total = input.usage.totalTokens

  const tokens = {
    total,
    // 260819 cc: 本次请求的提示词总量（含缓存读写），也就是「这一刻的上下文有多大」。
    // 不能拿 input + cache.read + cache.write 事后加回来——cache.read 存的是未经上限
    // 钳制的原始值（DeepSeek 会报 cached_tokens > prompt_tokens），加出来会超过真实值。
    // contextTokens 就是 usage.inputTokens 本身，下面峰谷/分档计价也用的它。
    context: contextTokens,
    input: adjustedInputTokens,
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: {
      write: cacheWriteInputTokens,
      read: cacheReadInputTokens,
      miss: cacheMissInputTokens,
      covered: hasRead ? cacheMissInputTokens + cacheReadInputTokens + cacheWriteInputTokens : 0,
    },
  }

  // 260816 Red: 峰谷定价旁路表优先——按请求时刻取价（旧价历史段/高峰/空闲），
  // 未命中（无 time 或不在表内）回落到静态 model.cost 的 tiers/experimental 逻辑。
  const tieredCost =
    input.time === undefined ? undefined : resolveTieredCost(input.model.providerID, input.model.id, input.time)
  const costInfo =
    tieredCost ??
    input.model.cost?.tiers
      ?.filter((item) => item.tier.type === "context" && contextTokens > item.tier.size)
      .sort((a, b) => b.tier.size - a.tier.size)[0] ??
    (input.model.cost?.experimentalOver200K && contextTokens > 200_000
      ? input.model.cost.experimentalOver200K
      : input.model.cost)
  const cost = safe(
    new Decimal(0)
      .add(new Decimal(tokens.input).mul(costInfo?.input ?? 0).div(1_000_000))
      .add(new Decimal(tokens.output).mul(costInfo?.output ?? 0).div(1_000_000))
      // Use cappedCacheRead in cost calculation to avoid overcharging when
      // cacheRead > inputTokens (DeepSeek KV cache aggregate reporting).
      .add(new Decimal(cappedCacheRead).mul(costInfo?.cache?.read ?? 0).div(1_000_000))
      .add(new Decimal(tokens.cache.write).mul(costInfo?.cache?.write ?? 0).div(1_000_000))
      // TODO: update models.dev to have better pricing model, for now:
      // charge reasoning tokens at the same rate as output tokens
      .add(new Decimal(tokens.reasoning).mul(costInfo?.output ?? 0).div(1_000_000))
      .toNumber(),
  )

  // 260930 Red 币种随价格一起定：model.cost.currency 是唯一权威（峰谷旁路表 tiered-pricing
  // 不带币种，CNY_PRICING 覆盖与 config 声明都写在这一处）。undefined = 模型未声明币种。
  return { cost, tokens, currency: input.model.cost?.currency }
}

export class BusyError extends Schema.TaggedError<BusyError>()("SessionBusyError", {
  sessionID: SessionID,
}) {}

export class InvalidSoul extends Schema.TaggedError<InvalidSoul>()("InvalidSoul", {
  soul: Schema.String,
  message: Schema.String,
}) {}

export class InvalidCompanion extends Schema.TaggedError<InvalidCompanion>()("InvalidCompanion", {
  companionID: Schema.optional(Schema.String),
  message: Schema.String,
}) {}

export type NotFound = NotFoundError

export class QueuedMessageConflict extends Schema.TaggedError<QueuedMessageConflict>()("QueuedMessageConflict", {
  messageID: MessageID,
}) {}

// The object itself is the receipt. Comparing message IDs alone cannot
// distinguish an interrupted attempt from a second claim of the same row.
export type QueuedClaim = Readonly<{ sessionID: SessionID; id: MessageID }>

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<Info[]>
  readonly create: (input?: {
    parentID?: SessionID
    title?: string
    agent?: string
    model?: Schema.Schema.Type<typeof Model>
    permission?: Permission.Ruleset
    workspaceID?: WorkspaceID
    soul?: string
    mode?: Mode
    companionID?: string
  }) => Effect.Effect<Info, InvalidSoul | InvalidCompanion | NotFound>
  readonly fork: (input: {
    sessionID: SessionID
    messageID?: MessageID
  }) => Effect.Effect<Info, InvalidCompanion | NotFound>
  readonly touch: (sessionID: SessionID) => Effect.Effect<void>
  readonly get: (id: SessionID) => Effect.Effect<Info, NotFound>
  readonly setTitle: (input: { sessionID: SessionID; title: string }) => Effect.Effect<void>
  readonly setArchived: (input: { sessionID: SessionID; time?: number | null }) => Effect.Effect<void>
  readonly setCompacting: (input: { sessionID: SessionID; time?: number | null }) => Effect.Effect<void>
  readonly setPermission: (input: { sessionID: SessionID; permission: Permission.Ruleset }) => Effect.Effect<void>
  readonly setRevert: (input: {
    sessionID: SessionID
    revert: Info["revert"]
    summary: Info["summary"]
  }) => Effect.Effect<void>
  readonly clearRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly setSummary: (input: { sessionID: SessionID; summary: Info["summary"] }) => Effect.Effect<void>
  readonly diff: (sessionID: SessionID) => Effect.Effect<Snapshot.FileDiff[]>
  /**
   * 261114 Red 消息树分支：新消息统一接线口（所有新建消息必经，禁止直接
   * updateMessage 创建——裸行没有树指针，链走在那里断掉、上下文静默截断）。
   * 接线 = appendBranch 的线性特例：接到当前可见链尾（延迟送达的消息
   * 不一定是库内创建时间最新的一条），旧尾 selectedChildID 改指新消息。首次
   * 接线前把整条历史物化为显式指针（幂等，只写变更行）。
   */
  readonly appendMessage: <T extends MessageV2.Info>(msg: T) => Effect.Effect<T>
  readonly messages: (input: { sessionID: SessionID; limit?: number; attachments?: "reference" }) => Effect.Effect<MessageV2.WithParts[], NotFound>
  readonly children: (parentID: SessionID) => Effect.Effect<Info[]>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, NotFound>
  readonly updateMessage: <T extends MessageV2.Info>(msg: T) => Effect.Effect<T>
  readonly claimQueuedMessage: (sessionID: SessionID, recovery?: Recovery.Run) => Effect.Effect<QueuedClaim | undefined>
  readonly acknowledgeQueuedMessage: (claim: QueuedClaim) => Effect.Effect<void, QueuedMessageConflict | NotFoundError>
  readonly releaseQueuedMessage: (claim: QueuedClaim) => Effect.Effect<void>
  readonly deliverQueuedMessage: (input: {
    sessionID: SessionID
    messageID: MessageID
  }) => Effect.Effect<void, QueuedMessageConflict | NotFoundError>
  readonly editQueuedMessage: (input: {
    sessionID: SessionID
    messageID: MessageID
    text: string
  }) => Effect.Effect<MessageV2.WithParts, QueuedMessageConflict | NotFoundError>
  readonly cancelQueuedMessage: (input: {
    sessionID: SessionID
    messageID: MessageID
  }) => Effect.Effect<void, QueuedMessageConflict | NotFoundError>
  // 261031 Red 引导领取：loop 组装前把全部 pending_steer 转 steer（与编辑互斥走 queueLock）。
  readonly promotePendingSteer: (sessionID: SessionID) => Effect.Effect<MessageID | undefined>
  readonly removeMessage: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageID>
  readonly removePart: (input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) => Effect.Effect<PartID>
  readonly getPart: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
  }) => Effect.Effect<MessageV2.Part | undefined>
  readonly readWindow?: ReturnType<typeof createLiveWindow>["read"]
  readonly updatePart: <T extends MessageV2.Part>(part: T) => Effect.Effect<T>
  readonly updatePartDelta: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
    field: string
    delta: string
  }) => Effect.Effect<void>
  /** Finds the first message matching the predicate, searching newest-first. */
  readonly findMessage: (
    sessionID: SessionID,
    predicate: (msg: MessageV2.WithParts) => boolean,
  ) => Effect.Effect<Option.Option<MessageV2.WithParts>, NotFound>
  /** Returns a base64url cursor pointing just before the latest compaction message, or undefined if none exists. */
  readonly latestCompactionCursor: (sessionID: SessionID) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Session") {}

export const use = serviceUse(Service)

export type Patch = Types.DeepMutable<SyncEvent.Event<typeof Event.Updated>["data"]["info"]>

const db = <T>(fn: (d: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never) => T) =>
  Effect.sync(() => Database.use(fn))

export const layer: Layer.Layer<
  Service,
  never,
  BackgroundJob.Service | Bus.Service | Storage.Service | SyncEvent.Service | RuntimeFlags.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const bus = yield* Bus.Service
    const storage = yield* Storage.Service
    const sync = yield* SyncEvent.Service
    const flags = yield* RuntimeFlags.Service
    // 领取队列消息时需要在 queueLock 内再拿 appendLock，两个作用域必须独立。
    const liveWindow = createLiveWindow()
    const { withLock: queueLock } = createKeyedLock<SessionID>()
    const queuedReservations = new Map<SessionID, { claim: QueuedClaim; owner?: RunOwner }>()
    const reserve = (sessionID: SessionID, id: MessageID, owner?: RunOwner) => {
      const claim = Object.freeze({ sessionID, id })
      queuedReservations.set(sessionID, { claim, owner })
      return claim
    }

    const createNext = Effect.fn("Session.createNext")(function* (input: {
      id?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      parentID?: SessionID
      workspaceID?: WorkspaceID
      directory: string
      path?: string
      permission?: Permission.Ruleset
      soul?: string
      soulBodyHash?: string
      partner?: WorkspacePartner.Snapshot
      mode?: Mode
      companionID?: string
    }) {
      const ctx = yield* InstanceState.context
      const result: Info = {
        id: SessionID.descending(input.id),
        slug: Slug.create(),
        version: InstallationVersion,
        projectID: ctx.project.id,
        directory: input.directory,
        path: input.path,
        workspaceID: input.workspaceID,
        parentID: input.parentID,
        title: input.title ?? createDefaultTitle(!!input.parentID),
        agent: input.mode === "chat" && input.companionID && !input.parentID
          ? companionSelection(input.agent) : input.agent,
        client: flags.client,
        soul: input.soul,
        soulBodyHash: input.soulBodyHash,
        mode: input.mode ?? "code",
        companionID: input.companionID,
        model: input.model,
        permission: input.permission ? [...input.permission] : undefined,
        cost: 0,
        tokens: EmptyTokens,
        time: {
          created: Date.now(),
          updated: Date.now(),
        },
      }
      log.info("created", result)

      if (input.partner) yield* storage.write(["session_partner", result.id], input.partner).pipe(Effect.orDie)
      yield* sync.run(Event.Created, { sessionID: result.id, info: result })
      const pluginOpt = yield* Effect.serviceOption(Plugin.Service)
      if (Option.isSome(pluginOpt)) {
        yield* pluginOpt.value
          .trigger(
            "session.start",
            {
              sessionID: result.id,
              agent: result.agent,
              model: result.model ? { providerID: result.model.providerID, modelID: result.model.id } : undefined,
              soul: result.soul,
            },
            {},
          )
          .pipe(Effect.catch(() => Effect.void))
      }

      if (!flags.experimentalWorkspaces) {
        // This only exist for backwards compatibility. We should not be
        // manually publishing this event; it is a sync event now
        yield* bus.publish(Event.Updated, {
          sessionID: result.id,
          info: result,
        })
      }

      return result
    })

    const get = Effect.fn("Session.get")(function* (id: SessionID) {
      const row = yield* db((d) => d.select().from(SessionTable).where(eq(SessionTable.id, id)).get())
      if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
      return fromRow(row)
    })

    const list = Effect.fn("Session.list")(function* (input?: ListInput) {
      if (input?.scope === "global") {
        return Array.from(
          listGlobal({
            directory: input.directory,
            roots: input.roots,
            start: input.start,
            cursor: input.cursor,
            archivedOnly: input.archivedOnly,
            mode: input.mode,
            search: input.search,
            limit: input.limit,
            withUserMessages: input.withUserMessages,
          }),
        )
      }
      if (input?.scope !== "project" && input?.directory && input.path === undefined) {
        return Array.from(
          listGlobal({
            directory: input.directory,
            roots: input.roots,
            start: input.start,
            cursor: input.cursor,
            archivedOnly: input.archivedOnly,
            mode: input.mode,
            search: input.search,
            limit: input.limit,
            withUserMessages: input.withUserMessages,
          }),
        )
      }
      const ctx = yield* InstanceState.context
      return Array.from(
        listByProject({ projectID: ctx.project.id, experimentalWorkspaces: flags.experimentalWorkspaces, ...input }),
      )
    })

    const children = Effect.fn("Session.children")(function* (parentID: SessionID) {
      const rows = yield* db((d) =>
        d
          .select()
          .from(SessionTable)
          .where(and(eq(SessionTable.parent_id, parentID)))
          .all(),
      )
      return rows.map(fromRow)
    })

    const remove: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
      // 260704 Red 删除不存在的 session 时静默返回，避免级联删除或重复删除时 404
      const session = yield* get(sessionID).pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)))
      if (!session) return
      try {
        // `remove` needs to work in all cases, such as broken sessions that
        // run cleanup without instance state.
        const hasInstance = yield* InstanceState.directory.pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        )

        if (hasInstance) yield* cancelBackgroundJobs(background, sessionID)
        yield* Effect.promise(() => ShellJobs.endSession(sessionID))
        const kids = yield* children(sessionID)
        for (const child of kids) {
          yield* remove(child.id)
        }

        yield* sync.run(Event.Deleted, { sessionID, info: session }, { publish: hasInstance })
        liveWindow.forget(sessionID)
        const pluginOpt = yield* Effect.serviceOption(Plugin.Service)
        if (Option.isSome(pluginOpt)) {
          yield* pluginOpt.value
            .trigger("session.end", { sessionID, reason: "removed" }, {})
            .pipe(Effect.catch(() => Effect.void))
        }
        yield* sync.remove(sessionID)
        // 260904 cc storage 里那份 session_diff/<id>.json 跟着删——此前从不清理，本机 615 个文件里 186 个（22MB）是已删会话的孤儿
        yield* storage.remove(["session_diff", sessionID]).pipe(Effect.ignore)
        yield* storage.remove(["session_partner", sessionID]).pipe(Effect.ignore)
        // 261118 Red 用户主动删除会话不走 evictor 的 dropSession，pin（v3 起含完整私人对话 parts）会残留。
        // 与 session_diff 并列清理：pin 路径含 sanitize，drop 是 fire-and-forget，失败留孤儿无害。
        yield* Effect.sync(() => PromptPin.drop(sessionID))
      } catch (e) {
        log.error(e)
      }
    })

    const writeMessage = <T extends MessageV2.Info>(msg: T, mode: "append" | "update"): Effect.Effect<T> =>
      Effect.gen(function* () {
        // 261114 Red 树指针合并保护：整包写者的内存副本可能没有别的写者后来
        // json_set 进来的 selectedChildID/parentID（流式 assistant 的 processor
        // 收尾写、steer/queued 的 delivery 翻转）——直接整包落库会把指针抹掉，
        // 链从这条消息断开、后续全部不可达（steer 测试实测）。落库前把库里的
        // 指针合并回来；写者自己带的新值优先（分支改选走 appendBranch/selectVersion）。
        const stored = Database.use((db) =>
          db.select({ data: MessageTable.data }).from(MessageTable).where(eq(MessageTable.id, msg.id)).get(),
        )
        // /init 可以沿用已落库的用户消息 ID。已有行只更新原位，不能把链尾接回自己或祖先。
        // queued/pending_steer 在 claim/promote 时才接线；assistant 的 parentID 指触发它的用户。
        const parent =
          mode === "append" && !stored && !(msg.role === "user" && MessageV2.isPendingDelivery(msg.delivery))
            ? resolveChainTail(msg.sessionID)
            : undefined
        if (parent && msg.role === "user") msg.parentID = parent.id
        if (stored) {
          const prev = stored.data as MessageV2.Info
          const mutable = msg as { selectedChildID?: MessageID; parentID?: MessageID }
          const prevSel = (prev as { selectedChildID?: MessageID }).selectedChildID
          if (prevSel !== undefined && mutable.selectedChildID === undefined) {
            mutable.selectedChildID = prevSel
          }
          const prevParent = (prev as { parentID?: MessageID }).parentID
          if (prevParent !== undefined && mutable.parentID === undefined && msg.role === "user") {
            mutable.parentID = prevParent
          }
        }
        // 先落带父指针的完整新行，再接尾边。写入中断最多留下孤儿行，不产生悬空指针。
        yield* sync.run(MessageV2.Event.Updated, { sessionID: msg.sessionID, info: msg })
        if (parent) linkTail(parent.id, msg.id)
        return msg
      }).pipe(Effect.withSpan(mode === "append" ? "Session.appendMessage" : "Session.updateMessage"))

    const updateMessage = <T extends MessageV2.Info>(msg: T) => writeMessage(msg, "update")

    // 261031 Red 待消费消息 = queued（排队）或 pending_steer（忙碌引导）——两者都允许
    // 编辑/撤回/送达；steer 及之后的状态不可改，编辑明确冲突不悄悄改历史。
    const queuedMessage = Effect.fn("Session.queuedMessage")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      const held = queuedReservations.get(input.sessionID)
      if (expired(held?.owner, input.sessionID)) queuedReservations.delete(input.sessionID)
      else if (held?.claim.id === input.messageID)
        return yield* new QueuedMessageConflict({ messageID: input.messageID })
      const message = yield* MessageV2.get(input)
      if (message.info.role !== "user" || !MessageV2.isPendingDelivery(message.info.delivery))
        return yield* new QueuedMessageConflict({ messageID: input.messageID })
      return message
    })

    // 261007 Red 领取只占用内存 reservation；只有收到真实模型响应后才写 delivered，
    // 进程中断会让持久 queued 状态留给下一次显式 loop。
    const claimQueuedMessage: Interface["claimQueuedMessage"] = Effect.fn("Session.claimQueuedMessage")(
      function* (sessionID, recovery) {
        return yield* queueLock(sessionID)(
          Effect.gen(function* () {
            const owner = yield* RunOwner
            if (expired(owner, sessionID)) {
              log.debug("queue.expired", { phase: "claim" })
              return
            }
            if (expired(queuedReservations.get(sessionID)?.owner, sessionID)) queuedReservations.delete(sessionID)
            if (recovery) {
              const user = Recovery.resumeTarget(recovery)
              if (sessionID !== recovery.session_id || queuedReservations.has(sessionID) || !user)
                throw new Error("Recovery ticket is no longer current")
              // The interrupted turn is already linked. Never rewire it or take a different FIFO item.
              if (user.delivery !== "queued") return
              return reserve(sessionID, recovery.user_id, owner)
            }
            if (queuedReservations.has(sessionID)) return
            const row = Database.use((db) =>
              db
                .select()
                .from(MessageTable)
                .where(
                  and(
                    eq(MessageTable.session_id, sessionID),
                    sql`json_extract(${MessageTable.data}, '$.delivery') = 'queued'`,
                  ),
                )
                .orderBy(MessageTable.time_created, MessageTable.id)
                .limit(1)
                .get(),
            )
            if (!row) return
            const message = row.data as MessageV2.User
            const messageID = MessageID.make(row.id)
            // 261114 Red 排队消息提交时故意不接线（appendMessage），在 claim 的
            // 回合边界接到当时的链尾——此刻没有流式写者，接线位置即逻辑位置。
            yield* appendLock(sessionID)(
              // Database.use 抛错按缺陷炸（die）：接线失败响得越早越好
              Effect.sync(() => {
                if (!expired(owner, sessionID)) wireToChainTail(sessionID, messageID, message)
              }),
            )
            if (expired(owner, sessionID)) return
            log.info("queue.claimed", { sessionID, messageID })
            return reserve(sessionID, messageID, owner)
          }),
        )
      },
    )

    const acknowledgeQueuedMessage: Interface["acknowledgeQueuedMessage"] = Effect.fn(
      "Session.acknowledgeQueuedMessage",
    )(function* (claim) {
      const { sessionID, id: messageID } = claim
      yield* queueLock(sessionID)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const held = queuedReservations.get(sessionID)
            if (held?.claim !== claim || expired(held.owner, sessionID)) {
              log.debug("queue.expired", { phase: "acknowledge" })
              return yield* new QueuedMessageConflict({ messageID })
            }
            const message = yield* MessageV2.get({ sessionID, messageID })
            if (message.info.role !== "user" || message.info.delivery !== "queued" || expired(held.owner, sessionID))
              return yield* new QueuedMessageConflict({ messageID })
            yield* updateMessage({ ...message.info, delivery: "delivered" })
            queuedReservations.delete(sessionID)
            log.info("queue.delivered", { sessionID, messageID })
          }),
        ),
      )
    })

    const releaseQueuedMessage: Interface["releaseQueuedMessage"] = Effect.fn("Session.releaseQueuedMessage")(
      function* (claim) {
        yield* queueLock(claim.sessionID)(
          Effect.sync(() => {
            if (queuedReservations.get(claim.sessionID)?.claim !== claim) return
            queuedReservations.delete(claim.sessionID)
            log.info("queue.released", { sessionID: claim.sessionID, messageID: claim.id })
          }),
        )
      },
    )

    const deliverQueuedMessage: Interface["deliverQueuedMessage"] = Effect.fn("Session.deliverQueuedMessage")(
      function* (input) {
        yield* queueLock(input.sessionID)(
          Effect.gen(function* () {
            const message = yield* queuedMessage(input)
            // 261114 Red 同 claim/promote：排队消息提交时不接线，送达边界接
            yield* appendLock(input.sessionID)(
              Effect.sync(() => wireToChainTail(input.sessionID, input.messageID, message.info)),
            )
            yield* updateMessage({ ...message.info, delivery: "steer" })
          }),
        )
      },
    )

    const editQueuedMessage: Interface["editQueuedMessage"] = Effect.fn("Session.editQueuedMessage")(function* (input) {
      return yield* queueLock(input.sessionID)(
        Effect.gen(function* () {
          const message = yield* queuedMessage(input)
          const part = message.parts.find(
            (part): part is MessageV2.TextPart => part.type === "text" && !part.synthetic && !part.ignored,
          )
          if (!part) return yield* new QueuedMessageConflict({ messageID: input.messageID })
          yield* updatePart({ ...part, text: input.text })
          return {
            ...message,
            parts: message.parts.map((item) => (item.id === part.id ? { ...part, text: input.text } : item)),
          }
        }),
      )
    })

    const cancelQueuedMessage: Interface["cancelQueuedMessage"] = Effect.fn("Session.cancelQueuedMessage")(
      function* (input) {
        yield* queueLock(input.sessionID)(
          Effect.gen(function* () {
            yield* queuedMessage(input)
            yield* sync.run(MessageV2.Event.Removed, input)
          }),
        )
      },
    )

    // 261031 Red 引导领取：下一个模型请求组装前把该会话全部 pending_steer 转 steer。
    // 与编辑/撤回共用 queueLock 串行——领取后普通编辑明确冲突（steer 不可改），
    // 编辑先落盘则领取转发的是编辑后的文本。返回最后一条领取的消息 ID（无则 undefined）。
    const promotePendingSteer: Interface["promotePendingSteer"] = Effect.fn("Session.promotePendingSteer")(
      function* (sessionID) {
        return yield* queueLock(sessionID)(
          Effect.gen(function* () {
            if (expired(yield* RunOwner, sessionID)) return
            const rows = Database.use((db) =>
              db
                .select()
                .from(MessageTable)
                .where(
                  and(
                    eq(MessageTable.session_id, sessionID),
                    sql`json_extract(${MessageTable.data}, '$.delivery') = 'pending_steer'`,
                  ),
                )
                .orderBy(MessageTable.time_created, MessageTable.id)
                .all(),
            )
            let last: MessageID | undefined
            for (const row of rows) {
              const message = row.data as MessageV2.User
              const messageID = MessageID.make(row.id)
              // 261114 Red 同 claim：pending_steer 在领取边界接线
              yield* appendLock(sessionID)(
                Effect.sync(() => wireToChainTail(sessionID, messageID, message)),
              )
              // 翻转前重读：上面的接线 json_set 了 parentID，陈旧副本整包重写会抹掉它
              const fresh = yield* MessageV2.get({ sessionID, messageID }).pipe(Effect.orDie)
              if (fresh.info.role !== "user") continue
              yield* updateMessage({ ...fresh.info, delivery: "steer" })
              last = messageID
            }
            if (last) log.info("steer.promoted", { sessionID, count: rows.length, messageID: last })
            return last
          }),
        )
      },
    )

    const updatePart = <T extends MessageV2.Part>(part: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        // Mask before sync.run: the event log and live subscribers see the
        // original event, independently of the part table projector.
        const visible = ComputerPrivacy.publicPart(part)
        yield* sync.run(MessageV2.Event.PartUpdated, {
          sessionID: part.sessionID,
          part: structuredClone(visible),
          time: Date.now(),
        })
        liveWindow.reset(visible)
        return visible
      }).pipe(Effect.withSpan("Session.updatePart"))

    const getPart: Interface["getPart"] = Effect.fn("Session.getPart")(function* (input) {
      return MessageV2.getPart(input)
    })

    const create = Effect.fn("Session.create")(function* (input?: {
      parentID?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      permission?: Permission.Ruleset
      workspaceID?: WorkspaceID
      soul?: string
      mode?: Mode
      companionID?: string
    }) {
      const ctx = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      const parent = input?.parentID ? yield* get(input.parentID) : undefined
      const mode = parent?.mode ?? input?.mode ?? "code"
      const companionID = parent?.companionID ?? input?.companionID
      if (parent && input?.mode !== undefined && input.mode !== (parent.mode ?? "code"))
        return yield* new InvalidCompanion({
          companionID,
          message: "A child session inherits its parent's product mode",
        })
      if (parent && input?.companionID !== undefined && input.companionID !== parent.companionID)
        return yield* new InvalidCompanion({ companionID, message: "A child session inherits its parent's companion" })
      if (mode === "code" && companionID !== undefined)
        return yield* new InvalidCompanion({ companionID, message: "A companion can only be bound to a Chat session" })
      if (mode === "chat" && !companionID)
        return yield* new InvalidCompanion({ message: "A Chat session requires a companion" })
      if (mode === "chat" && !parent && input?.agent && input.agent !== "build" && !isCompanionAgent(input.agent))
        return yield* new InvalidCompanion({ companionID, message: "Choose RedMind or Auto for a companion conversation" })
      const companion = mode === "chat" && !parent ? yield* resolveCompanion(companionID!) : undefined
      if (companion && path.relative(companion.directory, ctx.directory) !== "")
        return yield* new InvalidCompanion({ companionID, message: "Open Chat in the companion's personal workspace" })
      const boundSoul = companion?.soulID ?? (mode === "chat" ? parent?.soul : undefined)
      if (mode === "chat" && input?.soul !== undefined && input.soul !== boundSoul)
        return yield* new InvalidCompanion({ companionID, message: "A Chat session keeps its companion's Soul" })
      let soulInfo: SoulInfo | undefined
      let partner: WorkspacePartner.Snapshot | undefined
      if (companion) {
        soulInfo = yield* withCompanion(companion.id, (service) => service.getSoul(companion.id))
        if (soulInfo?.id !== companion.soulID)
          return yield* new InvalidCompanion({
            companionID,
            message: `The companion's Soul is unavailable: ${companion.soulID}`,
          })
      } else if (!parent) {
        partner = yield* WorkspacePartner.create(projectRoot(ctx))
      } else if (mode === "code") {
        partner = yield* WorkspacePartner.restore(storage, parent.id)
        if (partner && path.relative(partner.root, projectRoot(ctx)))
          partner = partner.version === 2 ? WorkspacePartner.blank(projectRoot(ctx)) : undefined
      }
      const soulBodyHash =
        (parent && partner?.seedHash) ??
        parent?.soulBodyHash ??
        (soulInfo && Buffer.byteLength(soulInfo.content, "utf8") <= MAX_SOUL_BYTES
          ? saveSoulVersion(soulInfo)
          : undefined)
      return yield* createNext({
        parentID: input?.parentID,
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        title: input?.title,
        agent: input?.agent,
        model: input?.model,
        permission: input?.permission,
        workspaceID: input?.workspaceID ?? workspace,
        soul: parent?.soul ?? soulInfo?.id,
        soulBodyHash,
        partner,
        mode,
        companionID,
      })
    })

    const fork = Effect.fn("Session.fork")(function* (input: { sessionID: SessionID; messageID?: MessageID }) {
      const ctx = yield* InstanceState.context
      const original = yield* get(input.sessionID)
      if (original.mode === "chat") {
        if (!original.companionID)
          return yield* new InvalidCompanion({ message: "The Chat session has no companion binding" })
        const companion = yield* resolveCompanion(original.companionID)
        if (path.relative(companion.directory, ctx.directory) !== "" || companion.soulID !== original.soul)
          return yield* new InvalidCompanion({
            companionID: original.companionID,
            message: "Fork Chat in its companion's personal workspace with the same Soul",
          })
      }
      const title = getForkedTitle(original.title)
      const partner = original.mode === "chat" ? undefined : yield* WorkspacePartner.restore(storage, original.id)
      if (partner && path.relative(partner.root, projectRoot(ctx)))
        return yield* new NotFoundError({ message: "Fork a workspace partner session in its original project" })
      const session = yield* createNext({
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        workspaceID: original.workspaceID,
        title,
        soul: original.soul,
        soulBodyHash: original.soulBodyHash,
        partner,
        mode: original.mode,
        companionID: original.companionID,
      })
      const msgs = yield* messages({ sessionID: input.sessionID })
      // 260814 Red 截断边界改 compareTime（ID 48 位编码 795 天回绕后字典序失真）。
      // msgs 按 created 升序，target 不存在（已被裁剪）时不截断、复制全部。
      const target = input.messageID ? msgs.find((msg) => msg.info.id === input.messageID) : undefined
      const idMap = new Map<string, MessageID>()

      for (const msg of msgs) {
        if (target && MessageV2.compareTime(msg.info, target.info) >= 0) break
        const newID = MessageID.ascending()
        idMap.set(msg.info.id, newID)

        const parentID = msg.info.role === "assistant" && msg.info.parentID ? idMap.get(msg.info.parentID) : undefined
        // 261114 Red 树字段不随 fork 带过去：msgs 已是可见路径（线性化），源会话的
        // 指针在 fork 里是悬空引用；fork 保持线性会话，首写时经 appendMessage 物化。
        const cloned = yield* updateMessage(
          (() => {
            const info = { ...msg.info, sessionID: session.id, id: newID }
            delete (info as { selectedChildID?: unknown }).selectedChildID
            if (msg.info.role === "user") delete (info as { parentID?: unknown }).parentID
            else if (parentID) (info as { parentID?: MessageID | undefined }).parentID = parentID
            return info as MessageV2.Info
          })(),
        )

        for (const part of msg.parts) {
          const p: MessageV2.Part = {
            ...part,
            id: PartID.ascending(),
            messageID: cloned.id,
            sessionID: session.id,
          }
          if (p.type === "compaction" && p.tail_start_id) {
            p.tail_start_id = idMap.get(p.tail_start_id)
          }
          // A fork owns its copy even after the source session is deleted.
          if (p.type === "tool" && p.state.status === "completed" && p.state.attachments?.length) {
            p.state = {
              ...p.state,
              attachments: p.state.attachments.map((file) => ({
                ...file, id: PartID.ascending(), sessionID: session.id, messageID: cloned.id,
              })),
            }
          }
          yield* updatePart(p)
        }
      }
      // 261010 Red 原生压缩账本跟随 fork：只有源消息全部被克隆的块才复制过去，
      // 溯源与消费 ID 重映射到新会话；部分覆盖的块留在父会话，不半拷贝。
      ContextCompaction.clone(input.sessionID, session.id, idMap)
      return session
    })

    const patch = (sessionID: SessionID, info: Patch) => sync.run(Event.Updated, { sessionID, info })

    const touch = Effect.fn("Session.touch")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() } })
    })

    const setTitle = Effect.fn("Session.setTitle")(function* (input: { sessionID: SessionID; title: string }) {
      yield* patch(input.sessionID, { title: input.title })
    })

    const setArchived = Effect.fn("Session.setArchived")(function* (input: {
      sessionID: SessionID
      time?: number | null
    }) {
      yield* patch(input.sessionID, { time: { archived: input.time } })
      if (input.time != null) yield* Effect.promise(() => ShellJobs.endSession(input.sessionID))
    })

    // 260824 cc time.compacting 的**生产者**。此前全仓只有搬运（序列化 :147、投影、JSON 迁移）
    // 与消费（TUI 侧边栏状态、GUI 看板「压缩中」徽标），从来没有任何代码给它赋过值 ——
    // 两端的"压缩中"因此永远不亮。Patch schema（:313）连清空用的 NullOr 都早就留好了，
    // 说明当初就打算写，只是落地时漏了。
    const setCompacting = Effect.fn("Session.setCompacting")(function* (input: {
      sessionID: SessionID
      time?: number | null
    }) {
      yield* patch(input.sessionID, { time: { compacting: input.time } })
    })

    const setPermission = Effect.fn("Session.setPermission")(function* (input: {
      sessionID: SessionID
      permission: Permission.Ruleset
    }) {
      yield* patch(input.sessionID, { permission: [...input.permission], time: { updated: Date.now() } })
    })

    const setRevert = Effect.fn("Session.setRevert")(function* (input: {
      sessionID: SessionID
      revert: Info["revert"]
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { summary: input.summary, time: { updated: Date.now() }, revert: input.revert })
    })

    const clearRevert = Effect.fn("Session.clearRevert")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() }, revert: null })
    })

    const setSummary = Effect.fn("Session.setSummary")(function* (input: {
      sessionID: SessionID
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { time: { updated: Date.now() }, summary: input.summary })
    })

    const diff = Effect.fn("Session.diff")(function* (sessionID: SessionID) {
      return yield* storage
        .read<Snapshot.FileDiff[]>(["session_diff", sessionID])
        .pipe(Effect.orElseSucceed((): Snapshot.FileDiff[] => []))
    })

    // 261114 Red 排队消息与 steer 可并发提交，父指针的读改写必须原子（两个并发
    // appendMessage 会都读到同一叶、后者覆盖前者的 selectedChildID，前者从链上
    // 掉队——线性模型下无害的并发在树模型下是丢消息）。
    const { withLock: appendLock } = createKeyedLock<SessionID>()

    // 261114 Red 在线判定：delivery 不是 queued/pending_steer 的消息才参与链。
    // json_extract 判 NULL 按在线算（IFNULL 兜底——无 delivery 字段与「非这两个
    // 值」等价）。物化全量读用 onlineOnlySql（排队/待领行的逻辑位置在接线时才定，
    // 不参与物化）；链尾探测用 chainMemberSql——已接线的排队行（claim 边界补了
    // parentID、前驱 sel 已指向它）已经在链上，是合法链尾：acknowledge 要到模型
    // 响应发出才把 queued 翻成 delivered，本回合 assistant 的接线若把它排除，
    // 尾边会被改写到别处、排队消息从链上掉队。
    // detached（revert.cleanup 分岛标记，裸 json_set 不进 schema）的弃岛行对写入
    // 侧同样隐形——岛在时序上更新，探测不排除它会把新分支挂到弃岛叶上。
    const detachedSql = sql`IFNULL(json_extract(${MessageTable.data}, '$.detached'), 0) = 0`
    const onlineOnlySql = sql`IFNULL(json_extract(${MessageTable.data}, '$.delivery'), '') NOT IN ('queued', 'pending_steer') AND ${detachedSql}`
    const chainMemberSql = sql`(${onlineOnlySql} OR json_extract(${MessageTable.data}, '$.parentID') IS NOT NULL) AND ${detachedSql}`

    /**
     * 尾边接线：tail.selectedChildID = messageID。json_set 而非整包重写：
     * 外科手术式更新不吞同一行上其他写者的字段。
     */
    const linkTail = (tailID: MessageID, messageID: MessageID) =>
      Database.use((db) => {
        db.run(
          sql`UPDATE ${MessageTable} SET data = json_set(${MessageTable.data}, '$.selectedChildID', ${messageID}) WHERE ${MessageTable.id} = ${tailID}`,
        )
      })

    const selectedChild = sql<MessageID | null>`json_extract(${MessageTable.data}, '$.selectedChildID')`

    /**
     * 链尾解析 + 物化门：新消息接在已选路径的末端，不覆盖已送达的后继。
     * 快路径 2 行探测：尾边显式接线（prev.selectedChildID = tail.id）即全链已
     * 物化——物化契约是「首写全量物化、此后每次接线只推进尾边」，尾边在 ⇒
     * 链下全在；无前驱（单行会话）同理。否则全量读 + 一次性物化（升级后/
     * 存量会话首写必经，幂等，只写变更行）。
     * 旧版门判「tail 自身带树字段」：链尾 assistant 按定义无 selectedChildID
     * （后继还不存在），门永远打开，每次追加都全量读——被本探测替代。
     * ⚠️ InfoData 陷阱（实测炸过）：喂树函数前必须水合 id/sessionID（data
     * JSON 是 Omit<id|sessionID>，裸 row.data 让指针派生全 undefined，物化整轮
     * 静默空转）。
     */
    const resolveChainTail = (sessionID: SessionID): { id: MessageID } | undefined =>
      Database.use((db) => {
        const probe = db
          .select({
            id: MessageTable.id,
            child: selectedChild,
            role: sql<MessageV2.Info["role"]>`json_extract(${MessageTable.data}, '$.role')`,
            // json_type 区分缺失字段与显式 JSON null，只有缺失的旧记录需要补父指针。
            parentType: sql<string | null>`json_type(${MessageTable.data}, '$.parentID')`,
          })
          .from(MessageTable)
          .where(and(eq(MessageTable.session_id, sessionID), chainMemberSql))
          .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
          .limit(2)
          .all()
        const tail = probe[0]
        if (!tail) return undefined
        // 中断前的插话可能在更新的用户消息之后才接线。只跟随这个乱序后缀，
        // 不扫描整个会话；已分离的旧分支不能作为新消息的父节点。
        if (tail.child) {
          let id = tail.id
          let next: MessageID | null = tail.child
          const seen = new Set([id])
          while (next) {
            if (seen.has(next)) throw new Error(`Cycle in selected message chain: ${next}`)
            const row = db
              .select({ child: selectedChild })
              .from(MessageTable)
              .where(and(eq(MessageTable.id, next), eq(MessageTable.session_id, sessionID), chainMemberSql))
              .get()
            if (!row) break
            seen.add(next)
            id = next
            next = row.child
          }
          return { id }
        }
        const prev = probe[1]
        const tailEdgeWired = prev === undefined || prev.child === tail.id
        if (tailEdgeWired) {
          // 旧写入方损伤修复：appendMessage 曾先接线后落库，parentID 的 json_set
          // 打在尚未落库的行上（0 行生效），链尾 user 落库即缺树父。尾边在 ⇒
          // prev 就是链上前驱，只补这一行，不触发全量物化。
          if (prev && tail.role === "user" && tail.parentType === null) {
            db.run(
              sql`UPDATE ${MessageTable} SET data = json_set(${MessageTable.data}, '$.parentID', ${prev.id}) WHERE ${MessageTable.id} = ${tail.id}`,
            )
          }
        } else {
          const rows = db
            .select({ id: MessageTable.id, data: MessageTable.data })
            .from(MessageTable)
            .where(and(eq(MessageTable.session_id, sessionID), onlineOnlySql))
            .orderBy(MessageTable.time_created, MessageTable.id)
            .all()
          const nodes = rows.map((row) => ({
            id: MessageID.make(row.id),
            info: { ...(row.data as MessageV2.Info), id: MessageID.make(row.id), sessionID } as MessageV2.Info,
          }))
          for (const node of materialize(nodes)) {
            db.update(MessageTable).set({ data: node.info }).where(eq(MessageTable.id, node.id)).run()
          }
        }
        return { id: MessageID.make(tail.id) }
      })

    /**
     * 接线原语（claim/promote/deliver 边界）：把【已落库】的 messageID 接到当前
     * 链尾。排队消息在提交时故意不接线（appendMessage 落裸行），到回合边界
     * 再接：那时没有流式写者，接线位置即逻辑位置（assistant 由 processor 整包
     * 重写，旁路写者的字段会被下一次整包写吞掉，json_set 也一样）。
     */
    const wireToChainTail = (
      sessionID: SessionID,
      messageID: MessageID,
      message: Pick<MessageV2.User, "parentID" | "selectedChildID">,
    ) => {
      // 收到回执前取消只释放 reservation，不撤销已接好的边。重领不得把原节点接成环。
      if (message.parentID || message.selectedChildID) return
      const tail = resolveChainTail(sessionID)
      if (!tail || tail.id === messageID) return
      linkTail(tail.id, messageID)
      Database.use((db) => {
        db.run(
          sql`UPDATE ${MessageTable} SET data = json_set(${MessageTable.data}, '$.parentID', ${tail.id}) WHERE ${MessageTable.id} = ${messageID}`,
        )
      })
    }

    const appendMessage = <T extends MessageV2.Info>(msg: T): Effect.Effect<T> =>
      appendLock(msg.sessionID)(writeMessage(msg, "append"))

    const messages: Interface["messages"] = Effect.fn("Session.messages")(function* (input) {
      if (input.limit) {
        // 261114 Red limit 路径不走树投影：分岛不变量（任一时刻每个分叉点恰一条未
        //   detach 链，revert.cleanup 与 branch.select 共同维持）使平面读天然等于可见
        //   路径——岛的时序后缀被 page 的 detached WHERE 排除，limit 返回的尾段就是
        //   当前分支的尾段。messages-pagination 套件有判别性用例钉住。
        return (yield* MessageV2.page({ sessionID: input.sessionID, limit: input.limit, attachments: input.attachments })).items
      }

      const size = 50
      const result = [] as MessageV2.WithParts[]
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.page({ sessionID: input.sessionID, limit: size, before, attachments: input.attachments })
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item) result.push(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      // 261114 Red 消息树分支：线性历史（未物化）原序返回；物化树指针的会话沿
      //   selectedChildID 正向走链出可见路径。对存量数据两者恒等且零变更。
      //   弃岛行（revert.cleanup 分岛标记 detached）已在 page 层排除，走链天然
      //   只见当前分支。
      //   决策：docs/notes/implemented/feature/2026-11-14-message-tree-branching.md
      return visiblePath(result.reverse())
    })

    const removeMessage = Effect.fn("Session.removeMessage")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      yield* sync.run(MessageV2.Event.Removed, {
        sessionID: input.sessionID,
        messageID: input.messageID,
      })
      liveWindow.forget(input.sessionID, input.messageID)
      return input.messageID
    })

    const removePart = Effect.fn("Session.removePart")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
    }) {
      yield* sync.run(MessageV2.Event.PartRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
        partID: input.partID,
      })
      liveWindow.forget(input.sessionID, input.messageID, input.partID)
      return input.partID
    })

    const updatePartDelta = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
      field: string
      delta: string
    }) {
      const position = liveWindow.append(input)
      yield* bus.publish(MessageV2.Event.PartDelta, position ? { ...input, ...position } : input)
    })

    /** Finds the first message matching the predicate, searching newest-first. */
    const findMessage: Interface["findMessage"] = Effect.fn("Session.findMessage")(function* (sessionID, predicate) {
      const size = 50
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.page({ sessionID, limit: size, before })
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item && predicate(item)) return Option.some(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      return Option.none<MessageV2.WithParts>()
    })

    // 无压缩边界时也只查标记索引，避免读取每个历史分片的 JSON。
    const latestCompactionCursor: Interface["latestCompactionCursor"] = Effect.fn("Session.latestCompactionCursor")(
      function* (sessionID) {
        const row = Database.use((db) =>
          // CROSS JOIN keeps the sparse marker lookup ahead of the message lookup.
          db.get<{ time_created: number; id: MessageID }>(sql`
            SELECT ${MessageTable.time_created}, ${MessageTable.id}
            FROM ${PartTable} CROSS JOIN ${MessageTable}
            WHERE ${PartTable.session_id} = ${sessionID}
              AND ${MessageTable.id} = ${PartTable.message_id}
              AND ${MessageTable.session_id} = ${sessionID}
              AND IFNULL(json_extract(${MessageTable.data}, '$.detached'), 0) = 0
              AND json_extract(${PartTable.data}, '$.type') = 'compaction'
              AND json_extract(${PartTable.data}, '$.tail_start_id') IS NOT NULL
            ORDER BY ${MessageTable.time_created} DESC, ${MessageTable.id} DESC
            LIMIT 1
          `),
        )
        if (!row) return undefined
        return MessageV2.cursor.encode({ id: row.id, time: row.time_created })
      },
    )

    return Service.of({
      list,
      create,
      fork,
      touch,
      get,
      setTitle,
      setArchived,
      setCompacting,
      setPermission,
      setRevert,
      clearRevert,
      setSummary,
      diff,
      appendMessage,
      messages,
      children,
      remove,
      updateMessage,
      claimQueuedMessage,
      acknowledgeQueuedMessage,
      releaseQueuedMessage,
      deliverQueuedMessage,
      editQueuedMessage,
      cancelQueuedMessage,
      promotePendingSteer,
      removeMessage,
      removePart,
      updatePart,
      getPart,
      updatePartDelta,
      readWindow: liveWindow.read,
      findMessage,
      latestCompactionCursor,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(BackgroundJob.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(Storage.defaultLayer),
  Layer.provide(SyncEvent.defaultLayer),
  Layer.provide(RuntimeFlags.defaultLayer),
  Layer.provide(Soul.defaultLayer),
)

const resolveCompanion = Effect.fn("Session.resolveCompanion")(function* (id: string) {
  const profile = yield* withCompanion(id, (service) => service.get(id))
  if (!profile) return yield* new InvalidCompanion({ companionID: id, message: `Unknown companion: ${id}` })
  return profile
})

function withCompanion<A>(id: string, use: (service: Companion.Interface) => Effect.Effect<A, Companion.Error>) {
  return Effect.gen(function* () {
    const available = yield* Effect.serviceOption(Companion.Service)
    const service = Option.isSome(available)
      ? available.value
      : yield* Companion.Service.pipe(Effect.provide(Companion.defaultLayer))
    return yield* use(service).pipe(
      Effect.mapError((error) => new InvalidCompanion({ companionID: id, message: error.message })),
    )
  })
}

const cancelBackgroundJobs = Effect.fn("Session.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  yield* Effect.forEach(
    jobs.filter((job) => {
      if (job.status !== "running") return false
      if (job.id === sessionID) return true
      if (job.metadata?.sessionId === sessionID) return true
      return job.metadata?.parentSessionId === sessionID
    }),
    (job) => background.cancel(job.id),
    { concurrency: "unbounded", discard: true },
  )
})

// 261031 Red Windows 客户端可能混用两种分隔符，保持索引可用并匹配历史记录。
function directoryMatch(directory: string) {
  if (process.platform !== "win32") return eq(SessionTable.directory, directory)
  return inArray(SessionTable.directory, [directory.replaceAll("\\", "/"), directory.replaceAll("/", "\\")])
}

// 261205 Red 最近列表的「有过用户消息」判据：直接查持久化 message 行，不拿标题（首句/
// 旧默认 ISO 标题）、时间、token 或 response 计数猜。EXISTS 子查询只按 session_id 关联，
// 走 message_session_time_created_id_idx 的前缀；它必须进入 WHERE，在排序后的 LIMIT
// 截断之前过滤，否则空草稿会先占满窗口。false 是 true 的补集（用于复用已有空草稿），
// 不传保持旧行为。
function userMessagesCondition(db: TxOrDb, withUserMessages: boolean) {
  const query = db
    .select({ id: MessageTable.id })
    .from(MessageTable)
    .where(
      and(eq(MessageTable.session_id, SessionTable.id), sql`json_extract(${MessageTable.data}, '$.role') = 'user'`),
    )
  return withUserMessages ? exists(query) : notExists(query)
}

// Use the actual directory opened in Code, never the shared project ID,
// parent of a checkout, or the global/non-Git volume root.
export function usedCodeDirectory(target: string) {
  const candidates: string[] = []
  for (let dir = target; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!path.relative(Global.Path.home, dir)) break
    candidates.push(dir)
    if (process.platform === "win32") candidates.push(dir.replaceAll("\\", "/"))
  }
  if (!candidates.length) return
  return Database.use((db) => db.select({ directory: SessionTable.directory }).from(SessionTable)
    .where(and(
      inArray(SessionTable.directory, candidates),
      eq(SessionTable.mode, "code"),
      isNull(SessionTable.companion_id),
      isNull(SessionTable.parent_id),
      isNull(SessionTable.time_archived),
      // A draft, background receipt or pending message alone isn't a visit.
      exists(db.select({ id: MessageTable.id }).from(MessageTable)
        .innerJoin(PartTable, eq(PartTable.message_id, MessageTable.id))
        .where(and(
          eq(MessageTable.session_id, SessionTable.id),
          sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
          sql`coalesce(json_extract(${MessageTable.data}, '$.delivery'), '') not in ('queued', 'pending_steer')`,
          sql`json_extract(${PartTable.data}, '$.synthetic') is not 1`,
          sql`json_extract(${PartTable.data}, '$.ignored') is not 1`,
          sql`json_extract(${PartTable.data}, '$.type') in ('text', 'file')`,
        ))),
    ))
    .orderBy(sql`length(${SessionTable.directory}) desc`).limit(1).get()?.directory)
}

function* listByProject(
  input: ListInput & {
    projectID: ProjectID
    experimentalWorkspaces: boolean
  },
) {
  const conditions = [eq(SessionTable.project_id, input.projectID)]

  if (input.workspaceID) {
    conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  }
  if (input.path !== undefined) {
    if (input.path) {
      const conds = [eq(SessionTable.path, input.path), like(SessionTable.path, `${input.path}/%`)]

      conditions.push(
        input.directory
          ? or(...conds, and(isNull(SessionTable.path), directoryMatch(input.directory))!)!
          : or(...conds)!,
      )
    }
  } else if (input.scope !== "project" && !input.experimentalWorkspaces) {
    if (input.directory) {
      conditions.push(directoryMatch(input.directory))
    }
  }
  if (input.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  const before = listBeforeCursor(input.cursor)
  if (before) conditions.push(before)
  if (input.archivedOnly === true) conditions.push(isNotNull(SessionTable.time_archived))
  else if (input.archivedOnly === false) conditions.push(isNull(SessionTable.time_archived))
  if (input.mode) conditions.push(eq(SessionTable.mode, input.mode))
  if (input.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }

  const limit = input.limit ?? 100

  const rows = Database.use((db) => {
    const filters =
      input.withUserMessages === undefined
        ? conditions
        : [...conditions, userMessagesCondition(db, input.withUserMessages)]
    return db
      .select()
      .from(SessionTable)
      .where(and(...filters))
      .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
      .limit(limit)
      .all()
  })
  for (const row of rows) {
    yield fromRow(row)
  }
}

// 261118 Red 列表游标必须与排序键同宽。排序是 (time_updated DESC, id DESC)，游标却只带
// 时间戳时，同一毫秒的多条记录跨页会被整批跳过——`lt(time_updated, cursor)` 对时间相等的
// 行全部为假。复合游标写成 `${updated}:${id}`；纯数字是旧客户端游标，保留旧语义。
function parseListCursor(cursor: string | number | undefined) {
  if (cursor === undefined) return undefined
  if (typeof cursor === "number") return { updated: cursor, id: undefined }
  const at = cursor.indexOf(":")
  if (at < 0) {
    const legacy = Number.parseInt(cursor, 10)
    return Number.isFinite(legacy) ? { updated: legacy, id: undefined } : undefined
  }
  const updated = Number.parseInt(cursor.slice(0, at), 10)
  const id = cursor.slice(at + 1)
  if (!Number.isFinite(updated) || id.length === 0) return undefined
  return { updated, id }
}

function listBeforeCursor(input: string | number | undefined) {
  const cursor = parseListCursor(input)
  if (!cursor) return
  if (!cursor.id) return lt(SessionTable.time_updated, cursor.updated)
  return sql`(${SessionTable.time_updated}, ${SessionTable.id}) < (${cursor.updated}, ${cursor.id})`
}

/** 列表下一页游标：与 orderBy(desc(time_updated), desc(id)) 保持同一组键。 */
export function listCursor(item: { id: string; time: { updated: number } }) {
  return `${item.time.updated}:${item.id}`
}

export function* listGlobal(input?: {
  directory?: string
  roots?: boolean
  start?: number
  /** 复合游标 `updated:id`；纯数字兼容旧客户端（只按时间翻页）。 */
  cursor?: string | number
  search?: string
  limit?: number
  archived?: boolean
  archivedOnly?: boolean
  mode?: "code" | "chat"
  companionID?: string
  /** 按持久化 user message 收窄：true 只要有过用户消息的会话，false 只要还没有的（空草稿）。缺省不过滤。 */
  withUserMessages?: boolean
}) {
  const conditions: SQL[] = []
  const before = listBeforeCursor(input?.cursor)

  if (input?.directory) {
    conditions.push(directoryMatch(input.directory))
  }
  if (input?.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input?.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (before) conditions.push(before)
  if (input?.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }
  if (input?.archivedOnly) conditions.push(isNotNull(SessionTable.time_archived))
  else if (!input?.archived) conditions.push(isNull(SessionTable.time_archived))
  if (input?.mode) conditions.push(eq(SessionTable.mode, input.mode))
  if (input?.companionID) conditions.push(eq(SessionTable.companion_id, input.companionID))

  const limit = input?.limit ?? 100

  const rows = Database.use((db) => {
    const filters =
      input?.withUserMessages === undefined
        ? conditions
        : [...conditions, userMessagesCondition(db, input.withUserMessages)]
    const query =
      filters.length > 0
        ? db
            .select()
            .from(SessionTable)
            .where(and(...filters))
        : db.select().from(SessionTable)
    return query.orderBy(desc(SessionTable.time_updated), desc(SessionTable.id)).limit(limit).all()
  })

  const ids = [...new Set(rows.map((row) => row.project_id))]
  const projects = new Map<string, ProjectInfo>()

  if (ids.length > 0) {
    const items = Database.use((db) =>
      db
        .select({ id: ProjectTable.id, name: ProjectTable.name, worktree: ProjectTable.worktree })
        .from(ProjectTable)
        .where(inArray(ProjectTable.id, ids))
        .all(),
    )
    for (const item of items) {
      projects.set(item.id, {
        id: item.id,
        name: item.name ?? undefined,
        worktree: item.worktree,
      })
    }
  }

  for (const row of rows) {
    const project = projects.get(row.project_id) ?? null
    yield { ...fromRow(row), project }
  }
}

export * as Session from "./session"
