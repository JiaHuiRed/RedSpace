import { createServer, type Server } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { Agent } from "undici"
import { installDesktopProxy } from "../../src/util/desktop-proxy-dispatcher"

const received: string[] = []
let connects = 0
let lookups = 0
const upstream = (route: string) => createServer(async (request, response) => {
  let body = ""
  for await (const chunk of request) body += chunk
  const entry = `${route}-${body}`
  received.push(entry)
  response.end(entry)
})
const listen = (server: Server) => new Promise<number>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
})
const originServer = upstream("direct")
const tunnelServer = upstream("proxied")
const upstreamPort = await listen(originServer)
const tunnelPort = await listen(tunnelServer)
const proxy = createServer()
proxy.on("connect", (_request, client, head) => {
  connects++
  const target = connect(tunnelPort, "127.0.0.1", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    if (head.length) target.write(head)
    client.pipe(target).pipe(client)
  })
  client.on("close", () => target.destroy())
  target.on("error", () => client.destroy())
})
const proxyPort = await listen(proxy)
const agent = new Agent({
  connect: {
    lookup: (_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]),
  },
})
delete process.env.NO_PROXY
delete process.env.no_proxy
let active = false
const restore = installDesktopProxy(async () => {
  lookups++
  return active ? `http://127.0.0.1:${proxyPort}` : undefined
}, agent)
try {
  for (let i = 1; i <= 5; i++) {
    active = i % 2 === 0
    const host = i === 5 ? "127.0.0.1" : "example.invalid"
    await (await fetch(`http://${host}:${upstreamPort}/model`, {
      method: "POST",
      body: String(i),
      signal: AbortSignal.timeout(3_000),
    })).text()
  }
  console.log(JSON.stringify({ received, connects, lookups }))
} finally {
  restore()
  await agent.close()
  await Promise.all([originServer, tunnelServer, proxy].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
}
