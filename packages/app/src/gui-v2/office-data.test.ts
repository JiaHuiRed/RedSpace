import { expect, test } from "bun:test"
import type { Session } from "@redcode-ai/sdk/v2/client"
import { codeSoulRoster } from "./code-soul-roster"
import { deskFor, officeDesks } from "./office-data"

test("desks use the Code roster, and historical or Chat identities do not create desks", () => {
  const souls = [
    { id: "other", name: "other", displayName: "空闲工程师" },
    { id: "new", name: "Editor", displayName: "  " },
    { id: "chat-only", name: "chat", displayName: "Chat" },
    { id: "other", name: "duplicate", displayName: "Duplicate" },
  ]
  const roster = officeDesks(codeSoulRoster(souls, new Set(["chat-only"])))
  expect(roster.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: "other", name: "空闲工程师" },
    { id: "new", name: "Editor" },
  ])
  const renamed = officeDesks([{ ...souls[0]!, displayName: "换名字" }])[0]!
  expect(renamed.variant).toBe(roster[0]!.variant)
  expect(roster.every((desk) => desk.variant >= 0 && desk.variant < 4)).toBe(true)
  const ids = new Set(roster.map((desk) => desk.id))
  expect(deskFor({ soul: "other" } as Session, ids)).toBe("other")
  expect(deskFor({ soul: "removed" } as Session, ids)).toBeNull()
  expect(deskFor({ soul: "new", mode: "chat" } as Session, ids)).toBeNull()
  expect(deskFor({} as Session, ids)).toBeNull()
})
