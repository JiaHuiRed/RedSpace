import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { asSchema, jsonSchema, type JSONSchema7 } from "ai"
import { dropSession, settlePromptCaches } from "../../src/session/prompt-caches"
import { PromptPin } from "../../src/session/prompt-pin"

// 261029 Red prompt-pin：会话级 prompt 钉住的磁盘延伸（重启续接防 MCP 升级打穿前缀缓存）。
// 测试用独立目录，绝不碰 live 数据目录里的 prompt-pin/。

const pinDir = path.join(os.tmpdir(), "redcode-prompt-pin-test")

const defs = () =>
  new Map([
    [
      "bash",
      { description: "run shell", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ],
    ["grep", { description: "search files", inputSchema: { type: "object", properties: { pattern: {} } } }],
  ])

beforeEach(async () => {
  process.env["REDCODE_PROMPT_PIN_DIR"] = pinDir
  await fs.rm(pinDir, { recursive: true, force: true })
})

afterAll(async () => {
  delete process.env["REDCODE_PROMPT_PIN_DIR"]
  await fs.rm(pinDir, { recursive: true, force: true })
})

describe("prompt-pin", () => {
  test("save→load 往返，tools 序列化逐字节一致（前缀稳定的硬要求）", async () => {
    PromptPin.save({ sessionID: "ses_a", tools: defs(), mcpGuide: "mcp guide text" })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_a")
    expect(pin).toBeDefined()
    expect(pin!.sessionID).toBe("ses_a")
    expect(pin!.mcpGuide).toBe("mcp guide text")
    // JSON 往返键序保持插入序：恢复后再序列化必须与首轮序列化逐字节一致，
    // 否则 overlay 后发出去的工具 schema 字节变了，pin 就白做
    expect(JSON.stringify(pin!.tools)).toBe(JSON.stringify(Object.fromEntries(defs())))
  })

  test("mcpGuide 为 undefined 时往返保持 undefined（不回退成现算）", async () => {
    PromptPin.save({ sessionID: "ses_a", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_a")
    expect(pin).toBeDefined()
    expect(pin!.mcpGuide).toBeUndefined()
  })

  test("会话隔离：别的会话读不到", async () => {
    PromptPin.save({ sessionID: "ses_a", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    expect(PromptPin.load("ses_b")).toBeUndefined()
  })

  test("损坏的 JSON 弃用不抛错", async () => {
    PromptPin.save({ sessionID: "ses_a", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    await fs.writeFile(path.join(pinDir, "ses_a.json"), "{not json", "utf-8")
    expect(PromptPin.load("ses_a")).toBeUndefined()
  })

  test("drop 之后读不到", async () => {
    PromptPin.save({ sessionID: "ses_a", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    expect(PromptPin.load("ses_a")).toBeDefined()
    PromptPin.drop("ses_a")
    await PromptPin.flush()
    expect(PromptPin.load("ses_a")).toBeUndefined()
  })

  // 261222 Red 内存回收（1h TTL）不再删盘上 pin：空闲 1h+ 后回来还要靠旧 system/消息快照停住前缀。
  // 实测 ses_ffe5d64cda929：空档 108 分钟后 system 重读中途改过的 MEMORY.md（+555B）→ 152k 全 miss。
  test("dropSession（缓存回收）不删盘上 pin，system 与消息快照原样保留", async () => {
    const system = { scope: "test", env: ["environment"], instructions: ["instructions"] }
    PromptPin.save({
      sessionID: "ses_evict", tools: defs(), mcpGuide: "guide", system,
      messages: new Map([["msg_a", [{ type: "text", text: "hello" }]]]), nativeRevision: "rev-1",
    })
    await PromptPin.flush()
    dropSession("ses_evict")
    await PromptPin.flush()
    const pin = PromptPin.load("ses_evict")
    expect(pin).toBeDefined()
    expect(pin!.system).toEqual(system)
    expect(pin!.messages).toEqual({ msg_a: [{ type: "text", text: "hello" }] })
    expect(pin!.nativeRevision).toBe("rev-1")
  })

  // 261222 Red 盘上 pin 72h 过期：供应商硬盘缓存通常数小时到几天即清，不再沿用旧系统段。
  test("超过 PIN_TTL_MS 的 pin 弃用，未过期的仍恢复", async () => {
    await fs.mkdir(pinDir, { recursive: true })
    const base = { version: 3, tools: Object.fromEntries(defs()) }
    const HOUR = 60 * 60 * 1000
    await fs.writeFile(
      path.join(pinDir, "ses_old.json"),
      JSON.stringify({ ...base, sessionID: "ses_old", savedAt: Date.now() - 73 * HOUR }),
      "utf-8",
    )
    await fs.writeFile(
      path.join(pinDir, "ses_fresh.json"),
      JSON.stringify({ ...base, sessionID: "ses_fresh", savedAt: Date.now() - 71 * HOUR }),
      "utf-8",
    )
    expect(PromptPin.load("ses_old")).toBeUndefined()
    expect(PromptPin.load("ses_fresh")).toBeDefined()
  })

  test("invalid or future savedAt cannot extend the lifetime of a pin", async () => {
    await fs.mkdir(pinDir, { recursive: true })
    const sessionID = "ses_invalid_time"
    for (const savedAt of [String(Date.now()), [Date.now()], Date.now() + 3_600_000]) {
      await fs.writeFile(
        path.join(pinDir, sessionID + ".json"),
        JSON.stringify({ version: 3, sessionID, savedAt, tools: {} }),
      )
      expect(PromptPin.load(sessionID)).toBeUndefined()
    }
  })

  test("periodic cleanup reclaims expired files below the count limit and keeps fresh pins", async () => {
    const old = path.join(pinDir, "ses_stale.json")
    const savedAt = Date.now() - 73 * 3_600_000
    await fs.mkdir(pinDir, { recursive: true })
    await fs.writeFile(old, JSON.stringify({ version: 3, sessionID: "ses_stale", savedAt, tools: {} }))
    await fs.utimes(old, new Date(savedAt), new Date(savedAt))
    const save = (sessionID: string) => PromptPin.save({ sessionID, tools: defs(), mcpGuide: undefined })
    save("ses_keep")
    for (let i = 0; i < 200; i++) save("ses_active")
    await PromptPin.flush()
    expect(await Bun.file(old).exists()).toBe(false)
    expect(PromptPin.load("ses_keep")?.sessionID).toBe("ses_keep")
  })

  test("无 pin 目录时 load 静默返回 undefined", () => {
    expect(PromptPin.load("ses_never")).toBeUndefined()
  })

  // 261029 Red P1 回归：真实 AI SDK Schema 对象直接 stringify 会丢 Symbol 标记只剩
  // { jsonSchema: ... } 残缺对象，消费端 prepareTools 的 asSchema() 分派会把它当函数
  // 调用直接 TypeError。落盘前必须提取纯数据，恢复端重建成 Schema 对象。
  test("真实 AI SDK Schema 回环：落盘纯数据，重建后可过 asSchema 且内容一致", async () => {
    const rawSchema = { type: "object", properties: { command: { type: "string" } } }
    const schema = jsonSchema(rawSchema as JSONSchema7)
    PromptPin.save({
      sessionID: "ses_real",
      tools: new Map([["bash", { description: "run shell", inputSchema: schema }]]),
      mcpGuide: undefined,
    })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_real")
    expect(pin).toBeDefined()
    // 落盘的是纯 JSON Schema 数据，不是残缺的 { jsonSchema: ... } 包装
    expect(pin!.tools["bash"]!.inputSchema).toEqual(rawSchema)
    // 消费端重建后走 prepareTools 同款 asSchema 路径不抛，且与原始 Schema 数据一致
    const rebuilt = jsonSchema(pin!.tools["bash"]!.inputSchema as JSONSchema7)
    expect(await asSchema(rebuilt).jsonSchema).toEqual(await asSchema(schema).jsonSchema)
  })

  test("a legacy Responses freeform stub cannot discard the pinned read schema or recording reference", async () => {
    await fs.mkdir(pinDir, { recursive: true })
    const sessionID = "ses_media"
    const read = { description: "previous read", inputSchema: { type: "object", properties: { filePath: {} } } }
    const messages = { msg_media: [{ type: "file", url: "file:///sample.mp4" }] }
    const file = path.join(pinDir, `${sessionID}.json`)
    for (const type of ["string", "object"]) {
      const tools = { read, apply_patch: { inputSchema: { type } } }
      await fs.writeFile(file, JSON.stringify({ version: 3, sessionID, savedAt: Date.now(), tools, messages }), "utf8")
      const pin = PromptPin.load(sessionID)
      if (type === "object") expect(pin).toBeUndefined()
      else {
        expect(pin?.tools).toEqual({ read })
        expect(pin?.messages).toEqual(messages)
      }
    }
  })

  // 261029 Red P2 回归：JSON 语法合法但结构损坏的 pin 必须弃用回退，
  // 不能流到消费端的 Object.entries/overlay 上炸掉冷启动轮
  test("合法 JSON 但结构损坏弃用", async () => {
    await fs.mkdir(pinDir, { recursive: true })
    const write = (name: string, content: unknown) =>
      fs.writeFile(path.join(pinDir, name), JSON.stringify(content), "utf-8")
    // 261117 Red 版本号跟随 VERSION（当前 3）：这里要测的是结构校验，不是版本弃用，
    // 写死旧版本会让用例被版本号提前拦下、结构校验变成假绿。
    const base = { version: 3, savedAt: Date.now() }
    await write("ses_null.json", { ...base, sessionID: "ses_null", tools: null })
    await write("ses_arr.json", { ...base, sessionID: "ses_arr", tools: [] })
    await write("ses_nodsc.json", {
      ...base,
      sessionID: "ses_nodsc", tools: { bash: { inputSchema: { type: "object" } } }, // 缺 description
    })
    await write("ses_nosch.json", { ...base, sessionID: "ses_nosch", tools: { bash: { description: "x" } } }) // 缺 inputSchema
    expect(PromptPin.load("ses_null")).toBeUndefined()
    expect(PromptPin.load("ses_arr")).toBeUndefined()
    expect(PromptPin.load("ses_nodsc")).toBeUndefined()
    expect(PromptPin.load("ses_nosch")).toBeUndefined()
  })

  // 261117 Red F-07：消息 parts 快照跨进程往返。冷恢复要靠它避免重新 transform。
  test("消息快照往返：parts 逐字节一致，nativeRevision 一并保留", async () => {
    const parts = new Map<string, unknown[]>([
      ["msg_a", [{ type: "text", text: "hello", id: "prt_1" }]],
      ["msg_b", [{ type: "text", text: "with recall block", id: "prt_2" }]],
    ])
    PromptPin.save({ sessionID: "ses_m", tools: defs(), mcpGuide: undefined, messages: parts, nativeRevision: "rev-7" })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_m")
    expect(pin!.nativeRevision).toBe("rev-7")
    // 逐字节比对是前缀稳定的硬要求：恢复后的 parts 必须与落盘时完全相同
    expect(JSON.stringify(pin!.messages)).toBe(JSON.stringify(Object.fromEntries(parts)))
  })

  // 261202 图片驱逐结算跨进程保留：重开后必须沿用同一批 part key，不能按新尾部重数。
  test("驱逐集合往返：冷恢复读回同一批 part key", async () => {
    PromptPin.save({ sessionID: "ses_e", tools: defs(), mcpGuide: undefined, evicted: ["prt_a", "prt_b"] })
    await PromptPin.flush()
    expect(PromptPin.load("ses_e")?.evicted).toEqual(["prt_a", "prt_b"])
  })

  test("没有驱逐集合时字段不出现", async () => {
    PromptPin.save({ sessionID: "ses_e", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    expect(PromptPin.load("ses_e")?.evicted).toBeUndefined()
  })

  test("only bounded, validated shell facts survive a cold restore", async () => {
    const sessionID = "ses_receipts"
    const first = { anchor: "msg_step", lines: ["background-job123: stopped: signal SIGTERM"] }
    const save = async (lines: string[]) => {
      PromptPin.save({
        sessionID, tools: defs(), mcpGuide: undefined,
        notices: [{ ...first, lines }, { anchor: first.anchor, source: "page", digest: "not-for-disk" }],
      })
      await PromptPin.flush()
      return PromptPin.load(sessionID)
    }
    expect((await save(first.lines))?.receipts).toEqual([first])
    expect((await save(["background-job123: exit 0\ninjected text"]))?.receipts).toBeUndefined()
    expect((await save(Array(17).fill("background-job123: exit 0")))?.receipts).toBeUndefined()
  })

  test("没有消息快照时字段不出现（旧调用方行为不变）", async () => {
    PromptPin.save({ sessionID: "ses_m", tools: defs(), mcpGuide: undefined })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_m")
    expect(pin!.messages).toBeUndefined()
    expect(pin!.nativeRevision).toBeUndefined()
  })

  test("dropMessages 只清消息快照，保留系统段、tools 与 mcpGuide", async () => {
    const system = { scope: "test", env: ["environment"], instructions: ["instructions"] }
    PromptPin.save({
      sessionID: "ses_m", tools: defs(), mcpGuide: "guide", system,
      messages: new Map([["msg_a", [{ type: "text", text: "x" }]]]), transformed: new Set(["msg_a"]),
      notices: [{ anchor: "msg_a", lines: ["background-test: exit 0"] }],
      nativeRevision: "rev-1",
    })
    await PromptPin.flush()
    PromptPin.dropMessages("ses_m")
    await PromptPin.flush()
    const pin = PromptPin.load("ses_m")
    expect(pin).toBeDefined()
    expect(pin!.messages).toBeUndefined()
    expect(pin!.receipts).toBeUndefined()
    expect(pin!.transformed).toBeUndefined()
    expect(pin!.nativeRevision).toBeUndefined()
    expect(pin!.system).toEqual(system)
    expect(pin!.mcpGuide).toBe("guide")
    expect(JSON.stringify(pin!.tools)).toBe(JSON.stringify(Object.fromEntries(defs())))
  })

  test("dropMessages 对不存在的会话静默无操作", async () => {
    PromptPin.dropMessages("ses_never")
    await PromptPin.flush()
    expect(PromptPin.load("ses_never")).toBeUndefined()
  })

  test("a cold read during compaction never sees unsettled messages or hides the next snapshot", async () => {
    const sessionID = "ses_cold_settle"
    const system = { scope: "test", env: [], instructions: ["fixed"] }
    const save = (text: string) =>
      PromptPin.save({
        sessionID, system, tools: defs(), mcpGuide: "guide",
        messages: new Map([["msg_a", [{ type: "text", text }]]]), transformed: new Set(["msg_a"]),
        nativeRevision: "revision",
      })
    save("stale")
    await PromptPin.flush()
    dropSession(sessionID)
    settlePromptCaches(sessionID, "compaction")
    // Deliberately read before the queued atomic replacement can run.
    const pending = PromptPin.load(sessionID)
    expect(pending?.system).toEqual(system)
    expect(pending?.mcpGuide).toBe("guide")
    expect(pending?.tools).toEqual(Object.fromEntries(defs()))
    expect(pending?.messages).toBeUndefined()
    expect(pending?.transformed).toBeUndefined()
    expect(pending?.nativeRevision).toBeUndefined()
    save("new")
    await PromptPin.flush()
    expect(PromptPin.load(sessionID)?.messages?.msg_a).toEqual([{ type: "text", text: "new" }])
  })

  test("unmodified history pins reference ordinary images and reject changed trust or owner", async () => {
    const sessionID = "ses_ordinary"
    const id = "msg_image"
    const file = {
      id: "prt_image", type: "file", mime: "image/png", sessionID, messageID: id,
      url: "data:image/png;base64," + "A".repeat(180 * 1024),
    }
    const text = { type: "text", text: "attached note" }
    PromptPin.save({ sessionID, tools: defs(), mcpGuide: undefined, messages: new Map([[id, [text, file]]]) })
    await PromptPin.flush()
    const raw = await fs.readFile(path.join(pinDir, sessionID + ".json"), "utf8")
    expect(raw).not.toContain("base64")
    const read = (source: unknown) =>
      PromptPin.load(sessionID, [{ info: { id, sessionID }, parts: [source] }])?.messages?.[id]
    expect(read(file)).toEqual([text, file])
    expect(read({ ...file, metadata: { trust: "untrusted" } })).toBeUndefined()
    expect(read({ ...file, mime: "application/octet-stream" })).toBeUndefined()
    expect(read({ ...file, sessionID: "ses_parent" })).toBeUndefined()
    expect(read({ ...file, url: file.url.replace("AAAA", "BBBB") })).toBeUndefined()
    expect(read(undefined)).toBeUndefined()
  })

  test("large attachments restore only from the same unchanged source and respect settlement", async () => {
    const sessionID = "ses_ref"
    const id = "msg_ref"
    const text = { type: "text", text: "pinned recall" }
    const file = {
      id: "prt_file", type: "file", mime: "image/png", sessionID, messageID: id,
      url: "data:image/png;base64," + "A".repeat(600 * 1024),
    }
    const tool = {
      id: "prt_read", type: "tool", tool: "read", sessionID, messageID: id,
      state: { status: "completed", attachments: [file] },
    }
    const save = (source: typeof file | typeof tool) =>
      PromptPin.save({
        sessionID, tools: defs(), mcpGuide: undefined,
        messages: new Map([[id, [text, source]]]), transformed: new Set([id]), stableMessages: true,
      })
    const read = (source: unknown, owner = sessionID) =>
      PromptPin.load(sessionID, [{ info: { id, sessionID: owner }, parts: [source] }])
    save(file)
    await PromptPin.flush()
    const raw = await fs.readFile(path.join(pinDir, sessionID + ".json"), "utf8")
    expect(Buffer.byteLength(raw)).toBeLessThan(4096)
    expect(raw).not.toContain("base64")
    expect(read(file)?.messages?.[id]).toEqual([text, file])
    expect(read({ ...file, url: file.url + "A" })?.messages?.[id]).toBeUndefined()
    expect(read({ ...file, id: "prt_other" })?.transformed).toEqual([])
    expect(read(file, "ses_other")?.messages?.[id]).toBeUndefined()
    expect(PromptPin.load(sessionID)?.messages?.[id]).toBeUndefined()
    const damaged = JSON.parse(raw)
    delete damaged.referencedMessages[id][1].files
    await fs.writeFile(path.join(pinDir, sessionID + ".json"), JSON.stringify(damaged))
    expect(read(file)?.messages?.[id]).toEqual([text, file]) // Original digest-only format.
    delete damaged.referencedMessages[id][1].digest
    await fs.writeFile(path.join(pinDir, sessionID + ".json"), JSON.stringify(damaged))
    expect(read(file)?.messages?.[id]).toBeUndefined()
    expect(read(file)?.tools.bash).toBeDefined()
    save(tool)
    await PromptPin.flush()
    expect(read(tool)?.messages?.[id]).toEqual([text, tool])
    expect(read({ ...tool, tool: "computer_type" })?.messages?.[id]).toBeUndefined()
    const renamed = { ...file, filename: "processed.png", metadata: { label: "reference" } }
    const renamedTool = { ...tool, state: { ...tool.state, attachments: [renamed] } }
    save(renamedTool)
    await PromptPin.flush()
    expect(read(tool)?.messages?.[id]).toEqual([text, renamedTool])
    expect(read({ ...tool, tool: "other" })?.messages?.[id]).toBeUndefined()
    const changed = { ...tool, state: { ...tool.state, attachments: [{ ...file, url: file.url + "B" }] } }
    expect(read(changed)?.messages?.[id]).toBeUndefined()
    save(renamed)
    await PromptPin.flush()
    expect(read(file)?.messages?.[id]).toEqual([text, renamed])
    expect(read({ ...file, sessionID: "ses_other" })?.messages?.[id]).toBeUndefined()
    expect(read({ ...file, messageID: "msg_wrong" })?.messages?.[id]).toBeUndefined()
    expect(read({ ...file, url: file.url + "B" })?.messages?.[id]).toBeUndefined()
    const pathOnDisk = path.join(pinDir, sessionID + ".json")
    const altered = JSON.parse(await fs.readFile(pathOnDisk, "utf8"))
    altered.referencedMessages[id][1].files[0].filename = "different.png"
    await fs.writeFile(pathOnDisk, JSON.stringify(altered))
    expect(read(file)?.messages?.[id]).toBeUndefined()
    PromptPin.dropMessages(sessionID)
    expect(read(tool)?.messages).toBeUndefined()
    await PromptPin.flush()
    expect(read(tool)?.messages).toBeUndefined()
    expect(read(tool)?.tools.bash).toBeDefined()
  })

  test("没有改写时，消息快照超上限继续保留近期正文", async () => {
    const chunk = "x".repeat(200 * 1024)
    const parts = new Map<string, unknown[]>([
      ["msg_old", [{ type: "text", text: chunk }]],
      ["msg_mid", [{ type: "text", text: chunk }]],
      ["msg_new", [{ type: "text", text: chunk }]],
    ])
    PromptPin.save({ sessionID: "ses_big", tools: defs(), mcpGuide: undefined, messages: parts })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_big")
    const kept = Object.keys(pin!.messages!)
    // 200KB × 3 = 600KB > 512KB：保留最近两条，丢掉最老的
    expect(kept).toEqual(["msg_mid", "msg_new"])
  })

  test("消息快照优先保留最早的改写，仍按完整 JSON 计算上限", async () => {
    const chunk = "字".repeat(90 * 1024)
    PromptPin.save({
      sessionID: "ses_big", tools: defs(), mcpGuide: undefined,
      messages: new Map([
        ["msg_first", [{ type: "text", text: chunk }]],
        ["msg_next", [{ type: "text", text: chunk }]],
        ["msg_recent", [{ type: "text", text: "recent" }]],
      ]),
      transformed: new Set(["msg_first", "msg_next"]),
    })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_big")!
    expect(Object.keys(pin.messages!)).toEqual(["msg_first", "msg_recent"])
    expect(pin.transformed).toEqual(["msg_first"])
    expect(Buffer.byteLength(JSON.stringify(pin.messages))).toBeLessThanOrEqual(512 * 1024)
  })

  test("reuses an immutable snapshot's size without freezing the size of a replacement with the same ID", async () => {
    let serializations = 0
    const huge = "字".repeat(180 * 1024)
    const messages = new Map<string, unknown[]>([
      ["msg_changed", [{ toJSON: () => { serializations++; return { type: "text", text: huge } } }]],
      ["msg_recent", [{ type: "text", text: "recent" }]],
    ])
    const save = () => PromptPin.save({
      sessionID: "ses_bytes", tools: defs(), mcpGuide: undefined, messages,
      stableMessages: true, transformed: new Set(["msg_changed"]),
    })
    save()
    save()
    await PromptPin.flush()
    expect(serializations).toBe(1) // The oversized body was measured once and never serialized into a file.
    expect(Object.keys(PromptPin.load("ses_bytes")!.messages!)).toEqual(["msg_recent"])

    messages.set("msg_changed", [{ type: "text", text: "replacement" }])
    save()
    await PromptPin.flush()
    const pin = PromptPin.load("ses_bytes")!
    expect(Object.entries(pin.messages!)).toEqual(Array.from(messages))
    expect(pin.transformed).toEqual(["msg_changed"])
  })

  // 261118 Red 硬上限收紧：单条自身超限直接放弃，不让「至少保留一条」突破上限吃 GB 级磁盘
  test("单条消息本身超上限时放弃该条，快照字段不出现", async () => {
    const huge = "x".repeat(600 * 1024)
    PromptPin.save({
      sessionID: "ses_huge", tools: defs(), mcpGuide: undefined,
      messages: new Map([["msg_only", [{ type: "text", text: huge }]]]),
    })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_huge")
    expect(pin).toBeDefined()
    expect(pin!.messages).toBeUndefined()
  })

  test("多条中一条超限：跳过它，仍保留未超限的最近消息", async () => {
    const huge = "x".repeat(600 * 1024)
    const small = [{ type: "text", text: "ok" }]
    const parts = new Map<string, unknown[]>([["msg_huge", [{ type: "text", text: huge }]], ["msg_small", small]])
    PromptPin.save({ sessionID: "ses_mix", tools: defs(), mcpGuide: undefined, messages: parts })
    await PromptPin.flush()
    const pin = PromptPin.load("ses_mix")
    expect(Object.keys(pin!.messages!)).toEqual(["msg_small"])
    expect(pin!.messages!["msg_small"]).toEqual(small)
  })

  // 261117 Red F-07：消息快照结构损坏时单独丢弃，不能连累工具 pin 的复用
  test("消息快照结构损坏只丢消息，tools 仍可复用", async () => {
    await fs.mkdir(pinDir, { recursive: true })
    const write = (name: string, content: unknown) =>
      fs.writeFile(path.join(pinDir, name), JSON.stringify(content), "utf-8")
    const base = { version: 3, savedAt: Date.now(), tools: Object.fromEntries(defs()) }
    await write("ses_mnull.json", { ...base, sessionID: "ses_mnull", messages: null })
    await write("ses_marr.json", { ...base, sessionID: "ses_marr", messages: [] })
    await write("ses_mbad.json", { ...base, sessionID: "ses_mbad", messages: { msg_a: "not-an-array" } })
    for (const id of ["ses_mnull", "ses_marr", "ses_mbad"]) {
      const pin = PromptPin.load(id)
      expect(pin).toBeDefined()
      expect(pin!.messages).toBeUndefined()
      expect(pin!.tools["bash"]!.description).toBe("run shell")
    }
  })
})
