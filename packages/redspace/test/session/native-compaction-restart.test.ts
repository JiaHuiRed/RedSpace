import { expect } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2"
import { Effect, Fiber, Schedule } from "effect"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { cliIt } from "../lib/cli-process"
import { reply } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

type Wire = {
  role: string
  content: unknown
  tool_calls?: { id: string }[]
  tool_call_id?: string
}

const correction = "CORRECTION_985 read the evidence only, do not write"
const receipt = "CONFIRMED_READ_985"
const summaries = ["WINDOW_A_985", "WINDOW_B_985"]

function checkReplay(body: Record<string, unknown>) {
  const messages = body.messages as Wire[]
  const text = JSON.stringify(messages)
  expect(text.split(correction)).toHaveLength(2)
  expect(text.split(receipt)).toHaveLength(2)
  for (const summary of summaries) expect(text.split(summary)).toHaveLength(2)
  expect(text).not.toContain("OLD_EVIDENCE_985")
  const calls = messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? [])
  const results = messages.filter((m) => m.role === "tool")
  expect(calls).toContain("call_cancelled")
  expect(calls).toContain("call_confirmed")
  expect(JSON.stringify(results.find((m) => m.tool_call_id === "call_cancelled")?.content)).toContain("interrupted")
  expect(new Set(calls).size).toBe(calls.length)
  expect(results.map((m) => m.tool_call_id)).toEqual(calls)
  expect(JSON.stringify(results.find((m) => m.tool_call_id === "call_confirmed")?.content)).toContain(receipt)
}

cliIt.live(
  "an interrupted write and corrected task survive two native windows, process restart, a smaller model and fork",
  ({ redcode, llm, home: temp }) =>
    Effect.gen(function* () {
      // Windows TEMP may use an 8.3 alias; tools check the resolved path against the SDK workspace.
      const home = yield* Effect.promise(() => realpath(temp))
      const config = testProviderConfig(llm.url)
      const models = config.provider.test.models
      const large = models["test-model"]
      const small = { ...large, id: "small-model", name: "Small", limit: { context: 48_000, output: 6_000 } }
      const env = {
        REDCODE_DB: path.join(home, "restart.db"),
        REDCODE_DISABLE_AUTOCOMPACT: "0",
        REDCODE_CONFIG_CONTENT: JSON.stringify({
          ...config,
          provider: { test: { ...config.provider.test, models: { ...models, [small.id]: small } } },
          snapshot: false,
          compaction: {
            native: {
              enabled: true,
              trigger_tokens: 50_000,
              target_tokens: 12_000,
              reminder_tokens: 40_000,
              summary_max_tokens: 1_000,
            },
          },
        }),
      }
      const start = () => redcode.serve({ env, hostname: "127.0.0.1" })
      const client = (baseUrl: string) => createOpencodeClient({ baseUrl, directory: home })
      const options = { throwOnError: true } as const
      const first = yield* start()
      const warm = client(first.url)
      const {
        data: { id },
      } = yield* Effect.promise(() =>
        warm.session.create(
          {
            title: "Replay across native windows",
            mode: "code",
            permission: [{ permission: "edit", pattern: "*", action: "ask" }],
          },
          options,
        ),
      )
      const send = (sdk: typeof warm, sessionID: string, text: string, modelID = large.id) =>
        Effect.promise(() =>
          sdk.session.prompt(
            {
              sessionID,
              agent: "build",
              model: { providerID: "test", modelID },
              parts: [{ type: "text", text }],
            },
            options,
          ),
        )

      const blocked = path.join(home, "cancelled.txt")
      yield* llm.text("OLD_EVIDENCE_985 ".repeat(600))
      yield* send(warm, id, "Inspect the original target")
      yield* llm.push(reply().tool("write", { filePath: blocked, content: "cancel me" }, "call_cancelled"))
      const active = yield* send(warm, id, "Write the original target").pipe(Effect.forkChild)
      yield* Effect.promise(() => warm.permission.list({}, options)).pipe(
        Effect.repeat({
          while: ({ data }) => !data.some((p) => p.sessionID === id && p.permission === "edit"),
          schedule: Schedule.spaced(25),
        }),
        Effect.timeout("10 seconds"),
      )
      yield* Effect.promise(() => warm.session.abort({ sessionID: id }, options))
      const stopped = yield* Fiber.join(active)
      expect(stopped.data.info.error).toBeDefined()
      expect(yield* Effect.promise(() => Bun.file(blocked).exists())).toBe(false)

      // 只用本地供应商的 usage 越过测试阈值。最后两步仍在原文窗口中，必须保持工具调用与结果配对。
      for (let i = 0; i < 5; i++) {
        const filePath = path.join(home, "step-" + i + ".txt")
        yield* Effect.promise(() => Bun.write(filePath, i === 4 ? receipt : ("EVIDENCE_" + i + " ").repeat(350)))
        yield* llm.push(
          reply()
            .tool("read", { filePath }, i === 4 ? "call_confirmed" : "call_" + i)
            .usage({ input: i === 0 || i === 4 ? 52_000 : 5_000, output: 10 }),
        )
        if (i === 0 || i === 4) yield* llm.text(summaries[i === 0 ? 0 : 1]!)
      }
      yield* llm.text("Finished both windows", { usage: { input: 5_000, output: 10 } })
      const final = yield* send(warm, id, correction)
      const requests = yield* llm.inputs
      const history = (yield* Effect.promise(() => warm.session.messages({ sessionID: id }, options))).data
      const markers = history.flatMap((m) => m.parts.filter((p) => p.type === "compaction"))
      expect(markers).toHaveLength(2)
      expect(markers.every((p) => p.native && p.tokens_after !== undefined)).toBe(true)
      expect(final.data.info.error).toBeUndefined()
      const windows = requests.filter((b) => JSON.stringify(b.messages).includes("Summarize the supplied"))
      expect(windows).toHaveLength(2)
      expect(JSON.stringify(windows[0]!.messages)).toContain("OLD_EVIDENCE_985")
      for (const window of windows) {
        const main = requests[requests.indexOf(window) - 1]!
        const first = (body: typeof main) => (body.messages as Wire[]).find(m => m.role !== "system")
        expect(first(window)).toEqual(first(main))
      }
      expect(JSON.stringify(windows[1]!.messages).split(summaries[0]!)).toHaveLength(2)
      expect(JSON.stringify(windows)).not.toContain(correction)
      checkReplay(requests.at(-1)!)

      first.kill()
      yield* Effect.promise(() => first.exited)
      const cold = client((yield* start()).url)
      const resume = Effect.fnUntraced(function* (sessionID: string, text: string) {
        const before = yield* llm.calls
        yield* llm.text("Acknowledged", { usage: { input: 5_000, output: 10 } })
        const result = yield* send(cold, sessionID, text, small.id)
        expect(result.data.info.error).toBeUndefined()
        expect(yield* llm.calls).toBe(before + 1)
        const body = (yield* llm.inputs).at(-1)!
        expect(body.model).toBe(small.id)
        expect(JSON.stringify(body.messages)).toContain(text)
        checkReplay(body)
        return JSON.stringify(body.messages)
      })
      yield* resume(id, "Resume after process exit")
      const fork = yield* Effect.promise(() => cold.session.fork({ sessionID: id }, options))
      yield* resume(id, "PARENT_ONLY_985")
      expect(yield* resume(fork.data.id, "FORK_ONLY_985")).not.toContain("PARENT_ONLY_985")
      expect(yield* resume(id, "Check the original session")).not.toContain("FORK_ONLY_985")
      expect(yield* Effect.promise(() => Bun.file(blocked).exists())).toBe(false)
    }),
  90_000,
)
