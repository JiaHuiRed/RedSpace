#!/usr/bin/env node
// GUI V2 session workflow -- loopback OpenAI-compatible scripted model.
//
// Unlike the older send fixture's echo mock, this one answers with real
// assistant tool_calls (OpenAI chat-completions wire format) so the real
// sidecar executes its own tools:
//
//   WF_READ <nonce>      -> read  { filePath: "notes/workflow-read-note.md" }
//                           then, after the real tool result, a Markdown reply
//                           containing a fenced TypeScript block.
//   WF_QUESTION <nonce>  -> question { questions: [...] } with options 继续/稍后
//                           then a final reply that reports whether the tool
//                           result actually carried the answer label.
//   WF_EDIT <nonce>      -> write { filePath: "notes/workflow-edit.txt", ... }
//                           then a short completion reply.
//   WF_REJECT <nonce>    -> read on the same note; the final reply reports
//                           whether the tool result is an error/rejection.
//   WF_SLOW <nonce>      -> a deliberately slow text stream (~30s) that a real
//                           session.abort must terminate.
//   WF_AFTER_STOP <nonce>-> quick text, proving the session can continue.
//
// A follow-up request (last message role = "tool") is matched by tool_call_id;
// every scripted tool call is emitted at most once, so a buggy client cannot
// turn this into a tool-call loop. Any unscripted conversation request is
// counted and answered neutrally; the driver fails on unexpectedCount > 0.
//
// Privacy: this mock never records user text, message bodies, headers or
// credentials. /__state only exposes script names, counts, booleans and
// durations. Binds 127.0.0.1 only.
//
// Usage:
//   node workflow-mock.mjs --port <port> [--nonce <text>] [--state-out <file>]
import { createServer } from "node:http"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

function parse(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) out[key] = true
    else {
      out[key] = next
      i++
    }
  }
  return out
}

const options = parse(process.argv.slice(2))
const port = Number(options.port)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("usage: node workflow-mock.mjs --port <port> [--nonce <text>] [--state-out <file>]")
  process.exit(2)
}
const nonce = typeof options.nonce === "string" ? options.nonce : "gui-v2-workflow"
const host = "127.0.0.1"
const stateFile = typeof options["state-out"] === "string" ? path.resolve(options["state-out"]) : undefined
const slowPieces = Number(options["slow-pieces"] ?? 120)
const slowIntervalMs = Number(options["slow-interval-ms"] ?? 250)

const scripts = {
  read: { started: 0, toolCall: 0, final: 0 },
  question: { started: 0, toolCall: 0, final: 0 },
  edit: { started: 0, toolCall: 0, final: 0 },
  reject: { started: 0, toolCall: 0, final: 0 },
  afterReject: { started: 0, toolCall: 0, final: 0 },
  slow: { started: 0, toolCall: 0, final: 0, aborted: 0, completed: 0 },
  afterStop: { started: 0, toolCall: 0, final: 0 },
}
let titleCount = 0
let unexpectedCount = 0
let conversationCount = 0
let seq = 0
const requests = []
// tool_call_id -> { script, nonce, label }
const pendingCalls = new Map()

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && typeof part.text === "string") return part.text
      return ""
    })
    .join("")
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && message.role === "user") return textOf(message.content)
  }
  return ""
}

function isTitleRequest(messages) {
  return messages.some(
    (message) =>
      message &&
      message.role === "user" &&
      textOf(message.content).trimStart().startsWith("Generate a title for this conversation"),
  )
}

function lastToolResult(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && message.role === "tool" && typeof message.tool_call_id === "string") {
      return { callID: message.tool_call_id, content: textOf(message.content) }
    }
    if (message && message.role === "user") break
  }
  return undefined
}

function scriptOf(text) {
  if (/\bWF_READ\b/.test(text)) return "read"
  if (/\bWF_QUESTION\b/.test(text)) return "question"
  if (/\bWF_EDIT\b/.test(text)) return "edit"
  if (/\bWF_REJECT\b/.test(text)) return "reject"
  if (/\bWF_AFTER_REJECT\b/.test(text)) return "afterReject"
  if (/\bWF_SLOW\b/.test(text)) return "slow"
  if (/\bWF_AFTER_STOP\b/.test(text)) return "afterStop"
  return undefined
}

function snapshot() {
  return {
    nonce,
    port,
    conversationCount,
    titleCount,
    unexpectedCount,
    scripts,
    requests,
  }
}

function persist() {
  if (!stateFile) return
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, JSON.stringify(snapshot(), null, 2))
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

function readJson(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error("request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      } catch (error) {
        reject(error)
      }
    })
    req.on("error", reject)
  })
}

const enc = (value) => `data: ${JSON.stringify(value)}\n\n`

function openStream(res, entry) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  return {
    id: `chatcmpl-workflow-${entry.index}`,
    created: Math.floor(Date.now() / 1000),
    model: entry.model ?? "workflow-mock",
    send(delta, finish, usage) {
      if (res.writableEnded || res.destroyed) return false
      res.write(
        enc({
          id: `chatcmpl-workflow-${entry.index}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: entry.model ?? "workflow-mock",
          choices: [{ index: 0, delta, finish_reason: finish ?? null }],
          ...(usage ? { usage } : {}),
        }),
      )
      return true
    },
    finish() {
      if (res.writableEnded || res.destroyed) return
      res.write("data: [DONE]\n\n")
      res.end()
    },
  }
}

function streamText(res, entry, text, options = {}) {
  const stream = openStream(res, entry)
  stream.send({ role: "assistant", content: "" })
  const pieces = options.pieces ?? text.split(/(\s+)/).filter(Boolean)
  const intervalMs = options.intervalMs ?? 8
  let offset = 0
  let closed = false
  const timer = setInterval(() => {
    if (closed) return
    if (offset >= pieces.length) {
      clearInterval(timer)
      stream.send({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
      stream.finish()
      entry.done = true
      entry.durationMs = Date.now() - entry.startedAt
      if (entry.script === "slow") scripts.slow.completed++
      persist()
      return
    }
    stream.send({ content: pieces[offset++] })
  }, intervalMs)
  res.on("close", () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    entry.aborted = true
    entry.done = false
    if (entry.script === "slow") scripts.slow.aborted++
    persist()
  })
}

function streamToolCall(res, entry, name, args) {
  const stream = openStream(res, entry)
  const callID = `call_workflow_${seq}_${name}`
  pendingCalls.set(callID, { script: entry.script, nonce, label: entry.label })
  entry.toolCalls = 1
  entry.toolName = name
  stream.send({
    role: "assistant",
    content: null,
    tool_calls: [{ index: 0, id: callID, type: "function", function: { name, arguments: "" } }],
  })
  const serialized = JSON.stringify(args)
  const chunkSize = Math.max(1, Math.ceil(serialized.length / 3))
  for (let offset = 0; offset < serialized.length; offset += chunkSize) {
    stream.send({ tool_calls: [{ index: 0, function: { arguments: serialized.slice(offset, offset + chunkSize) } }] })
  }
  stream.send({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
  stream.finish()
  entry.done = true
  persist()
  return callID
}

const READ_FINAL = [
  `WF_READ_DONE ${nonce}`,
  "",
  "### 夹具读取结果",
  "",
  "```ts",
  "export const fixtureValue = 42",
  "```",
  "",
  "以上内容来自只读夹具文件。",
].join("\n")

function toolScript(script, label) {
  if (script === "read") {
    return {
      tool: "read",
      args: { filePath: "notes/workflow-read-note.md" },
    }
  }
  if (script === "edit") {
    return {
      tool: "write",
      args: { filePath: "notes/workflow-edit.txt", content: `workflow-edit ${nonce}\n` },
    }
  }
  if (script === "reject") {
    return {
      tool: "read",
      args: { filePath: "notes/workflow-read-note.md" },
    }
  }
  if (script === "question") {
    return {
      tool: "question",
      args: {
        questions: [
          {
            question: "请选择工作流测试分支",
            header: "工作流选择",
            options: [
              { label: "继续", description: "继续完成夹具流程" },
              { label: "稍后", description: "留待后续再处理" },
            ],
            custom: true,
          },
        ],
      },
    }
  }
  return undefined
}

function finalFor(entry, toolContent) {
  if (entry.script === "read") return READ_FINAL
  if (entry.script === "edit") return `WF_EDIT_DONE ${nonce}`
  if (entry.script === "question") {
    const matched = toolContent.includes("继续") && !toolContent.includes("Unanswered")
    return `WF_QUESTION_DONE ${nonce} answer=${matched ? "yes" : "no"}`
  }
  if (entry.script === "reject") {
    const rejected = /reject|denied|deny|permission/i.test(toolContent)
    return `WF_REJECT_DONE ${nonce} rejected=${rejected ? "yes" : "no"}`
  }
  return `WF_UNKNOWN_FINAL ${nonce}`
}

async function handleCompletion(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: { message: "invalid JSON body", type: "invalid_request_error" } })
  }
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const entry = {
    index: ++seq,
    kind: "conversation",
    script: "unexpected",
    model: typeof body?.model === "string" ? body.model : null,
    stream: body?.stream === true,
    toolCalls: 0,
    toolName: null,
    aborted: false,
    done: false,
    startedAt: Date.now(),
    durationMs: 0,
  }
  requests.push(entry)
  persist()

  if (isTitleRequest(messages)) {
    entry.kind = "title"
    titleCount++
    persist()
    const text = `Workflow session ${nonce}`
    if (entry.stream) {
      streamText(res, entry, text)
      entry.durationMs = Date.now() - entry.startedAt
      persist()
      return
    }
    entry.done = true
    entry.durationMs = Date.now() - entry.startedAt
    persist()
    return sendJson(res, 200, {
      id: `chatcmpl-workflow-${entry.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: entry.model ?? "workflow-mock",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }

  const toolResult = lastToolResult(messages)
  if (toolResult) {
    const pending = pendingCalls.get(toolResult.callID)
    if (pending) {
      entry.script = pending.script
      conversationCount++
      // Each scripted call resolves exactly once; drop the id so a repeated
      // tool message cannot produce a second final response.
      pendingCalls.delete(toolResult.callID)
      if (scripts[entry.script]) scripts[entry.script].final++
      const text = finalFor(pending, toolResult.content)
      if (entry.stream) {
        streamText(res, entry, text)
        return
      }
      entry.done = true
      entry.durationMs = Date.now() - entry.startedAt
      persist()
      return sendJson(res, 200, {
        id: `chatcmpl-workflow-${entry.index}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: entry.model ?? "workflow-mock",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    // A tool result we did not script must not restart the user-text script:
    // that would be a tool-call loop. Answer neutrally and count the request.
    entry.script = "unknown-tool-result"
    conversationCount++
    persist()
    const text = `WF_TOOL_RESULT_UNKNOWN ${nonce}`
    if (entry.stream) {
      streamText(res, entry, text)
      return
    }
    entry.done = true
    entry.durationMs = Date.now() - entry.startedAt
    persist()
    return sendJson(res, 200, {
      id: `chatcmpl-workflow-${entry.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: entry.model ?? "workflow-mock",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }

  const userText = lastUserText(messages)
  const script = scriptOf(userText)
  if (!script) {
    entry.script = "unexpected"
    unexpectedCount++
    conversationCount++
    persist()
    const text = `WF_UNEXPECTED ${nonce}`
    if (entry.stream) {
      streamText(res, entry, text)
      return
    }
    entry.done = true
    entry.durationMs = Date.now() - entry.startedAt
    persist()
    return sendJson(res, 200, {
      id: `chatcmpl-workflow-${entry.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: entry.model ?? "workflow-mock",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }

  entry.script = script
  conversationCount++
  scripts[script].started++
  if (script === "afterStop") {
    if (entry.stream) {
      streamText(res, entry, `WF_AFTER_STOP_OK ${nonce}`)
      return
    }
    entry.done = true
    entry.durationMs = Date.now() - entry.startedAt
    persist()
    return sendJson(res, 200, {
      id: `chatcmpl-workflow-${entry.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: entry.model ?? "workflow-mock",
      choices: [{ index: 0, message: { role: "assistant", content: `WF_AFTER_STOP_OK ${nonce}` }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }
  if (script === "afterReject") {
    if (entry.stream) {
      streamText(res, entry, `WF_AFTER_REJECT_OK ${nonce}`)
      return
    }
    entry.done = true
    entry.durationMs = Date.now() - entry.startedAt
    persist()
    return sendJson(res, 200, {
      id: `chatcmpl-workflow-${entry.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: entry.model ?? "workflow-mock",
      choices: [
        { index: 0, message: { role: "assistant", content: `WF_AFTER_REJECT_OK ${nonce}` }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }
  if (script === "slow") {
    const pieces = [`WF_SLOW_START ${nonce} `]
    for (let i = 0; i < slowPieces; i++) pieces.push(`slow-piece-${i} `)
    persist()
    streamText(res, entry, "", { pieces, intervalMs: slowIntervalMs })
    return
  }

  const tool = toolScript(script, nonce)
  if (!tool) {
    entry.script = "unexpected"
    unexpectedCount++
    persist()
    return sendJson(res, 500, { error: { message: "script has no tool", type: "server_error" } })
  }
  scripts[script].toolCall++
  persist()
  if (entry.stream) {
    streamToolCall(res, entry, tool.tool, tool.args)
    return
  }
  const callID = `call_workflow_${entry.index}_${tool.tool}`
  pendingCalls.set(callID, { script, nonce, label: nonce })
  entry.toolCalls = 1
  entry.toolName = tool.tool
  entry.done = true
  entry.durationMs = Date.now() - entry.startedAt
  persist()
  return sendJson(res, 200, {
    id: `chatcmpl-workflow-${entry.index}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: entry.model ?? "workflow-mock",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: callID, type: "function", function: { name: tool.tool, arguments: JSON.stringify(tool.args) } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${host}:${port}`)
  if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true, port, nonce })
  if (url.pathname === "/__state") return sendJson(res, 200, snapshot())
  if (url.pathname === "/__reset" && req.method === "POST") {
    for (const value of Object.values(scripts)) {
      for (const key of Object.keys(value)) value[key] = 0
    }
    requests.length = 0
    pendingCalls.clear()
    titleCount = 0
    unexpectedCount = 0
    conversationCount = 0
    seq = 0
    persist()
    return sendJson(res, 200, snapshot())
  }
  if (url.pathname === "/v1/models" && req.method === "GET") {
    return sendJson(res, 200, {
      object: "list",
      data: [{ id: "workflow-mock", object: "model", created: 0, owned_by: "gui-v2-workflow-fixture" }],
    })
  }
  if (req.method === "POST" && /\/chat\/completions$/.test(url.pathname)) {
    return void handleCompletion(req, res).catch((error) =>
      sendJson(res, 500, { error: { message: String(error), type: "server_error" } }),
    )
  }
  sendJson(res, 404, { error: { message: `not found: ${req.method} ${url.pathname}` } })
})

server.listen(port, host, () => {
  persist()
  console.log(
    JSON.stringify({
      ok: true,
      pid: process.pid,
      port,
      baseURL: `http://${host}:${port}/v1`,
      nonce,
      state: stateFile ?? null,
    }),
  )
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
