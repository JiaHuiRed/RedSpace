import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"

import { stopSideChats } from "./side-chat-store"

export async function setSessionArchived(
  client: OpencodeClient,
  session: Session,
  archived: boolean,
  signal: AbortSignal,
) {
  const timestamp = archived ? Date.now() : undefined
  const { data } = await client.session.update(
    {
      sessionID: session.id,
      directory: session.directory,
      ...(archived ? { time: { archived: timestamp } } : { unarchive: true }),
    },
    { signal, throwOnError: true },
  )
  if (archived) stopSideChats(client, session.id)
  return data?.id === session.id ? data : { ...session, time: { ...session.time, archived: timestamp } }
}
