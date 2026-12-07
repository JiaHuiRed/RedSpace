import { expect, test } from "bun:test"
import { codeGreetings } from "@/i18n/code-greetings"
import { codeGreetingKeys } from "@/utils/greeting"
import { greetingFor } from "./workbench-home-data"

test("V2 shares all eight Code greetings per time slot and retains its own ninth", () => {
  for (const locale of ["zh", "en", "ja"] as const) {
    for (const hour of [5, 11, 13, 18, 23]) {
      const expected = codeGreetingKeys(hour).map((key) => codeGreetings[locale][key])
      expect(expected).toHaveLength(8)
      const actual = Array.from({ length: 9 }, (_, index) => greetingFor(locale, hour, (index + 0.5) / 9))
      expect(actual.slice(0, 8)).toEqual(expected)
      expect(new Set(actual).size).toBe(9)
    }
  }
  expect(greetingFor("zh", 18, 0.99)).toBe("晚上好，收个尾？")
})
