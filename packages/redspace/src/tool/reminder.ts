import { Clock, Effect, Schema } from "effect"
import { Reminder } from "@/reminder/reminder"
import { Session } from "@/session/session"
import * as Tool from "./tool"

const parameters = Schema.Struct({
  action: Schema.Literals(["list", "create", "update", "pause", "resume", "delete"]),
  id: Schema.optional(Schema.String),
  input: Schema.optional(Reminder.Input),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})

export const ReminderTool = Tool.define(
  "reminder",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: "Manage explicit desktop reminders. Create/update takes text and a schedule: once at epoch ms, or weekly Mon=1..Sun=7, hour, minute, IANA zone. No polling or automatic follow-up.",
      parameters,
      execute: (args: typeof parameters.Type, ctx: Tool.Context) => Effect.gen(function* () {
        const home = yield* sessions.get(ctx.sessionID)
        if (home.mode !== "chat" || !home.companionID || home.parentID) throw new Error("Open the home conversation")
        const now = yield* Clock.currentTimeMillis
        const action = args.action
        const id = args.id
        const result = (data: unknown) => ({ title: "Reminder · " + action, metadata: {}, output: JSON.stringify(data) })
        const current = Reminder.list()
        const offset = args.offset ?? 0
        if (action === "list") return result({
          now, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          reminders: current.slice(offset, offset + 20), total: current.length,
        })
        const existing = current.find((item) => item.id === id)
        if (action !== "create" && !existing) throw new Error("Unknown reminder ID")
        yield* ctx.ask({
          permission: "reminder",
          patterns: [action + " " + (args.input?.text ?? existing?.text)],
          always: [], metadata: { ...args, existing },
        })
        if (action === "create" || action === "update") {
          if (!args.input) throw new Error("Text and schedule are required")
          const row = action === "create"
            ? Reminder.create(args.input, now)
            : Reminder.update(existing!.id, args.input, now)
          if (!row) throw new Error("Reminder unchanged. Check the future time, time zone and ID.")
          return result(row)
        }
        if (!Reminder.act(existing!.id, action, now)) throw new Error("Unknown reminder ID")
        return result(action === "delete" ? { id, deleted: true } : Reminder.list().find((row) => row.id === id))
      }).pipe(Effect.orDie),
    }
  }),
)
