import { stat } from "node:fs/promises"
import { createConnection } from "node:net"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CancellationTokenSource,
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node"
import { Filesystem } from "@/util/filesystem"
import { withTimeout } from "@/util/timeout"

export type ReferenceInput = {
  file: string
  line: number
  character: number
  verifyDeclaration?: boolean
  signal?: AbortSignal
}

export function matchesDefinition(raw: unknown, input: ReferenceInput) {
  const targets = Array.isArray(raw) ? raw : [raw]
  if (targets.length !== 1) return false
  const target = targets[0]
  const start = (target?.targetSelectionRange ?? target?.range)?.start
  if (start?.line !== input.line || start.character !== input.character) return false
  try {
    return path.relative(input.file, fileURLToPath(target.targetUri ?? target.uri)) === ""
  } catch {
    return false
  }
}

// Cancel only this request on a shared language server. The enclosing
// interruptible Effect also releases its waiter if a server ignores cancellation.
export async function requestSymbolData<T = unknown>(
  connection: MessageConnection,
  method: string,
  params: object,
  signal?: AbortSignal,
) {
  if (!signal) return connection.sendRequest<T>(method, params)
  signal.throwIfAborted()
  const source = new CancellationTokenSource()
  const cancel = () => source.cancel()
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const result = await connection.sendRequest<T>(method, params, source.token)
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener("abort", cancel)
    source.dispose()
  }
}

// A lexical guess is never sufficient. The *same* server must first identify
// the exact declaration, including the selection inside a LocationLink.
export async function requestReferences(connection: MessageConnection, input: ReferenceInput) {
  if (input.signal?.aborted) return []
  const position = {
    textDocument: { uri: pathToFileURL(input.file).href },
    position: { line: input.line, character: input.character },
  }
  if (input.verifyDeclaration) {
    const definition = await requestSymbolData(connection, "textDocument/definition", position, input.signal)
    if (!matchesDefinition(definition, input)) return []
  }
  if (input.signal?.aborted) return []
  const result = await requestSymbolData(connection, "textDocument/references", {
    ...position,
    context: { includeDeclaration: true },
  }, input.signal)
  return Array.isArray(result) ? result : []
}

export async function godotRoot(file: string, workspace: string) {
  for (let dir = path.dirname(file); Filesystem.contains(workspace, dir); dir = path.dirname(dir)) {
    if (
      await stat(path.join(dir, "project.godot")).then(
        (info) => info.isFile(),
        () => false,
      )
    )
      return dir
    if (dir === path.dirname(dir)) break
  }
}

// Read only from an existing local editor. Never start a game, send document
// contents, mutate editor buffers, or send shutdown/exit to the shared server.
export async function editorReferences(root: string, port: number, input: ReferenceInput) {
  if (input.signal?.aborted) return []
  const socket = createConnection({ host: "127.0.0.1", port })
  const connection = createMessageConnection(new StreamMessageReader(socket), new StreamMessageWriter(socket))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    socket.destroy()
    connection.dispose()
  }
  let mismatch = false
  let bytes = 0
  const limit = 2 * 1024 * 1024
  socket.on("data", (data) => {
    bytes += data.length
    if (bytes > limit) close()
  })
  socket.on("error", close)
  socket.on("close", close)
  input.signal?.addEventListener("abort", close, { once: true })
  connection.onNotification("gdscript_client/changeWorkspace", () => {
    mismatch = true
  })
  connection.onNotification("window/showMessage", (message) => {
    if (message?.type === 2) mismatch = true
  })
  connection.listen()
  async function lookup() {
    // Do not queue writes on a connecting socket. A refused connection must
    // settle cleanly even if the RPC transport is already disposed.
    const connected = await new Promise<boolean>((resolve) => {
      socket.once("connect", () => resolve(true))
      socket.once("close", () => resolve(false))
    })
    if (!connected || closed) return []
    const init = await connection.sendRequest<{ capabilities?: { referencesProvider?: boolean } }>("initialize", {
      processId: null,
      rootUri: pathToFileURL(root).href,
      capabilities: {},
    })
    if (mismatch || !init?.capabilities?.referencesProvider) return []
    await connection.sendNotification("initialized", {})
    const result = await requestReferences(connection, input)
    return closed || mismatch || bytes > limit ? [] : result
  }
  try {
    return await withTimeout(lookup(), 4000)
  } catch {
    return []
  } finally {
    input.signal?.removeEventListener("abort", close)
    close()
  }
}
