import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME } from "@redcode-ai/core/util/media-reference"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { VideoSelections, videoKey, type VideoRead } from "../../src/session/codex-video"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"
import { readCodexVideo, type CodexVideoSource } from "../../src/provider/codex-video"

const model = "gpt-6.3-astra"
const turn = { "x-codex-turn-metadata": { model } }
const host = "https://chatgpt.com/backend-api"
const upload = "https://example.blob.core.windows.net/media?sig=private"
const download = "https://files.oaiusercontent.com/test?sig=private"
const source: CodexVideoSource = {
  ref: "sediment://file_private",
  duration: 4,
  width: 640,
  height: 320,
  fps: 25,
  audio: true,
}
const image = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
}
const sound = {
  type: "audio",
  mimeType: "audio/wav",
  data: "UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==",
}
function result(info: unknown, ...parts: unknown[]) {
  return { structuredContent: null, content: [{ type: "text", text: JSON.stringify(info) }, ...parts] }
}

function fixture() {
  const controller = new AbortController()
  const remembered: CodexVideoSource[] = []
  const calls: { name: string; arguments: Record<string, unknown>; _meta: Record<string, unknown> }[] = []
  const transfers: { url: string; headers: Headers; body: string; redirect?: string }[] = []
  const posts: unknown[] = []
  const views: unknown[] = []
  const tools = ["get_metadata", "video_view"].map((action) => ({
    name: `video_understanding.${action}`,
    _meta: {
      connector_id: "connector",
      _codex_apps: { resource_uri: `app://video/${action}/`, extra: true, root_turn_id: "private" },
      "openai/fileParams": action === "get_metadata" ? ["path"] : [],
    },
  }))
  const state = {
    upload,
    download,
    pages: 1,
    listed: 0,
    structured: false,
    ref: source.ref,
    opened: 0,
    finalized: 0,
    retry: false,
    controller,
    views,
    calls,
    transfers,
    posts,
    remembered,
    tools,
  }
  const input: Parameters<typeof readCodexVideo>[0] = {
    signal: controller.signal,
    remember: (value) => remembered.push(value),
    upload: {
      name: "test.mp4",
      size: 4,
      open() {
        state.opened++
        return new Response("test").body!
      },
    },
    async request(url, init) {
      expect(init.redirect).toBe("error")
      if (init.method === "GET") return new Response(null, { status: 405 })
      const body = JSON.parse(String(init.body))
      if (url.startsWith(`${host}/files`)) expect(new Headers(init.headers).get("accept")).toBe("application/json")
      if (url === `${host}/files`) {
        posts.push(body)
        return Response.json({
          file_id: "file_private",
          upload_url: state.upload,
          upload_headers: { "x-ms-version": "2023-11-03", authorization: "private", cookie: "private" },
        })
      }
      if (url === `${host}/files/file_private/uploaded`) {
        state.finalized++
        if (state.retry && state.finalized === 1) return Response.json({ status: "retry" })
        return Response.json({
          status: "success",
          download_url: state.download,
          file_name: "private",
          mime_type: "video/mp4",
        })
      }
      expect(url).toBe(`${host}/ps/mcp`)
      expect(new Headers(init.headers).get("X-OpenAI-Product-Sku")).toBe("codex")
      function reply(value: unknown, sse = false) {
        const rpc = { jsonrpc: "2.0", id: body.id, result: value }
        if (!sse) return Response.json(rpc)
        return new Response(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (body.method === "initialize") {
        state.listed = 0
        return reply({
          protocolVersion: body.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        })
      }
      if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 })
      if (body.method === "tools/list") {
        expect(body.params._meta).toEqual(turn)
        expect(body.params.cursor).toBe(state.listed ? String(state.listed) : undefined)
        if (++state.listed < state.pages) return reply({ tools: [], nextCursor: String(state.listed) })
        return reply({ tools: [{ name: "ignored", inputSchema: null }, ...tools] })
      }
      expect(body.method).toBe("tools/call")
      calls.push(body.params)
      if (body.params.name === "video_understanding.get_metadata") {
        const info = {
          source_ref: state.ref,
          duration_seconds: 4,
          width: 640,
          height: 320,
          has_audio: true,
          source_fps: 25,
          extra: "private",
        }
        return reply(
          state.structured ? { ...result({ source_ref: "private" }), structuredContent: info } : result(info),
        )
      }
      expect(body.params.name).toBe("video_understanding.video_view")
      return reply(views.shift(), views.length > 0)
    },
  }
  function read() {
    return readCodexVideo(input, async (url, init) => {
      expect(init?.method).toBe("PUT")
      transfers.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: await new Response(init?.body).text(),
        redirect: init?.redirect,
      })
      return new Response(null, { status: 201 })
    })
  }
  return { state, input, read }
}

const mp4 = Buffer.from("00000018667479706d7034320000000069736f6d6d703432", "hex")

async function selection(dir: string) {
  const file = path.join(dir, "test.mp4")
  await Bun.write(file, mp4)
  const sessionID = SessionID.descending()
  const messageID = MessageID.ascending()
  const part: MessageV2.FilePart = {
    type: "file", id: PartID.ascending(), sessionID, messageID, mime: CODEX_VIDEO_REFERENCE_MIME,
    filename: "test.mp4", url: pathToFileURL(file).href,
  }
  const info: MessageV2.User = {
    id: messageID, role: "user", sessionID, agent: "redmind", time: { created: Date.now() },
    model: { providerID: ProviderID.openai, modelID: ModelID.make(model) },
  }
  const selections = new VideoSelections()
  const { input, state } = fixture()
  const auth = {
    account: "first",
    check: async () => {},
    request: input.request,
  }
  const login = async () => auth
  const reader = (parent = messageID, parts = [part]) => {
    const fn = selections.readers(sessionID, parent, [{ info, parts }], login).get(videoKey(file))
    if (!fn) throw new Error("missing video reader")
    return fn
  }
  const confirmations: string[] = []
  const clip: Parameters<VideoRead>[0] = {
    file, signal: state.controller.signal, range: { start: 0, end: 4 },
    confirm: async (target, size) => {
      confirmations.push(target)
      expect(size).toBe(mp4.length)
      return true
    },
  }
  return { part, info, file, selections, auth, login, reader, clip, state, confirmations }
}

test("a path alone, restored history, a different parent, account type or fork grant no upload", async () => {
  await using dir = await tmpdir()
  const { selections, info, part, reader, file, login, clip, confirmations } = await selection(dir.path)
  await expect(reader()(clip)).rejects.toThrow("Select the video again")
  selections.capture([part])
  await expect(reader(MessageID.ascending())(clip)).rejects.toThrow("Select the video again")
  await expect(reader(info.id, [{ ...part, id: PartID.ascending() }])(clip)).rejects.toThrow("Select the video again")
  const sessionID = SessionID.descending()
  const fork = selections.readers(sessionID, info.id, [{ info: { ...info, sessionID }, parts: [{ ...part, sessionID }] }], login)
  await expect(fork.get(videoKey(file))?.(clip)).rejects.toThrow("Select the video again")
  const deny = selections.readers(info.sessionID, info.id, [{ info, parts: [part] }], undefined)
  await expect(deny.get(videoKey(file))?.(clip)).rejects.toThrow("subscription")
  const local = { ...part, id: PartID.ascending(), mime: MEDIA_REFERENCE_MIME }
  expect(selections.readers(info.sessionID, info.id, [{ info, parts: [part, local] }], login).size).toBe(0)
  expect(confirmations).toEqual([])
})

test("concurrent, refused or cancelled reads cannot repeat a confirmation or start a transfer", async () => {
  await using dir = await tmpdir()
  for (const cancel of [false, true]) {
    const { selections, part, reader, clip, state } = await selection(dir.path)
    selections.capture([part])
    const gate = Promise.withResolvers<boolean>()
    const entered = Promise.withResolvers<void>()
    const first = reader()({ ...clip, confirm: () => { entered.resolve(); return gate.promise } })
    await Promise.race([entered.promise, first])
    await expect(reader()(clip)).rejects.toThrow("No repeat upload")
    if (cancel) state.controller.abort()
    gate.resolve(cancel)
    await expect(first).rejects.toThrow(cancel ? /abort/i : /declined/)
    await expect(reader()({ ...clip, signal: new AbortController().signal })).rejects.toThrow("No repeat upload")
    expect(state.posts).toHaveLength(0)
  }
})

test("video confirmation binds the open file, rejects a replaced file and ignores a disguised non-video", async () => {
  await using dir = await tmpdir()
  const { selections, part, reader, clip, file, state } = await selection(dir.path)
  selections.capture([part])
  await expect(reader()({
    ...clip,
    confirm: async () => {
      await Bun.write(file, Buffer.concat([mp4, Buffer.from("extra")]))
      return true
    },
  })).rejects.toThrow("changed")
  const fresh = await selection(dir.path)
  await Bun.write(file, "a text file with an mp4 extension")
  fresh.selections.capture([fresh.part])
  await expect(fresh.reader()(fresh.clip)).rejects.toThrow("matching file header")
  expect(fresh.confirmations).toEqual([])
  expect(state.posts).toHaveLength(0)
})

test("an approved local selection reuses only its account's in-memory source, never retries an uncertain PUT", async () => {
  await using dir = await tmpdir()
  const { selections, part, reader, clip, auth, state, confirmations } = await selection(dir.path)
  selections.capture([part])
  state.views.push(result({ next_cursor: "another" }, image), result({}, sound), result({}, image, sound))
  const puts: number[] = []
  const put = async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(upload)
    expect(init?.method).toBe("PUT")
    const bytes = await new Response(init?.body).arrayBuffer()
    expect(Buffer.from(bytes)).toEqual(mp4)
    puts.push(bytes.byteLength)
    if (puts.length === 2) throw new Error("ambiguous transfer")
    return new Response(null, { status: 201 })
  }
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(put, { preconnect: () => {} }))
  try {
    const first = await reader()(clip)
    expect(first.attachments.map((a) => a.mime)).toEqual(["audio/wav", "image/png"])
    const next = reader(MessageID.ascending())
    await next(clip)
    auth.account = "other"
    await expect(next(clip)).rejects.toThrow("subscription")
    expect(state.posts).toHaveLength(1)
    expect(confirmations).toEqual([clip.file])
    expect(puts).toEqual([mp4.length])
    const fresh = await selection(dir.path)
    fresh.selections.capture([fresh.part])
    await expect(fresh.reader()(fresh.clip)).rejects.toThrow("upload failed")
    await expect(fresh.reader()(fresh.clip)).rejects.toThrow("No repeat upload")
    expect(puts).toHaveLength(2)
  } finally {
    mock.mockRestore()
  }
})

test("uploads once, polls, follows SSE cursor with original parameters and keeps final WAV first", async () => {
  const { state, read } = fixture()
  state.retry = true
  state.views.push(
    result({ next_cursor: "private" }, ...Array(12).fill(image)),
    result({ next_cursor: null }, ...Array(4).fill(image), sound),
  )
  const value = await read()
  expect(state.posts).toEqual([
    {
      file_name: "test.mp4",
      file_size: 4,
      use_case: "codex",
      codex_connector_id: "connector",
      codex_action_name: "get_metadata",
      codex_model: model,
    },
  ])
  expect(state.opened).toBe(1)
  expect(state.finalized).toBe(2)
  expect(state.transfers).toHaveLength(1)
  expect(state.transfers[0]).toMatchObject({ url: upload, body: "test", redirect: "error" })
  const headers = state.transfers[0].headers
  expect(headers.get("x-ms-blob-type")).toBe("BlockBlob")
  expect(headers.get("x-ms-version")).toBe("2023-11-03")
  expect(headers.get("content-length")).toBe("4")
  expect(headers.has("authorization")).toBe(false)
  expect(headers.has("cookie")).toBe(false)
  expect(state.remembered).toEqual([source])
  expect(state.calls[0].arguments).toEqual({
    path: { file_name: "test.mp4", file_id: "file_private", download_url: download, mime_type: "video/mp4" },
  })
  const args = { source_ref: source.ref, start: 0, end: 4, fps: 4, modalities: ["frames", "audio"], resolution: 320 }
  expect(state.calls[1].arguments).toEqual(args)
  expect(state.calls[2].arguments).toEqual({ ...args, cursor: "private" })
  for (const call of state.calls) {
    const id = call._meta.callId
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(call._meta).toEqual({
      ...turn,
      callId: id,
      _codex_apps: { resource_uri: `app://video/${call.name.split(".")[1]}/`, extra: true, call_id: id },
    })
  }
  expect(value.attachments).toHaveLength(17)
  expect(value.attachments[0].mime).toBe("audio/wav")
  expect(value.output).not.toMatch(/private|sediment:|https:|base64/)
})

test("discovers page 18, verifies before opening, prefers structured metadata and follows the text cursor", async () => {
  const { state, input, read } = fixture()
  state.pages = 18
  state.structured = true
  state.upload = "https://files.chatgpt.com/media?sig=private"
  let checked = 0
  input.upload!.beforePut = async () => {
    expect(state.posts).toHaveLength(1)
    expect(state.opened).toBe(0)
    checked++
  }
  state.views.push(
    {
      ...result({ next_cursor: "next" }, { type: "text", text: "Frame 1 at 0.020s" }, image),
      structuredContent: { next_cursor: null },
    },
    result({}, { type: "text", text: "private 1s" }, image, { type: "text", text: "Audio: 0.1s" }, sound),
  )
  const value = await read()
  expect(state.listed).toBe(18)
  expect(checked).toBe(1)
  expect(state.remembered).toEqual([source])
  expect(value.attachments.map((item) => item.filename)).toEqual([
    "audio-1-0.1s.wav",
    "frame-1-0.02s.png",
    "frame-2-est-0.25s.png",
  ])
  expect(value.output).toContain("start + i / fps")
  expect(value.output).not.toContain("private")
})

test("beforePut denial or cancellation cannot open the stream or leak the callback error", async () => {
  for (const abort of [true, false]) {
    const { state, input, read } = fixture()
    input.upload!.beforePut = async () => {
      if (abort) return state.controller.abort("private")
      throw new Error(`private ${upload}`)
    }
    await expect(read()).rejects.toThrow(abort ? /^Media read cancelled\.$/ : /^Codex video upload failed\.$/)
    expect(state.opened).toBe(0)
    expect(state.transfers).toHaveLength(0)
  }
})

test("refuses insecure download links before metadata", async () => {
  const { state, read } = fixture()
  state.download = "http://files.chatgpt.com/?sig=private"
  await expect(read()).rejects.toThrow(/^Untrusted Codex video download destination\.$/)
  expect(state.calls).toHaveLength(0)
})

test("cached source bypasses upload and supports a 60s audio window", async () => {
  const { state, input, read } = fixture()
  input.source = { ...source, duration: 100 }
  input.range = { start: 2, mode: "audio" }
  state.views.push(result({}, sound))
  const value = await read()
  expect(state.opened).toBe(0)
  expect(state.posts).toHaveLength(0)
  expect(state.calls[0].arguments).toMatchObject({ start: 2, end: 62, modalities: ["audio"] })
  expect(value.output).toContain("continue with start: 62")
})

test("identity mismatch is never remembered or returned", async () => {
  const { state, read } = fixture()
  state.ref = "sediment://file_other"
  await expect(read()).rejects.toThrow("Codex video metadata failed.")
  expect(state.remembered).toHaveLength(0)
  expect(state.calls).toHaveLength(1)
})

test("refuses untrusted upload hosts before opening the file", async () => {
  const { state, read } = fixture()
  state.upload = "https://files.oaiusercontent.com.invalid/path?sig=private"
  await expect(read()).rejects.toThrow("Untrusted")
  expect(state.opened).toBe(0)
})

test("missing, mismatched or over-limit video tools stop before upload", async () => {
  for (const issue of ["missing", "connector", "params", "action", "pages"]) {
    const { state, read } = fixture()
    if (issue === "missing") state.tools.pop()
    if (issue === "connector") state.tools[1]._meta.connector_id = "other"
    if (issue === "params") state.tools[0]._meta["openai/fileParams"].push("other")
    if (issue === "action") state.tools[1]._meta._codex_apps.resource_uri = "app://video/other"
    if (issue === "pages") state.pages = 19
    await expect(read()).rejects.toThrow("unavailable")
    expect(state.posts).toHaveLength(0)
    expect(state.listed).toBe(issue === "pages" ? 18 : 1)
  }
})

test("cancelled and failed requests redact transport details", async () => {
  const { state, input, read } = fixture()
  input.request = async () => {
    throw new Error(`Authorization: private ${upload} ${source.ref} ${image.data}`)
  }
  await expect(read()).rejects.toThrow(/^Codex video discovery failed\.$/)
  state.controller.abort(new Error("private"))
  await expect(read()).rejects.toThrow(/^Media read cancelled\.$/)
  expect(state.opened).toBe(0)
})

test("aborting the signed PUT stops finalization without retrying or exposing its reason", async () => {
  const { state, input } = fixture()
  await expect(
    readCodexVideo(input, async (_, init) => {
      state.controller.abort(new Error(`private ${upload}`))
      init?.signal?.throwIfAborted()
      return new Response(null, { status: 201 })
    }),
  ).rejects.toThrow(/^Media read cancelled\.$/)
  expect(state.opened).toBe(1)
  expect(state.finalized).toBe(0)
  expect(state.calls).toHaveLength(0)
})

test("limits requested frames and windows; default fps stays under the frame cap", async () => {
  const { state, input, read } = fixture()
  input.source = { ...source, duration: 100, audio: false }
  input.range = { end: 30, fps: 1 }
  await expect(read()).rejects.toThrow("Maximum 24")
  input.range = { end: 31 }
  await expect(read()).rejects.toThrow("0.001–30")
  input.range = { start: 1 }
  state.views.push(result({}, { type: "text", text: "private" }, image))
  const value = await read()
  expect(state.calls[0].arguments).toMatchObject({ start: 1, end: 31, fps: 0.8, modalities: ["frames"] })
  expect(value.output).toContain("incomplete")
  expect(value.output).not.toContain("private")
})

test("rejects cursor loops, partial results and tool errors without returning earlier pages", async () => {
  for (const last of [
    result({ next_cursor: "private" }, image),
    result({}, image),
    { ...result({}, sound), isError: true },
  ]) {
    const { state, input, read } = fixture()
    input.source = source
    state.views.push(result({ next_cursor: "private" }, image), last)
    await expect(read()).rejects.toThrow(/pagination|Missing requested|invalid result/)
    expect(state.calls).toHaveLength(2)
  }
})

test("enforces per-WAV, cumulative data URL and frame limits", async () => {
  const data = image.data.slice(0, 32) + "A".repeat(4 * 1024 * 1024 - 32)
  for (const pages of [
    [result({}, image, { ...sound, data })],
    [result({ next_cursor: "private" }, { ...image, data }), result({}, { ...image, data }, sound)],
    [result({}, ...Array(25).fill(image), sound)],
  ]) {
    const { state, input, read } = fixture()
    input.source = source
    state.views.push(...pages)
    await expect(read()).rejects.toThrow(/budget|Too many/)
  }
})
