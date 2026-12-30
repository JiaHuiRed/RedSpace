import {
  pageKey,
  type BrowserScope,
  type PageAccess,
  type PageAccessUpdate,
  type PageCall,
  type PageDriver,
  type PageReply,
  type PageResult,
} from "@redcode-ai/core/project-browser"

// A missing result is a deliberate decline before dispatch. All uncertain outcomes reject.
export function projectChannel(post: (call: PageCall) => void, timeout = 90_000) {
  let sequence = 0
  let pages = new Map<string, PageAccess>()
  const pending = new Map<number, (reply: PageReply) => void>()
  const driver: PageDriver = async (request, signal) => {
    signal?.throwIfAborted()
    const id = ++sequence
    return new Promise<PageResult | undefined>((resolve, reject) => {
      const clear = () => {
        pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
      }
      const cancel = () => {
        clear()
        reject(signal?.reason ?? Error("WebQA timed out. Check the page before continuing."))
        try {
          post({ type: "project-cancel", id })
        } catch {
          /* child exiting */
        }
      }
      const timer = setTimeout(cancel, timeout)
      signal?.addEventListener("abort", cancel, { once: true })
      pending.set(id, (reply) => {
        clear()
        if (reply.error) reject(Error(reply.error))
        else resolve(reply.result)
      })
      try {
        post({ type: "project-page", id, request })
      } catch (error) {
        clear()
        reject(error)
      }
    })
  }
  return {
    driver,
    access(scope: BrowserScope) {
      return pages.size ? pages.get(pageKey(scope)) : undefined
    },
    receive(reply: PageReply | PageAccessUpdate) {
      if (reply.type === "project-access") {
        pages = new Map(reply.pages)
        return
      }
      pending.get(reply.id)?.(reply)
    },
  }
}

export function projectReceiver(driver: PageDriver, lifetime: AbortSignal, reply: (message: PageReply) => void) {
  const active = new Map<number, AbortController>()
  return (message: PageCall) => {
    const { id } = message
    if (message.type === "project-cancel") {
      active.get(id)?.abort()
      return
    }
    if (lifetime.aborted || active.has(id)) return
    const abort = new AbortController()
    active.set(id, abort)
    const signal = AbortSignal.any([lifetime, abort.signal])
    const done = (result: PageReply) => {
      active.delete(id)
      if (!signal.aborted) reply(result)
    }
    void driver(message.request, signal)
      .then(
        (result) => done({ type: "project-result", id, result }),
        (error) =>
          done({
            type: "project-result",
            id,
            error: error instanceof Error ? error.message || "Project page unavailable" : "Project page unavailable",
          }),
      )
      .catch(() => {}) // The utility process may have exited before postMessage.
  }
}
