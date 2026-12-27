import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Global } from "@redcode-ai/core/global"
import { Auth } from "../../src/auth"
import { authRevision } from "../../src/auth/revision"
import { McpAuth } from "../../src/mcp/auth"

const worker = `
  import { Effect } from "effect"
  import { Auth } from "./src/auth"
  import { McpAuth } from "./src/mcp/auth"
  import { Global } from "@redcode-ai/core/global"
  if (Global.Path.data !== process.env.FIXTURE_DATA) throw new Error("Expected isolated data directory")
  const id = process.env.FIXTURE_ID
  await Effect.runPromise(Effect.gen(function* () {
    const auth = yield* Auth.Service
    const mcp = yield* McpAuth.Service
    for (let i = 0; i < 4; i++) {
      yield* auth.set(id + i, { type: "api", key: id })
      yield* mcp.set(id + i, { serverUrl: "https://example.invalid/" + id })
    }
  }).pipe(Effect.provide(Auth.defaultLayer), Effect.provide(McpAuth.defaultLayer)))
`

test("independent processes preserve unrelated logins and invalidate a stale conditional write", async () => {
  if (!process.env.REDCODE_TEST_HOME) throw new Error("Expected a test profile")
  const auth = await Effect.runPromise(Effect.provide(Auth.Service, Auth.defaultLayer))
  await Effect.runPromise(auth.set("workerA0", { type: "api", key: "first" }))
  const version = authRevision("workerA0")
  const ids = ["workerA", "workerB", "workerC"]
  await Promise.all(ids.map(async (id) => {
    const child = Bun.spawn([process.execPath, "-e", worker], {
      env: { ...process.env, FIXTURE_DATA: Global.Path.data, FIXTURE_ID: id },
      stdout: "ignore", stderr: "pipe", timeout: 20_000,
    })
    const error = await new Response(child.stderr).text()
    expect(await child.exited, error).toBe(0)
  }))
  const stale = auth.set("workerA0", { type: "api", key: "stale" }, { current: () => authRevision("workerA0") === version })
  expect((await Effect.runPromiseExit(stale))._tag).toBe("Failure")
  const data = await Effect.runPromise(auth.all())
  const mcp = await Effect.runPromise(McpAuth.use.all().pipe(Effect.provide(McpAuth.defaultLayer)))
  for (const id of ids) {
    for (let i = 0; i < 4; i++) {
      expect(data[id + i]).toMatchObject({ key: id })
      expect(mcp[id + i]?.serverUrl).toBe("https://example.invalid/" + id)
    }
  }
})
