import { expect, test } from "bun:test"
import { formatDuration } from "../../src/util/format"

test.each([
  [-1, ""],
  [0, ""],
  [1, "1s"],
  [59, "59s"],
  [60, "1m"],
  [61, "1m 1s"],
  [3599, "59m 59s"],
  [3600, "1h"],
  [3660, "1h 1m"],
  [86399, "23h 59m"],
  [86400, "~1 day"],
  [172800, "~2 days"],
  [604799, "~6 days"],
  [604800, "~1 week"],
  [1209600, "~2 weeks"],
  [1609200, "~2 weeks"],
] as const)("formatDuration(%i) returns '%s'", (seconds, expected) => {
  expect(formatDuration(seconds)).toBe(expected)
})
