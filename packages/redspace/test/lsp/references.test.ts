import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { once } from "node:events"
import { createServer } from "node:net"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node"
import { editorReferences, matchesDefinition, requestReferences } from "@/lsp/references"

const root = path.resolve("project with spaces")
const input = { file: path.join(root, "hero.gd"), line: 2, character: 5, verifyDeclaration: true }
const uri = pathToFileURL(input.file).href
const range = { start: { line: 2, character: 5 } }
const location = { uri, range }

test("only one definition at the exact file and selection confirms a lexical declaration", () => {
  expect(matchesDefinition(location, input)).toBe(true)
  expect(matchesDefinition([{ targetUri: uri, targetSelectionRange: range }], input)).toBe(true)
  for (const response of [
    null,
    [],
    [location, location],
    { uri: "invalid", range },
    { uri: uri + ".bak", range },
    { uri, range: { start: { line: 2, character: 6 } } },
    { targetUri: uri, targetRange: range, targetSelectionRange: { start: { line: 0, character: 0 } } },
  ])
    expect(matchesDefinition(response, input)).toBe(false)
})

test("a cancelled lookup sends RPC cancellation without closing a shared language server", async () => {
  const queries = new PassThrough()
  const replies = new PassThrough()
  const client = createMessageConnection(new StreamMessageReader(replies), new StreamMessageWriter(queries))
  const server = createMessageConnection(new StreamMessageReader(queries), new StreamMessageWriter(replies))
  const ctrl = new AbortController()
  let cancelled = 0
  server.onRequest("textDocument/references", (_params, token) => {
    if (cancelled) return [location]
    return new Promise<unknown[]>((resolve) => {
      token.onCancellationRequested(() => {
        cancelled++
        resolve([location])
      })
      ctrl.abort()
    })
  })
  server.listen()
  client.listen()
  try {
    const request = { ...input, verifyDeclaration: false }
    await expect(requestReferences(client, { ...request, signal: ctrl.signal })).rejects.toThrow()
    expect(cancelled).toBe(1)
    expect(await requestReferences(client, request)).toEqual([location])
  } finally {
    client.dispose()
    server.dispose()
    queries.destroy()
    replies.destroy()
  }
})

test("Godot references use a read-only session and stop at mismatched projects, unverified definitions or cancellation", async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const server = createServer((socket) => {
    const rpc = createMessageConnection(new StreamMessageReader(socket), new StreamMessageWriter(socket))
    rpc.onRequest("initialize", async (params) => {
      calls.push(params.rootUri)
      if (scenario === "project") await rpc.sendNotification("gdscript_client/changeWorkspace", {})
      return { capabilities: { referencesProvider: true } }
    })
    rpc.onNotification("initialized", () => calls.push("initialized"))
    rpc.onRequest("textDocument/definition", () => {
      calls.push("definition")
      if (scenario === "abort") controller.abort()
      return scenario === "wrong" ? null : location
    })
    rpc.onRequest("textDocument/references", (params) => {
      calls.push(params.textDocument.uri)
      return params.context.includeDeclaration ? [location] : []
    })
    rpc.onNotification((method) => calls.push(method))
    rpc.listen()
    socket.on("close", () => rpc.dispose())
  })
  let scenario = "ok"
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected TCP port")
  const port = address.port
  try {
    for (scenario of ["ok", "project", "wrong", "abort"]) {
      calls.length = 0
      const result = await editorReferences(root, port, { ...input, signal: controller.signal })
      expect(result).toEqual(scenario === "ok" ? [location] : [])
      const expected = [pathToFileURL(root).href]
      if (scenario !== "project") expected.push("initialized", "definition")
      if (scenario === "ok") expected.push(uri)
      expect(calls).toEqual(expected)
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  expect(await editorReferences(root, port, input)).toEqual([])
})
