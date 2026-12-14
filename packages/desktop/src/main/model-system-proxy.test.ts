import { expect, test } from "bun:test"
import { createServer } from "node:net"
import { selectModelSystemProxy } from "./model-system-proxy"

test("system route honors DIRECT and does not bypass a remote HTTPS proxy", async () => {
  const doNotProbe = async () => { throw new Error("unexpected local TCP probe") }
  expect(await selectModelSystemProxy("DIRECT; PROXY 127.0.0.1:7890", doNotProbe)).toBeUndefined()
  expect(await selectModelSystemProxy("HTTPS corp.example:8443; DIRECT", doNotProbe)).toBe("https://corp.example:8443/")
  expect(await selectModelSystemProxy("PROXY 127.0.0.1:7890; PROXY fallback.example:80", async () => true))
    .toBe("http://fallback.example/")
})

test("a running app stops using a refused local proxy port and resumes after it opens again", async () => {
  const server = createServer((socket) => socket.end())
  const listen = (port: number) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  await listen(0)
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("missing TCP test listener")
  const url = `http://127.0.0.1:${address.port}/`
  try {
    expect(await selectModelSystemProxy(`PROXY 127.0.0.1:${address.port}`)).toBe(url)
    await close()
    expect(await selectModelSystemProxy(`PROXY 127.0.0.1:${address.port}`)).toBeUndefined()
    await listen(address.port)
    expect(await selectModelSystemProxy(`PROXY 127.0.0.1:${address.port}`)).toBe(url)
  } finally {
    if (server.listening) await close()
  }
})
