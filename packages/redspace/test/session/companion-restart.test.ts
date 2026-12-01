import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import type { Companion } from "@/companion/companion"
import type { Session } from "@/session/session"
import { cliIt } from "../lib/cli-process"

function post<T>(server: string, directory: string, route: string, body: object) {
  return Effect.promise(async () => {
    const url = new URL(route, server)
    url.searchParams.set("directory", directory)
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    expect(response.status, route).toBe(200)
    return (await response.json()) as T
  })
}

cliIt.live(
  "new Chat recalls only its own companion after a server restart",
  ({ home, redcode, llm }) =>
    Effect.gen(function* () {
      const archive = path.join(home, "archive")
      const oldDiary = "我们给青铜灯笼取名叫霁风。"
      const importedStory = "我用银线给它编了提手。"
      const freshStory = "我今天第一次在旧码头看到白鹭。"
      const followUp = "青铜灯笼后来怎么样了？"
      yield* Effect.promise(() => Bun.write(path.join(archive, "workspace", "SOUL.md"), "# Mira\n"))
      yield* Effect.promise(() => Bun.write(path.join(archive, "workspace", "memory", "2025-03-01.md"), oldDiary))

      const env = { REDCODE_DB: path.join(home, "sessions.db") }
      const chat = (server: string, profile: Companion.Info) =>
        post<Session.Info>(server, profile.directory, "/session", {
          title: "Continuity replay",
          mode: "chat",
          companionID: profile.id,
        })
      const say = Effect.fnUntraced(function* (server: string, session: Session.Info, text: string) {
        const before = (yield* llm.inputs).length
        yield* llm.text("收到。")
        yield* post(server, session.directory, `/session/${session.id}/message`, {
          model: { providerID: "test", modelID: "test-model" },
          parts: [{ type: "text", text }],
        })
        const requests = (yield* llm.inputs).slice(before)
        expect(requests).toHaveLength(1)
        return JSON.stringify(requests[0].messages)
      })

      const profiles = yield* Effect.scoped(
        Effect.gen(function* () {
          const { url } = yield* redcode.serve({ env })
          const { profile: imported } = yield* post<Companion.ImportResult>(url, home, "/companion/import", {
            source: archive,
            id: "mira",
            name: "Mira",
          })
          const { profile: fresh } = yield* post<Companion.InitializeResult>(url, home, "/companion", {
            requestID: "fresh-restart-companion",
          })
          expect(imported.id).not.toBe(fresh.id)
          yield* say(url, yield* chat(url, imported), importedStory)
          yield* say(url, yield* chat(url, fresh), freshStory)
          return { imported, fresh }
        }),
      )

      const { url } = yield* redcode.serve({ env })
      const importedWire = yield* say(url, yield* chat(url, profiles.imported), followUp)
      expect(importedWire).toContain(importedStory)
      expect(importedWire).toContain(oldDiary)
      expect(importedWire).not.toContain(freshStory)

      const freshWire = yield* say(url, yield* chat(url, profiles.fresh), followUp)
      expect(freshWire).toContain(freshStory)
      expect(freshWire).not.toContain(importedStory)
      expect(freshWire).not.toContain(oldDiary)

      const code = yield* post<Session.Info>(url, home, "/session", { mode: "code", title: "Code replay" })
      const codeWire = yield* say(url, code, followUp)
      for (const detail of [importedStory, freshStory, oldDiary]) expect(codeWire).not.toContain(detail)
    }),
  60_000,
)
