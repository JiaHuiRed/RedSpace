import { deserializeMessage, STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js"
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

// Search only newly arrived bytes. Keep a bounded, geometrically growing
// partial line so even a one-byte sender cannot accumulate millions of slices.
export class StdioBuffer {
  private partial?: Buffer
  private used = 0
  private readonly limit: number

  constructor(limit = STDIO_DEFAULT_MAX_BUFFER_SIZE) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid MCP frame limit")
    this.limit = limit
  }

  push(chunk: Buffer, emit: (message: JSONRPCMessage) => void) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      const length = this.used + end - start
      // The SDK limit includes the delimiter. A partial line at the exact
      // limit will fail on the next byte, just as in the SDK.
      if (length + Number(newline >= 0) > this.limit) {
        this.clear()
        throw new Error("ReadBuffer exceeded maximum size of " + this.limit + " bytes")
      }
      let line: Buffer
      if (this.used === 0 && newline >= 0) {
        line = chunk.subarray(start, end)
      } else {
        if (!this.partial || this.partial.length < length) {
          const capacity = Math.max(length, 4096, (this.partial?.length ?? 0) * 2)
          const next = Buffer.allocUnsafe(Math.min(this.limit, capacity))
          this.partial?.copy(next, 0, 0, this.used)
          this.partial = next
        }
        chunk.copy(this.partial, this.used, start, end)
        this.used = length
        if (newline < 0) return
        line = this.partial.subarray(0, length)
        this.used = 0
        if (this.partial.length > 65536) this.partial = undefined
      }
      const size = line.at(-1) === 13 ? line.length - 1 : line.length
      emit(deserializeMessage(line.toString("utf8", 0, size)))
      start = newline + 1
    }
  }

  clear() {
    this.partial = undefined
    this.used = 0
  }
}
