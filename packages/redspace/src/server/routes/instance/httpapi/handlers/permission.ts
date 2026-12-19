import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { SessionID } from "@/session/schema"
import { ServerAuth } from "@/server/auth"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { InstanceHttpApi } from "../api"
import { PermissionNotFoundError } from "../errors"

export const permissionHandlers = HttpApiBuilder.group(InstanceHttpApi, "permission", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Permission.Service

    const list = Effect.fn("PermissionHttpApi.list")(function* () {
      return yield* svc.list()
    })

    const reply = Effect.fn("PermissionHttpApi.reply")(function* (ctx: {
      params: { requestID: PermissionID }
      payload: Permission.ReplyBody
    }) {
      yield* svc
        .reply({
          requestID: ctx.params.requestID,
          reply: ctx.payload.reply,
          message: ctx.payload.message,
        })
        .pipe(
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

    const auth = yield* ServerAuth.Config
    const mobilePending = Effect.fn("PermissionHttpApi.mobilePending")(function* (ctx: {
      query: { sessionID: SessionID }
    }) {
      if (!ServerAuth.required(auth) || !svc.mobilePending) return []
      return yield* svc.mobilePending(ctx.query.sessionID)
    })
    const mobileReply = Effect.fn("PermissionHttpApi.mobileReply")(function* (ctx: {
      payload: typeof Permission.MobileReply.Type
    }) {
      if (!ServerAuth.required(auth) || !svc.mobileReply) return false
      return yield* svc.mobileReply(ctx.payload)
    })
    return handlers
      .handle("list", list)
      .handle("reply", reply)
      .handle("mobilePending", mobilePending)
      .handle("mobileReply", mobileReply)
  }),
)
