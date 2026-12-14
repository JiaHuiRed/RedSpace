import { Agent, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici"
import { shouldProxy } from "./proxy"

export function installDesktopProxy(
  resolveProxy: (origin: string) => Promise<string | undefined>,
  direct = getGlobalDispatcher(),
) {
  const previous = getGlobalDispatcher()
  const agents = new Map<string, ProxyAgent>()
  const router = new Agent()
  router.dispatch = (options, handler) => {
    const origin = String(options.origin)
    if (!shouldProxy(origin)) return direct.dispatch(options, handler)
    void resolveProxy(origin).then((proxy) => {
      if (!proxy) return direct.dispatch(options, handler)
      let agent = agents.get(proxy)
      if (!agent) {
        agent = new ProxyAgent(proxy)
        agents.set(proxy, agent)
        if (agents.size > 8) {
          const oldest = agents.keys().next().value!
          void agents.get(oldest)?.close().catch(() => {})
          agents.delete(oldest)
        }
      }
      return agent.dispatch(options, handler)
    }).catch((reason: unknown) => {
      const error = reason instanceof Error ? reason : new Error(String(reason))
      if (handler.onError) handler.onError(error)
      else {
        const pending: Dispatcher.DispatchController = {
          aborted: true, paused: false, reason: error, abort() {}, pause() {}, resume() {},
        }
        handler.onResponseError?.(pending, error)
      }
    })
    return true
  }
  setGlobalDispatcher(router)
  return () => {
    setGlobalDispatcher(previous)
    void Promise.allSettled([...agents.values()].map((agent) => agent.close()))
    agents.clear()
  }
}
