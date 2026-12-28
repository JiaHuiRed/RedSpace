import { Effect, Schema } from "effect"
import { SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { WorkspacePartner } from "@/session/workspace-partner"
import { Storage } from "@/storage/storage"
import * as Tool from "./tool"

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
      description: "Visit Code from home. List recent work with live activity, optionally by directory or cursor. Pass a sessionID for recent public messages, tool status and the path to its RedSpace.md. Read that file separately for local experience.",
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
          recent: recent.filter(({ info }) => !info.summary).map(({ info, parts }) => ({
            role: info.role, time: info.time.created,
            text: parts.flatMap((p) => p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []).join("\n").slice(-900),
            tools: parts.flatMap((p) => p.type === "tool" ? [{ name: p.tool, status: p.state.status }] : []).slice(-6),
          })),
        })
      }).pipe(Effect.orDie),
    }
  }),
)
