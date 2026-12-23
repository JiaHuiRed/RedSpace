import { describe, expect, test } from "bun:test"
import { highlightRanges } from "./timeline-locate"

describe("highlightRanges", () => {
  test("matches a literal across text nodes split by syntax highlighting", () => {
    const host = document.createElement("div")
    host.innerHTML = `<span>git</span><span> status</span>`
    const ranges = highlightRanges(host, "git status")
    expect(ranges).toHaveLength(1)
    expect(ranges[0]!.toString()).toBe("git status")
  })

  test("keeps separate ranges for repeated matches in one node", () => {
    const host = document.createElement("div")
    host.textContent = "needle and needle"
    const ranges = highlightRanges(host, "needle")
    expect(ranges.map((range) => range.toString())).toEqual(["needle", "needle"])
  })

  test("does not join toolbar text with body text into one match", () => {
    const host = document.createElement("div")
    host.innerHTML = `<button>git</button><div> status</div>`
    expect(highlightRanges(host, "git status")).toHaveLength(0)
    expect(highlightRanges(host, "status")).toHaveLength(1)
  })
})
