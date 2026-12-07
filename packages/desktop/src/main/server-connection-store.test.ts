import { expect, test } from "bun:test"
import { replaceServerConnectionList } from "./server-connection-store"

test("connection changes leave V1 projects, expanded state, recent project, and unknown fields intact", () => {
  const existing = {
    list: ["http://old.test"],
    projects: { local: [{ worktree: "C:/code/project", expanded: true }] },
    lastProject: { local: "C:/code/project" },
    futureMetadata: { version: 2 },
  }
  const list = [{ type: "http", http: { url: "https://new.test" } }]
  for (const stored of [existing, JSON.stringify(existing)]) {
    expect(JSON.parse(replaceServerConnectionList(stored, JSON.stringify(list)))).toEqual({ ...existing, list })
    expect(JSON.parse(replaceServerConnectionList(stored, "[]"))).toEqual({ ...existing, list: [] })
  }
})

test("empty profiles and legacy arrays are accepted, malformed records are not replaced", () => {
  for (const stored of [null, undefined, ["http://old.test"], '["http://old.test"]']) {
    expect(JSON.parse(replaceServerConnectionList(stored, "[]"))).toEqual({ list: [] })
  }
  for (const stored of ["{broken", '"wrong shape"', 1]) {
    expect(() => replaceServerConnectionList(stored, "[]")).toThrow()
  }
  expect(() => replaceServerConnectionList({}, "{}")).toThrow()
})
