import { expect, test } from "bun:test"
import { withLoopback } from "./network-env"

test("proxy bypass preserves user entries across desktop initialization and shell reload", () => {
  expect(withLoopback()).toBe("127.0.0.1,localhost,::1")
  const list = withLoopback(" .example.org, LOCALHOST, , 127.0.0.1:4096,::1 ")
  expect(list).toBe(".example.org,LOCALHOST,127.0.0.1:4096,::1,127.0.0.1")
  expect(withLoopback(list)).toBe(list)
})
