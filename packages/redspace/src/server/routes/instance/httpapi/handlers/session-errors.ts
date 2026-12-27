import type { NotFoundError as StorageNotFoundError } from "@/storage/storage"
import type { Session } from "@/session/session"
import type { Snapshot } from "@/snapshot"
import { Effect } from "effect"
import * as ApiError from "../errors"

export function mapStorageNotFound<A, R>(self: Effect.Effect<A, StorageNotFoundError, R>) {
  return self.pipe(Effect.mapError((error) => ApiError.notFound(error.message)))
}

export function mapBusy<A, R>(self: Effect.Effect<A, Session.BusyError, R>) {
  return self.pipe(Effect.mapError(busy))
}

export function busy(error: Session.BusyError) {
  return new ApiError.SessionBusyError({ sessionID: error.sessionID, message: `Session is busy: ${error.sessionID}` })
}

export function snapshot(error: Snapshot.RestoreError) {
  return new ApiError.InvalidRequestError({
    kind: error.partial ? "snapshot-partial" : "snapshot",
    field: error.file,
    message: error.message,
  })
}
