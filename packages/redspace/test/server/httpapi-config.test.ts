import { afterEach, describe, expect } from "bun:test"
import path from "path"
import { Server } from "../../src/server/server"
import * as Log from "@redcode-ai/core/util/log"
import { Effect } from "effect"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"

void Log.init({ print: false })

function app() {
  return Server.Default().app
}

const tmpdirEffect = (options: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("config HttpApi", () => {
  it.live("serves config update through the default server app", function* () {
    const tmp = yield* tmpdirEffect({ config: { formatter: false, lsp: false } })
    const read = () => Effect.promise(async () =>
      (await app().request("/config", { headers: { "x-redcode-directory": tmp.path } })).json(),
    )
    expect(yield* read()).not.toMatchObject({ username: "patched-user" })

    const response = yield* Effect.promise(() =>
      Promise.resolve(
        app().request("/config", {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-redcode-directory": tmp.path },
          body: JSON.stringify({ username: "patched-user", formatter: false, lsp: false }),
        }),
      ),
    )

    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      username: "patched-user", formatter: false, lsp: false,
    })
    expect(yield* read()).toMatchObject({ username: "patched-user" })
    expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "redcode.json")).json())).toMatchObject({
      username: "patched-user", formatter: false, lsp: false,
    })
  })

  it.live("serves config with active provider model status", function* () {
    const tmp = yield* tmpdirEffect({
      config: { formatter: false, lsp: false, provider: { omniroute: { models: { "gpt-4o": { status: "active" } } } } },
    })

    const response = yield* Effect.promise(() =>
      Promise.resolve(app().request("/config", { headers: { "x-redcode-directory": tmp.path } })),
    )

    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      provider: { omniroute: { models: { "gpt-4o": { status: "active" } } } },
    })
  })
})
