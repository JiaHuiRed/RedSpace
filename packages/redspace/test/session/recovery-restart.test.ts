import { expect } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cliIt } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"

cliIt.live(
  "a crash before the first queue receipt resumes the claimed user, never the completed turn",
  ({ redcode, llm, home }) =>
    Effect.gen(function* () {
      const env = { REDCODE_DB: path.join(home, "queue.db") }
      const start = () => redcode.serve({ env, hostname: "127.0.0.1" })
      const sdk = (baseUrl: string) => createOpencodeClient({ baseUrl, directory: home }).session
      const warm = yield* start()
      const client = sdk(warm.url)
      const options = { throwOnError: true } as const
      const sessionID = yield* Effect.promise(async () =>
        (await client.create({ title: "Queue recovery", mode: "code" }, options)).data.id,
      )
      const turn = { sessionID, agent: "build", model: { providerID: "test", modelID: "test-model" } }
      yield* llm.text("Finished A")
      yield* Effect.promise(() => client.prompt({ ...turn, parts: [{ type: "text", text: "Task A" }] }, options))
      yield* llm.hang
      yield* Effect.promise(() =>
        client.promptAsync({ ...turn, delivery: "queue", parts: [{ type: "text", text: "Queued task B" }] }, options),
      )
      yield* llm.wait(2)
      const before = yield* Effect.promise(async () => (await client.messages({ sessionID }, options)).data)
      const queued = before.find(({ info }) => info.role === "user" && info.delivery === "queued")!.info.id
      expect(before.at(-1)!.info).toMatchObject({ role: "assistant", parentID: queued })
      warm.kill("SIGKILL")
      yield* Effect.promise(() => warm.exited)

      const cold = sdk((yield* start()).url)
      yield* llm.text("Finished B")
      yield* Effect.promise(async () => {
        const pending = (await cold.recovery({ sessionID }, options)).data.pending!
        const result = await cold.decideRecovery({ sessionID, version: pending.version, action: "resume" }, options)
        expect(result.data).toBe("resuming")
      })
      yield* llm.wait(3)
      expect(JSON.stringify((yield* llm.hits)[2].body.messages)).toContain("Queued task B")
      yield* Effect.promise(async () => {
        const deadline = Date.now() + 6000
        while ((await cold.status({}, options)).data[sessionID] && Date.now() < deadline) await Bun.sleep(25)
        const after = (await cold.messages({ sessionID }, options)).data
        expect(after.find(({ info }) => info.id === queued)!.info).toMatchObject({ delivery: "delivered" })
        expect(after.at(-1)!.info).toMatchObject({ role: "assistant", parentID: queued, finish: "stop" })
      })
      expect(yield* llm.hits).toHaveLength(3)
    }),
  90000,
)

cliIt.live(
  "Code crash recovery verifies writes, refuses ambiguous effects and admits a single continuation",
  ({ redcode, llm, home: tmp }) =>
    Effect.gen(function* () {
      // Match the server's canonical workspace even when Windows TEMP uses an 8.3 alias.
      const home = yield* Effect.promise(() => fs.realpath(tmp))
      const file = (stage: string) => path.join(home, stage + ".txt")
      const plugin = path.join(home, "barriers.mjs")
      yield* Effect.promise(() =>
        Bun.write(
          plugin,
          `
      import { appendFile } from "node:fs/promises"
      const stop = async file => { await appendFile(file, "1"); await new Promise(()=>{}) }
      export const fixture = async () => ({
        "tool.execute.before": async (input,output) => {
          if(input.tool==="write" && output.args.filePath===${JSON.stringify(file("planned"))}) await stop(${JSON.stringify(file("waiting"))})
          if(input.tool==="bash") await stop(${JSON.stringify(file("external"))})
        },
        "tool.execute.after": async input => {
          if(input.tool==="write" && input.args.filePath===${JSON.stringify(file("written"))}) await stop(${JSON.stringify(file("writes"))})
        }
      })`,
        ),
      )
      const env = {
        REDCODE_DB: path.join(home, "crash.db"),
        REDCODE_PURE: "0",
        REDCODE_DISABLE_PLUGIN_DEP_INSTALL: "1",
        REDCODE_CONFIG_CONTENT: JSON.stringify({
          ...testProviderConfig(llm.url),
          permission: { edit: "allow" },
          snapshot: false,
          plugin: [pathToFileURL(plugin).href],
        }),
      }
      const start = () => redcode.serve({ env, hostname: "127.0.0.1" })
      const sdk = (baseUrl: string) => createOpencodeClient({ baseUrl, directory: home }).session
      const warm = yield* start()
      const client = sdk(warm.url)
      const opts = { throwOnError: true } as const
      const ids: Record<string, string> = {}
      for (const [stage, marker] of [
        ["planned", "waiting"],
        ["written", "writes"],
        ["unknown", "external"],
        ["done", ""],
      ] as const) {
        if (stage === "unknown") yield* llm.tool("bash", { command: "echo local", description: "local test" })
        else yield* llm.tool("write", { filePath: file(stage), content: "\uFEFFmarker\r\n" })
        if (stage === "done") {
          yield* llm.tool("edit", { filePath: file(stage), oldString: "marker", newString: "edited" })
          yield* llm.tool("code_symbol", { file: "missing.ts" })
          yield* llm.hang
        }
        yield* Effect.promise(async () => {
          const sessionID = (await client.create({ title: "Crash recovery " + stage, mode: "code" }, opts)).data.id
          ids[stage] = sessionID
          await client.promptAsync(
            {
              sessionID,
              agent: "build",
              model: { providerID: "test", modelID: "test-model" },
              parts: [{ type: "text", text: stage }],
            },
            opts,
          )
          if (marker) {
            const deadline = Date.now() + 12000
            while (!(await Bun.file(file(marker)).exists()) && Date.now() < deadline) await Bun.sleep(25)
            expect(await Bun.file(file(marker)).exists()).toBe(true)
          }
          expect((await client.recovery({ sessionID }, opts)).data.pending).toBeUndefined()
        })
      }
      yield* llm.wait(7)
      warm.kill("SIGKILL")
      yield* Effect.promise(() => warm.exited)
      const cold = sdk((yield* start()).url)
      const inspect = async (sessionID: string) => (await cold.recovery({ sessionID }, opts)).data.pending
      const decide = async (sessionID: string, version: string, action: "resume" | "end" = "resume") =>
        (await cold.decideRecovery({ sessionID, version, action }, opts)).data
      const version = yield* Effect.promise(async () => {
        expect((await inspect(ids.planned))?.planned).toBe(1)
        expect(await Bun.file(file("planned")).exists()).toBe(false)
        const done = await inspect(ids.done)
        expect(done).toMatchObject({ completed: 2, failed: 1, uncertain: 0 })
        expect(done?.items).toContainEqual(expect.objectContaining({ tool: "code_symbol", state: "failed" }))
        expect(done?.items).toContainEqual(expect.objectContaining({ tool: "edit", path: "done.txt" }))
        expect(await fs.readFile(file("done"), "utf8")).toBe("\uFEFFedited\r\n")
        await fs.writeFile(file("done"), "\uFEFFmarker\r\n")
        expect(await decide(ids.done, done!.version)).toBe("changed")
        await fs.writeFile(file("done"), "\uFEFFedited\r\n")
        const unknown = await inspect(ids.unknown)
        expect(unknown?.uncertain).toBe(1)
        expect(await decide(ids.unknown, unknown!.version)).toBe("unverified")
        expect(await decide(ids.unknown, unknown!.version, "end")).toBe("ended")
        expect(await inspect(ids.unknown)).toBeUndefined()
        const written = await inspect(ids.written)
        expect(written?.uncertain).toBe(1)
        expect(written?.items[0]?.path).toBe("written.txt")
        expect(JSON.stringify(written)).not.toContain("marker")
        const original = await fs.readFile(file("written"))
        await fs.writeFile(file("written"), "user edit")
        expect(await decide(ids.written, written!.version)).toBe("changed")
        expect(await fs.readFile(file("written"), "utf8")).toBe("user edit")
        await fs.writeFile(file("written"), original)
        return written!.version
      })
      expect((yield* llm.hits).length).toBe(7)
      yield* llm.text("Verified.")
      const results = yield* Effect.promise(() =>
        Promise.all([decide(ids.written, version), decide(ids.written, version)]),
      )
      expect(results.sort()).toEqual(["resuming", "stale"])
      yield* llm.wait(8)
      yield* Effect.promise(async () => {
        const deadline = Date.now() + 6000
        while ((await cold.status({}, opts)).data[ids.written] && Date.now() < deadline) await Bun.sleep(25)
        expect(await decide(ids.written, version)).toBe("stale")
        expect(await inspect(ids.written)).toBeUndefined()
        expect(await fs.readFile(file("writes"), "utf8")).toBe("1")
        expect(await fs.readFile(file("external"), "utf8")).toBe("1")
      })
      const hits = yield* llm.hits
      expect(hits.length).toBe(8)
      const tail = (hits.at(-1)!.body.messages as { content: string }[]).at(-1)!.content
      expect(tail).toContain("verified")
      expect(tail).toContain("written.txt")
      expect(tail).not.toContain("marker")
      expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(4096)
      yield* llm.text("Finished edits.")
      yield* Effect.promise(async () => {
        const done = await inspect(ids.done)
        expect(await decide(ids.done, done!.version)).toBe("resuming")
      })
      yield* llm.wait(9)
    }),
  90000,
)
