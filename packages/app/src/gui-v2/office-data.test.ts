import { expect, test } from "bun:test"
import type { Session } from "@redcode-ai/sdk/v2/client"
import { codeSoulRoster } from "./code-soul-roster"
import { deskFor, officeDesks, workspaceDesk } from "./office-data"

test("legacy Code desks keep their bound sessions", () => {
  const souls = [
    { id: "other", name: "other", displayName: "空闲工程师" },
    { id: "new", name: "Editor", displayName: "  " },
    { id: "chat-only", name: "chat", displayName: "Chat" },
    { id: "other", name: "duplicate", displayName: "Duplicate" },
  ]
  // The roster no longer consults companion profiles: every ID the server lists is a
  // Code Soul, including one whose ID is also used by a Chat companion.
  const roster = officeDesks(codeSoulRoster(souls))
  expect(roster.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: "other", name: "空闲工程师" },
    { id: "new", name: "Editor" },
    { id: "chat-only", name: "Chat" },
  ])
  const renamed = officeDesks([{ ...souls[0]!, displayName: "换名字" }])[0]!
  expect(renamed.variant).toBe(roster[0]!.variant)
  expect(roster.every((desk) => desk.variant >= 0 && desk.variant < 4)).toBe(true)
  const ids = new Set(roster.map((desk) => desk.id))
  expect(deskFor({ soul: "other" } as Session, ids)).toBe("other")
  expect(deskFor({ soul: "chat-only" } as Session, ids)).toBe("chat-only")
  expect(deskFor({ soul: "removed" } as Session, ids)).toBeNull()
  expect(deskFor({ soul: "chat-only", mode: "chat" } as Session, ids)).toBeNull()
  expect(deskFor({} as Session, ids)).toBeNull()
})

test("an initial workspace has its own desk alongside legacy sessions", () => {
  const project = workspaceDesk("orchard-main", "orchard", "/main", "Orchard")
  const roster = new Set(["fish"])
  expect(deskFor({ mode: "code" } as Session, roster, project.id)).toBe(project.id)
  expect(deskFor({ mode: "code", soul: "fish" } as Session, roster, project.id)).toBe("fish")
  expect(deskFor({ mode: "chat" } as Session, roster, project.id)).toBeNull()
})
