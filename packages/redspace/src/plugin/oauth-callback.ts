import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import * as Log from "@redcode-ai/core/util/log"
import { renderAuthErrorPage, renderAuthSuccessPage } from "./auth-page"

const log = Log.create({ service: "plugin.oauth" })
const CALLBACK_TIMEOUT = 5 * 60_000

export interface PkceCodes {
  verifier: string
  challenge: string
}

export function generateState() {
  return randomBytes(32).toString("base64url")
}

export function generatePKCE(bytes: number): PkceCodes {
  const verifier = randomBytes(bytes).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

type Callback<T> = (req: IncomingMessage, res: ServerResponse, login: PromiseWithResolvers<T>) => void

// One registered loopback port per provider. Share the bind in progress, but never
// share a timer, verifier or promise between successive authorization attempts.
export function createOAuthListener<T>(provider: string, port: number) {
  let pending: { handle: Callback<T>; login: PromiseWithResolvers<T> } | undefined
  let listener: ReturnType<typeof listen> | undefined

  function listen() {
    const server = createServer((req, res) => {
      if (!pending) {
        res.writeHead(409).end("No pending authorization")
        return
      }
      pending.handle(req, res, pending.login)
    })
    const ready = new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject)
        server.on("error", (error) => log.warn("callback server error", { provider, error }))
        resolve()
      })
    })
    return { server, ready }
  }

  return async (handle: Callback<T>) => {
    const active = (listener ??= listen())
    const login = Promise.withResolvers<T>()
    pending?.login.reject(new Error(`Superseded by a newer ${provider} authorize request`))
    pending = { handle, login }

    const timer = setTimeout(() => {
      login.reject(new Error("OAuth callback timeout - authorization took too long"))
    }, CALLBACK_TIMEOUT)
    const result = login.promise.finally(() => {
      clearTimeout(timer)
      if (pending?.login !== login) return
      pending = undefined
      listener = undefined
      active.server.close()
    })
    // Abandoning the browser may mean callback() is never called. Its eventual
    // caller must still see the original rejection.
    result.catch(() => {})
    try {
      await active.ready
    } catch (error) {
      login.reject(error)
      throw error
    }
    return { result }
  }
}

export function createCodeCallback<T>(provider: string, redirectUri: string, origins?: ReadonlySet<string>) {
  const redirect = new URL(redirectUri)
  const wait = createOAuthListener<T>(provider, Number(redirect.port))
  const success = renderAuthSuccessPage({ title: `RedSpace - ${provider} Authorization Successful` })
  const failure = (error: string) => renderAuthErrorPage({ title: `RedSpace - ${provider} Authorization Failed`, error })

  return (state: string, exchange: (code: string) => Promise<T>) => {
    let exchanging = false
    return wait((req, res, login) => {
      const url = new URL(req.url || "/", redirect)
      if (origins) {
        const origin = req.headers.origin
        if (origin && origins.has(origin)) {
          res.setHeader("Access-Control-Allow-Origin", origin)
          res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS")
          res.setHeader("Access-Control-Allow-Headers", "Content-Type")
          res.setHeader("Access-Control-Allow-Private-Network", "true")
          res.setHeader("Vary", "Origin")
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204).end()
          return
        }
      }
      if (url.pathname === "/cancel") {
        if (!exchanging) login.reject(new Error("Login cancelled"))
        res.end("Login cancelled")
        return
      }
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404).end("Not found")
        return
      }

      // An error redirect is just as untrusted as a code. Check state before
      // consuming either and allow only one exchange for this attempt.
      const params = url.searchParams
      res.setHeader("Content-Type", "text/html")
      if (exchanging || params.get("state") !== state) {
        res.writeHead(400).end(failure("Invalid state - potential CSRF attack"))
        return
      }
      const error = params.get("error")
      const code = params.get("code")
      if (error || !code) {
        const message = error ? params.get("error_description") || error : "Missing authorization code"
        login.reject(new Error(message))
        res.writeHead(error ? 200 : 400).end(failure(message))
        return
      }
      exchanging = true
      exchange(code).then(login.resolve, login.reject)
      res.end(success)
    })
  }
}
