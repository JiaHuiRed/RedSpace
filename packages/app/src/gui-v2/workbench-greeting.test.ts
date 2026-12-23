import { expect, test } from "bun:test"
import { codeGreetings } from "@/i18n/code-greetings"
import { codeGreetingKeys, greetingBucket } from "@/utils/greeting"
import { greetingFor } from "./workbench-home-data"

test("workbench greetings change at local time boundaries", () => {
  for (const [first, last, slot] of [
    [5, 10, "morning"],
    [11, 12, "noon"],
    [13, 17, "afternoon"],
    [18, 22, "evening"],
    [23, 4, "night"],
  ] as const) {
    expect(greetingBucket(first)).toBe(slot)
    expect(greetingBucket(last)).toBe(slot)
  }
})

test("V2 offers the localized Code greetings and one workbench greeting per time slot", () => {
  for (const locale of ["zh", "en"] as const) {
    for (const hour of [5, 11, 13, 18, 23]) {
      const expected = codeGreetingKeys(hour).map((key) => codeGreetings[locale][key])
      const length = expected.length + 1
      const actual = Array.from({ length }, (_, index) => greetingFor(locale, hour, (index + 0.5) / length))
      expect(actual.slice(0, -1)).toEqual(expected)
      expect(actual.every(Boolean)).toBe(true)
      expect(new Set(actual).size).toBe(length)
    }
  }
})
