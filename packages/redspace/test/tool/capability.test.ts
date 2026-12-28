import { expect, test } from "bun:test"
import { capabilityDeniedForSet, profileCapabilitySet } from "@/tool/capability"

test("explore supports reads, lookup and command dispatch, while execute also supports edits", () => {
  const explore = profileCapabilitySet("explore")
  const execute = profileCapabilitySet("execute")
  for (const tool of ["read", "context_restore", "grep", "jcodemunch_search_text", "bash"]) {
    expect(capabilityDeniedForSet(explore, tool)).toBeUndefined()
    expect(capabilityDeniedForSet(execute, tool)).toBeUndefined()
  }
  for (const tool of ["edit", "image", "write", "apply_patch"]) {
    expect(capabilityDeniedForSet(explore, tool)).toBeDefined()
    expect(capabilityDeniedForSet(execute, tool)).toBeUndefined()
  }
  for (const tool of ["task", "commit", "push", "mcp__unknown__click"]) {
    expect(capabilityDeniedForSet(explore, tool)).toBeDefined()
    expect(capabilityDeniedForSet(execute, tool)).toBeDefined()
  }
})

test("a read-only task record narrows the tools available for dispatch", () => {
  const readOnly = new Set(["read"] as const)
  expect(capabilityDeniedForSet(readOnly, "read")).toBeUndefined()
  expect(capabilityDeniedForSet(readOnly, "grep")).toBeDefined()
  expect(capabilityDeniedForSet(readOnly, "bash")).toBeDefined()
})
