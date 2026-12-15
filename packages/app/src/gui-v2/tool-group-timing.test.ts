import { expect, test } from "bun:test"
import type { ToolPart } from "@redcode-ai/sdk/v2/client"
import { groupTiming } from "./tool-group-timing"

function timing(index: number, start: number, end: number, spans: number[][] | null = [[start, end]], id = "a") {
  return {
    id: "part_" + index,
    callID: "call_" + index,
    messageID: "msg",
    sessionID: "ses",
    tool: "read",
    type: "tool",
    state: {
      status: "completed",
      title: "",
      output: "",
      input: {},
      time: { start, end },
      metadata: { redspaceBatch: { index, start, end, spans, id } },
    },
  } satisfies ToolPart
}

test("the wall span includes queue gaps and approval time, only execution overlaps contribute savings", () => {
  expect(groupTiming([timing(0, 0, 1000), timing(1, 400, 1400)])).toEqual({ elapsed: 1400, saved: 600 })
  expect(
    groupTiming([
      timing(0, 0, 1000, [
        [0, 200],
        [800, 1000],
      ]),
      timing(1, 400, 1400),
    ]),
  ).toEqual({ elapsed: 1400, saved: 200 })
  expect(groupTiming([timing(0, 0, 1000), timing(1, 2200, 2400)])).toEqual({ elapsed: 2400, saved: undefined })
  expect(groupTiming([timing(0, 0, 1000), timing(1, 0, 800), timing(2, 0, 900)])).toEqual({
    elapsed: 1000,
    saved: 1700,
  })
})

test("missing, malformed, legacy and interrupted groups cannot advertise savings", () => {
  const a = timing(0, 0, 1000)
  expect(groupTiming([a, timing(2, 400, 1400)])).toBeUndefined()
  expect(groupTiming([a, timing(1, 400, 1400, [[0, 1400]])])).toBeUndefined()
  expect(groupTiming([a, timing(1, 400, 1400, null, "b")])).toBeUndefined()
  expect(groupTiming([a, timing(1, 400, 1400, null)])?.saved).toBeUndefined()
  for (const status of ["running", "error", "completed"]) {
    expect(groupTiming([a, { state: { status, metadata: {} } } as ToolPart])).toBeUndefined()
  }
})
