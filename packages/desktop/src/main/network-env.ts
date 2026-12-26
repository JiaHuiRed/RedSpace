import * as http from "node:http"
import { getCACertificates, setDefaultCACertificates } from "node:tls"

type Logger = Pick<Console, "warn">

export function useSystemCertificates(log: Logger) {
  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  } catch (error) {
    log.warn("failed to load system certificates", error)
  }
}

export function withLoopback(value = "") {
  const entries = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!entries.some((entry) => entry.toLowerCase() === host)) entries.push(host)
  }
  return entries.join(",")
}

// Each process owns its Node proxy settings. Reapply after importing the user's shell environment.
export function useEnvProxy(log: Logger) {
  for (const key of ["NO_PROXY", "no_proxy"]) process.env[key] = withLoopback(process.env[key])
  try {
    // Electron's Node runtime exposes this API ahead of the bundled Node types.
    const node = http as typeof http & { setGlobalProxyFromEnv(): void }
    node.setGlobalProxyFromEnv()
  } catch (error) {
    log.warn("failed to load proxy environment", error)
  }
}
