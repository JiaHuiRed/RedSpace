import { expect, test } from "bun:test"
import { subscribeDeepLinks } from "./deep-link-listener"

test("registers before draining cold links, acknowledges ready, and accepts warm links", async () => {
  const initial = Promise.withResolvers<string[]>()
  const events: string[] = []
  let listener: ((urls: string[]) => void) | undefined
  const off = subscribeDeepLinks({
    onDeepLink(receive) {
      events.push("listen")
      listener = receive
      return () => events.push("off")
    },
    consumeInitialDeepLinks() {
      events.push("drain")
      return initial.promise
    },
    async markDeepLinksReady() {
      events.push("ready")
      listener?.(["warm"])
    },
  }, (links) => events.push(...links))
  expect(events).toEqual(["listen", "drain"])
  initial.resolve(["cold"])
  await initial.promise
  expect(events).toEqual(["listen", "drain", "cold", "ready", "warm"])
  off()
  listener?.(["late"])
  expect(events.at(-1)).toBe("off")
})
