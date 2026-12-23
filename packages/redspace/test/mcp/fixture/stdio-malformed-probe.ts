// 261217 Red stdio 畸形报文探针：必须在独立子进程里跑（原因同 stdio-probe.ts）。
// 服务端回一行非法 JSON，transport 应报通用错误并关闭连接，而不是把坏行留给在途请求超时。
import { createStdioClientTransport } from "../../../src/mcp/stdio"

const overflow = process.argv.includes("--overflow")
const server = [
  'process.stdin.on("data", () => {',
  overflow ? '  process.stdout.write("x".repeat(1024))' : '  process.stdout.write("not-json secret-server-value\\n")',
  "  setInterval(() => {}, 1000)",
  "})",
].join("\n")

const transport = createStdioClientTransport({
  command: process.platform === "win32" ? "node" : process.execPath,
  args: ["-e", server],
  stderr: "pipe",
  maxBufferSize: overflow ? 512 : undefined,
})

let errorMessage = ""
const closed = new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Timed out waiting for transport close")), 5_000)
  transport.onerror = (error) => {
    errorMessage = error.message
  }
  transport.onmessage = () => reject(new Error("malformed message should not be delivered"))
  transport.onclose = () => {
    clearTimeout(timer)
    resolve()
  }
})

try {
  await transport.start()
  await transport.send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} })
  await closed
  if (overflow && !errorMessage.includes("exceeded maximum size")) throw new Error("overflow not reported")
  if (!errorMessage) throw new Error("expected a transport error before close")
  if (errorMessage.includes("secret-server-value")) throw new Error(`server value leaked: ${errorMessage}`)
  process.exit(0)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  await transport.close().catch(() => {})
  process.exit(1)
}
