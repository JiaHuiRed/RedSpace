import { Effect, Schema } from "effect"
import type { MessageV2 } from "@/session/message-v2"
import { SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { toolReceipt } from "@/session/tool-receipt"
import { WorkspacePartner } from "@/session/workspace-partner"
import { Storage } from "@/storage/storage"
import { ShellPoll } from "./shell/poll"
import * as Tool from "./tool"

function toolSummary(part: MessageV2.ToolPart) {
  const name = part.tool
  const state = part.state
  if (name !== "bash" || state.status !== "completed") return { name, status: state.status }

  const meta = state.metadata
  if (state.input.command === ShellPoll.COMMAND) {
    const poll = { name, operation: "poll" }
    if (meta.polledStopped === true) return { ...poll, status: "stopped" }
    const exit = meta.polledExit
    if (typeof exit === "number") return { ...poll, status: exit === 0 ? "completed" : "error", exit }
    if (typeof exit === "string" && /^SIG[A-Z0-9]{1,24}$/.test(exit)) return { ...poll, status: "error", signal: exit }
    return { ...poll, status: "unknown" }
  }
  const exit = typeof meta.exit === "number" ? meta.exit : undefined
  const background = typeof meta.backgroundExit === "string" ? meta.backgroundExit : undefined
  const raw = background?.startsWith("signal ") ? background.slice(7) : meta.signal
  const signal = typeof raw === "string" && /^SIG[A-Z0-9]{1,24}$/.test(raw) ? raw : undefined
  // The launch tool completes before the job. Only a later receipt can confirm a stop or exit.
  if (meta.backgroundJob && !meta.timedOut && !meta.isError && !meta.blocked && !meta.unavailable) {
    if (meta.backgroundStopped === true && background) return { name, status: "stopped", exit, signal }
    if (meta.exit === null && meta.backgroundExit === undefined && !signal) return { name, status: "background" }
    if (background === "exit unknown") return { name, status: "unknown" }
  }
  const receipt = toolReceipt(meta)
  const status = receipt === "blocked" ? "blocked"
    : receipt === "failed" || signal ? "error"
    : exit === 0 ? "completed" : "unknown"
  return { name, status, exit, signal }
}

// Inspect the running instances and session store without starting the target project's plugins.
export const WorkspaceVisitTool = Tool.define(
  "workspace_visit",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const parameters = Schema.Struct({
      sessionID: Schema.optional(SessionID),
      directory: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
      cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
    })
    return {
      parameters,
      description: "Visit Code from home. List recent activity by directory or cursor. Pass sessionID for recent messages, tool status and the RedSpace.md path. Read notes separately.",
      execute: (args: typeof parameters.Type, ctx: Tool.Context) => Effect.gen(function* () {
        const home = yield* sessions.get(ctx.sessionID)
        if (home.mode !== "chat" || !home.companionID || home.parentID) throw new Error("Open the home conversation")
        const selected = args.sessionID ? yield* sessions.get(args.sessionID) : undefined
        if (selected && (selected.mode === "chat" || selected.parentID)) throw new Error("Choose a workspace conversation")
        const scope = selected?.directory ?? args.directory ?? "*"
        yield* ctx.ask({ permission: "session_query", patterns: [scope], always: [scope], metadata: args })
        const live = new Map((yield* status.listActive()).map((item) => [item.sessionID, item.type]))
        const summary = (row: Session.Info) => ({
          sessionID: row.id, title: row.title.slice(0, 160), directory: row.directory,
          activity: live.get(row.id) ?? "idle", updated: row.time.updated, files: row.summary?.files,
        })
        const result = (value: unknown) => ({ title: "RedSpace", metadata: {}, output: JSON.stringify(value) })
        if (!selected) {
          const rows = [...Session.listGlobal({
            mode: "code", roots: true, directory: args.directory, cursor: args.cursor, limit: 21, withUserMessages: true,
          })]
          return result({
            sessions: rows.slice(0, 20).map(summary),
            nextCursor: rows.length > 20 ? Session.listCursor(rows[19]) : undefined,
          })
        }
        const partner = yield* Storage.Service.use((storage) => WorkspacePartner.restore(storage, selected.id))
          .pipe(Effect.provide(Storage.defaultLayer))
        const recent = yield* sessions.messages({ sessionID: selected.id, limit: 6 })
        return result({
          ...summary(selected),
          notes: partner?.file && WorkspacePartner.source(partner),
          recent: recent.filter(({ info }) => info.role === "user" || !info.summary).map(({ info, parts }) => ({
            role: info.role, time: info.time.created,
            text: parts.flatMap((p) => p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []).join("\n").slice(-900),
            tools: parts.filter((p) => p.type === "tool").slice(-6).map(toolSummary),
          })),
        })
      }).pipe(Effect.orDie),
    }
  }),
)
