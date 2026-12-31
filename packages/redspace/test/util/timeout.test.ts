import { expect, test } from "bun:test"
import { withTimeout } from "../../src/util/timeout"

test("withTimeout forwards an already resolved value", async () => {
  await expect(withTimeout(Promise.resolve("fast"), 100)).resolves.toBe("fast")
})

test("withTimeout rejects a pending operation at its deadline", async () => {
  const pending = Promise.withResolvers<never>().promise
  await expect(withTimeout(pending, 1)).rejects.toThrow("Operation timed out after 1ms")
})
