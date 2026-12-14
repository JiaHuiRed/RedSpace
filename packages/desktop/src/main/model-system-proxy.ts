import { connect } from "node:net"

/** Chromium returns an ordered PAC list; an explicit DIRECT entry ends the lookup. */
export async function selectModelSystemProxy(
  route: string,
  refused: (host: string, port: number) => Promise<boolean> = localPortRefused,
): Promise<string | undefined> {
  for (const choice of route.split(";")) {
    if (/^DIRECT$/i.test(choice.trim())) return undefined
    const match = /^(PROXY|HTTPS)\s+(\S+)$/i.exec(choice.trim())
    if (!match) continue
    const proxy = new URL(`${match[1]!.toUpperCase() === "HTTPS" ? "https" : "http"}://${match[2]}`)
    const host = proxy.hostname.replace(/^\[|\]$/g, "")
    if (/^(localhost|::1|127\.\d+\.\d+\.\d+)$/i.test(host)
      && await refused(host, Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)))) continue
    return proxy.href
  }
  return undefined
}

// A refused local TCP port means the desktop proxy is no longer listening.
// Choose the route before dispatch; never replay an already sent model request.
function localPortRefused(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const finish = (refused: boolean) => {
      socket.destroy()
      resolve(refused)
    }
    socket.setTimeout(350, () => finish(false))
    socket.once("connect", () => finish(false))
    socket.once("error", (error: NodeJS.ErrnoException) => finish(
      error.code === "ECONNREFUSED" || Boolean(error instanceof AggregateError && error.errors.length
        && error.errors.every((item) => item?.code === "ECONNREFUSED")),
    ))
  })
}
