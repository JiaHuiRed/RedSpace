import { expect, test } from "bun:test"
import type { ToolContext } from "@redcode-ai/plugin"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import lookup from "../../../../seed/tool/docs_lookup"
import type { Companion } from "@/companion/companion"
import { tmpdir } from "../fixture/fixture"
import { cliIt } from "../lib/cli-process"

const toolURL = new URL("../../../../seed/tool/docs_lookup.ts", import.meta.url).href

function context(root: string, ask: ToolContext["ask"] = async () => {}): ToolContext {
  return {
    sessionID: "docs-lookup",
    messageID: "docs-lookup",
    agent: "build",
    directory: root,
    worktree: root,
    abort: new AbortController().signal,
    ask,
    metadata: () => {},
  }
}

function output(result: Awaited<ReturnType<typeof lookup.execute>>) {
  return typeof result === "string" ? result : result.output
}

test("finds current project evidence, observes edits, and keeps private or redirected roots out", async () => {
  await using tmp = await tmpdir()
  const note = "docs/notes/implemented/continuity.md"
  const current = path.join(tmp.path, note)
  const text = "# Prompt Pin\n\n## 冷恢复\n\n会话冷恢复复用已发送的 Prompt Pin 快照。"
  await Bun.write(current, text)
  await Bun.write(path.join(tmp.path, "docs/notes/archived/continuity.md"), text)
  await Bun.write(path.join(tmp.path, ".redcode/docs/private.md"), "Prompt Pin PRIVATE_FIXTURE")
  await symlink(path.join(tmp.path, ".redcode/docs"), path.join(tmp.path, "specs"), "junction")
  const args = { query: "Prompt Pin 冷恢复" }
  const result = output(
    await lookup.execute(
      args,
      context(tmp.path, async (request) => {
        expect(request.permission).toBe("read")
        expect(request.patterns).not.toContain(path.join("specs", "private.md"))
      }),
    ),
  )
  expect(result.indexOf(note)).toBeGreaterThan(0)
  expect(result.indexOf(note)).toBeLessThan(result.indexOf("docs/notes/archived/continuity.md"))
  expect(result).toContain(`${note}:5 · implemented · 冷恢复`)
  expect(result).not.toContain("PRIVATE_FIXTURE")
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(2048)

  await Bun.write(current, text + " 新版标记。")
  expect(output(await lookup.execute(args, context(tmp.path)))).toContain("新版标记")
  await expect(
    lookup.execute(
      args,
      context(tmp.path, async () => {
        throw new Error("read permission denied")
      }),
    ),
  ).rejects.toThrow("read permission denied")
})

test("matches adjacent Chinese and identifiers without letting a repeated path and heading dominate", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "docs/notes/implemented")
  await Bun.write(path.join(root, "a-workspace.md"), "# Workspace\n\nWorkspace 目录的设置。")
  await Bun.write(path.join(root, "z-import.md"), "# 迁移\n\nAtlas workspace 支持直接导入。")
  for (const query of ["Atlas workspace 还能迁移吗", "Atlas的workspace还能迁移吗"]) {
    const answer = output(await lookup.execute({ query }, context(tmp.path)))
    expect(answer.split("\n\n")[1]).toContain("z-import.md:3")
  }
})

test("keeps the retirement notice with a matching older passage in a mixed decision", async () => {
  await using tmp = await tmpdir()
  const note = path.join(tmp.path, "docs/notes/implemented/import.md")
  await Bun.write(
    note,
    "# 目录\n\n> 自动导入已退役。\n\n## 原方案\n\nAtlas 自动导入会扫描目录。\n\n## 导出\n\nOrion 支持批量导出。",
  )
  const answer = output(await lookup.execute({ query: "Atlas" }, context(tmp.path)))
  expect(answer).toContain("import.md:7")
  expect(answer).toContain("L3")
  expect(answer).toContain("自动导入已退役")
  expect(answer).toContain("Atlas 自动导入会扫描目录")
  expect(output(await lookup.execute({ query: "Orion" }, context(tmp.path)))).not.toContain("退役")
})

test("ranks the version named in the query ahead of a filename that sorts first", async () => {
  await using tmp = await tmpdir()
  const older = "docs/notes/implemented/a-cache.md"
  const newer = "docs/notes/implemented/z-cache.md"
  await Bun.write(path.join(tmp.path, older), "# 参数\n\nEngine-7.1-Nova 缓存说明。")
  await Bun.write(path.join(tmp.path, newer), "# 参数\n\nEngine-7.2-Nova 缓存说明。")
  const firstNote = async (query: string) => {
    const result = output(await lookup.execute({ query }, context(tmp.path)))
    return result.slice(result.indexOf("\n\n") + 2, result.indexOf("\n\n") + 82)
  }

  // 同分时文件名把旧版排在前面，写明确版本就该压过它。
  for (const query of ["7.2nova 缓存", "7.2 nova 缓存", "engine-7.2-nova 缓存"]) {
    expect(await firstNote(query)).toStartWith(newer)
  }
  // 不写版本就维持原排序，不替用户挑版本。
  expect(await firstNote("nova 缓存")).toStartWith(older)

  // 7.20 不是 7.2：只找到其他版本时保留真实出处，不冒充精确命中。
  await Bun.write(path.join(tmp.path, newer), "# 参数\n\nEngine-7.20-Nova 缓存说明。")
  expect(await firstNote("7.2 nova 缓存")).toStartWith(older)
})

test("selects the exact locked Effect declaration and reports a mismatch without returning it", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "bun.lock"), '{"packages":{"effect":["effect@4.0.5", ""],},}')
  await Bun.write(
    path.join(tmp.path, "packages/redspace/package.json"),
    '{"name":"redspace","dependencies":{"effect":"catalog:"}}',
  )
  const manifest = path.join(tmp.path, "node_modules/effect/package.json")
  await Bun.write(manifest, '{"name":"effect","version":"4.0.5"}')
  await Bun.write(
    path.join(tmp.path, "node_modules/effect/dist/Effect.d.ts"),
    [
      "/* References to Effect.forkScoped are not declarations. */",
      "export declare const forkScopedWith: unknown;",
      "export declare const forkScoped: ExactSignature;",
    ].join("\n"),
  )
  await Bun.write(
    path.join(tmp.path, "node_modules/effect/dist/Scope.d.ts"),
    "export declare const forkScoped: OtherModuleSignature;",
  )

  const args = { query: "How is Effect.forkScoped typed?", source: "effect" as const }
  const result = output(await lookup.execute(args, context(tmp.path)))
  expect(result).toContain("Effect 4.0.5")
  expect(result).toContain("Effect.d.ts:3 · forkScoped")
  expect(result).toContain("ExactSignature")
  expect(result).not.toContain("forkScopedWith")
  expect(result).not.toContain("OtherModuleSignature")
  expect(output(await lookup.execute({ ...args, query: "Effect.missingSymbol" }, context(tmp.path)))).toContain(
    "No matching excerpt",
  )

  await Bun.write(manifest, '{"name":"effect","version":"3.0.0"}')
  const mismatch = output(await lookup.execute(args, context(tmp.path)))
  expect(mismatch).toBe("Effect version mismatch: locked 4.0.5, installed 3.0.0.")
})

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

function definitions(body: Record<string, unknown>) {
  return (body.tools ?? []) as { function: { name: string } }[]
}

function messageDigest(body: Record<string, unknown>) {
  const messages = body.messages as { role: string; content: string }[]
  const stable = messages.map((message) =>
    message.role === "system"
      ? { ...message, content: message.content.replace(/^Internal session marker.*$/mu, "") }
      : message,
  )
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex")
}

cliIt.live(
  "docs_lookup is opt-in on real Code requests and stays out of bound Chat's tool list",
  ({ home, redcode, llm }) =>
    Effect.gen(function* () {
      const project = path.join(home, "project")
      // Keep the child CLI and its Chat workspace from discovering real ancestor config.
      yield* Effect.promise(() => mkdir(path.join(home, ".git")))
      yield* Effect.promise(() => mkdir(path.join(project, ".git"), { recursive: true }))
      const toolPath = path.join(project, ".redcode/tool/docs_lookup.ts")
      const decision = "Use RAVEN_BEACON when resuming."
      const question = "Find the current scoped pin marker."
      const payload = {
        model: { providerID: "test", modelID: "test-model" },
        parts: [{ type: "text", text: question }],
      }
      const env = { REDCODE_DISABLE_PROJECT_CONFIG: "0", REDCODE_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed") }
      const note = path.join(project, "docs/notes/implemented/pin.md")
      yield* Effect.promise(() => Bun.write(note, `# Prompt Pin\n\n## Scoped pin marker\n\n${decision}\n`))
      const openCode = (url: string) =>
        post<{ id: string }>(url, project, "/session", { mode: "code", title: "Docs replay" })
      const send = (url: string, directory: string, id: string) =>
        post(url, directory, `/session/${id}/message`, payload)

      const baseline = yield* Effect.scoped(
        Effect.gen(function* () {
          const { url } = yield* redcode.serve({ env })
          const code = yield* openCode(url)
          yield* llm.tool("grep", { pattern: "Scoped pin marker", path: "docs/notes", include: "*.md" })
          yield* llm.tool("read", { filePath: note, offset: 3, limit: 3 })
          yield* llm.text("I found it.")
          yield* send(url, project, code.id)
          const requests = yield* llm.inputs
          expect(requests).toHaveLength(3)
          expect(JSON.stringify(requests[1].messages)).not.toContain(decision)
          expect(JSON.stringify(requests[2].messages)).toContain(decision)
          return requests[0]
        }),
      )
      expect(definitions(baseline).some((entry) => entry.function.name === "docs_lookup")).toBe(false)

      yield* Effect.promise(() => Bun.write(toolPath, `export { default } from ${JSON.stringify(toolURL)}\n`))
      const { url } = yield* redcode.serve({ env })
      const code = yield* openCode(url)
      yield* llm.tool("docs_lookup", { query: "scoped pin marker" })
      yield* llm.text("I found it.")
      yield* send(url, project, code.id)
      const pilotRequests = (yield* llm.inputs).slice(3)
      expect(pilotRequests).toHaveLength(2)
      const [initial, followUp] = pilotRequests
      const exposed = definitions(initial)
      const definition = exposed.find((entry) => entry.function.name === "docs_lookup")
      expect(definition).toBeDefined()
      expect(Buffer.byteLength(JSON.stringify(definition))).toBeLessThan(512)
      const baseTools = exposed.filter((entry) => entry.function.name !== "docs_lookup")
      expect(baseTools.map((entry) => entry.function.name)).toEqual(
        definitions(baseline).map((entry) => entry.function.name),
      )
      expect(baseTools).toEqual(definitions(baseline))
      expect(messageDigest(initial)).toBe(messageDigest(baseline))
      expect(JSON.stringify(followUp.messages)).toContain(decision)

      const { profile } = yield* post<Companion.InitializeResult>(url, project, "/companion", {
        requestID: "docs-lookup-replay",
      })
      const chat = yield* post<{ id: string }>(url, profile.directory, "/session", {
        mode: "chat",
        title: "Chat replay",
        companionID: profile.id,
      })
      yield* llm.text("Understood.")
      yield* send(url, profile.directory, chat.id)
      const chatBody = (yield* llm.inputs).at(-1)!
      expect(definitions(chatBody).some((entry) => entry.function.name === "docs_lookup")).toBe(false)
      expect(JSON.stringify(chatBody.messages)).not.toContain(decision)
    }),
  60_000,
)
