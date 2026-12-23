import { afterEach, beforeEach, expect, spyOn, test, vi } from "bun:test"
import type { Command, Message, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import * as realFeed from "./session-feed"
import type { SessionFeed, SessionFeedRow } from "./session-feed"
import { SessionReader } from "./session-reader"
import {
  insertSkillText,
  normalizeSkillDeckSaved,
  pushSkillRecent,
  SKILL_DECK_LIMIT,
  SKILL_DECK_WEB_KEY,
  SkillDeck,
  toggleSkillFavorite,
  type SkillCommand,
} from "./skill-deck"

const commands: SkillCommand[] = [
  { id: "review", trigger: "review", title: "review", description: "Review the current diff" },
  { id: "ship", trigger: "ship", title: "ship" },
]

const cleanups: Array<() => void> = []

function mountDeck(props: Partial<Parameters<typeof SkillDeck>[0]> = {}) {
  const root = document.createElement("div")
  document.body.append(root)
  const onInsert = vi.fn()
  cleanups.push(
    render(() => <SkillDeck commands={commands} loaded={[]} canInsert={true} onInsert={onInsert} {...props} />, root),
  )
  return { root, onInsert }
}

function open(root: HTMLElement) {
  root.querySelector<HTMLButtonElement>('[data-action="prompt-skills"]')!.click()
}

function insertButton(root: HTMLElement) {
  return root.querySelector<HTMLButtonElement>('[data-action="prompt-skills-insert"]')!
}

function starButton(root: HTMLElement) {
  return root.querySelector<HTMLButtonElement>('[data-action="prompt-skills-favorite"]')!
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

test("insert text and caret land on the command without sending", () => {
  expect(insertSkillText("review")).toEqual({ text: "/review ", caret: 8 })
})

test("recent and favorite lists keep the newest entry and cap at 32", () => {
  let recent: string[] = []
  for (let index = 0; index < 40; index++) recent = pushSkillRecent(recent, `skill-${index}`)
  expect(recent).toHaveLength(SKILL_DECK_LIMIT)
  expect(recent[0]).toBe("skill-39")
  expect(recent).not.toContain("skill-0")

  expect(pushSkillRecent(["review", "ship"], "ship")).toEqual(["ship", "review"])

  let favorites: string[] = []
  favorites = toggleSkillFavorite(favorites, "review")
  expect(favorites).toEqual(["review"])
  favorites = toggleSkillFavorite(favorites, "review")
  expect(favorites).toEqual([])
})

test("corrupt persisted values are dropped instead of breaking the deck", () => {
  expect(normalizeSkillDeckSaved("junk")).toEqual({ recent: [], favorites: [] })
  expect(normalizeSkillDeckSaved({ recent: ["a", 2, "", "a", "b"], favorites: "nope" })).toEqual({
    recent: ["a", "b"],
    favorites: [],
  })
})

test("Escape restores the skill trigger only when focus was inside the panel", async () => {
  const { root, onInsert } = mountDeck()
  const trigger = root.querySelector<HTMLButtonElement>('[data-action="prompt-skills"]')!
  const outside = document.createElement("textarea")
  document.body.append(outside)
  for (const leave of [false, true]) {
    open(root)
    const search = root.querySelector<HTMLInputElement>('[data-action="prompt-skills-search"]')!
    await waitFor(() => document.activeElement === search, "search focus")
    search.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    if (leave) outside.focus()
    else search.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement === (leave ? outside : trigger)).toBe(true)
  }
  expect(onInsert).not.toHaveBeenCalled()
})

test("the deck lists commands, inserts once and persists the recent entry", async () => {
  const { root, onInsert } = mountDeck()
  open(root)
  expect(root.querySelector(".gui-v2-skill-deck-panel")).not.toBeNull()
  expect(root.textContent).toContain("review")
  expect(root.textContent).toContain("Review the current diff")
  expect(insertButton(root).disabled).toBe(false)

  insertButton(root).click()
  await waitFor(() => onInsert.mock.calls.length === 1, "insert callback")
  expect(onInsert).toHaveBeenCalledWith(commands[0])
  expect(root.querySelector(".gui-v2-skill-deck-panel")).toBeNull()
  await waitFor(() => !!localStorage.getItem(SKILL_DECK_WEB_KEY), "recent persisted")
  expect(JSON.parse(localStorage.getItem(SKILL_DECK_WEB_KEY)!).recent).toEqual(["review"])
})

test("insert is disabled while the draft is not empty", () => {
  const { root } = mountDeck({ canInsert: false })
  open(root)
  expect(insertButton(root).disabled).toBe(true)
  expect(root.textContent).toContain("Send or clear the current draft")
})

test("star toggles and persists favorites", async () => {
  const { root } = mountDeck()
  open(root)
  expect(starButton(root).getAttribute("aria-pressed")).toBe("false")
  starButton(root).click()
  await waitFor(() => starButton(root).getAttribute("aria-pressed") === "true", "favorite on")
  await waitFor(() => !!localStorage.getItem(SKILL_DECK_WEB_KEY), "favorites persisted")
  expect(JSON.parse(localStorage.getItem(SKILL_DECK_WEB_KEY)!).favorites).toEqual(["review"])

  starButton(root).click()
  await waitFor(() => starButton(root).getAttribute("aria-pressed") === "false", "favorite off")
  await waitFor(
    () => JSON.stringify(JSON.parse(localStorage.getItem(SKILL_DECK_WEB_KEY)!).favorites) === "[]",
    "favorites cleared",
  )
})

test("a stored favorite is restored on mount and shows under the favorites filter", async () => {
  localStorage.setItem(SKILL_DECK_WEB_KEY, JSON.stringify({ recent: [], favorites: ["ship"] }))
  const { root } = mountDeck()
  open(root)
  await waitFor(() => root.querySelectorAll(".gui-v2-skill-deck-item").length === 2, "deck loaded")
  root.querySelector<HTMLButtonElement>('[data-filter="favorites"]')!.click()
  expect(root.querySelectorAll(".gui-v2-skill-deck-item").length).toBe(1)
  expect(root.textContent).toContain("ship")
})

// ── 阅读器接线：空草稿插入、写入输入框并停光标 ─────────────────────────

const directory = "D:/gui-v2-skill-deck-test"
const sessionID = "ses_skill_deck_test"

function assistantRow(skillName: () => string): SessionFeedRow {
  const info = {
    id: "msg_assistant",
    sessionID,
    role: "assistant",
    parentID: "msg_user",
    time: { created: 2, completed: 3 },
  } as unknown as Message
  return {
    info,
    parts: [
      { id: "part_text", sessionID, messageID: info.id, type: "text", text: "Done" },
      {
        id: "part_skill",
        sessionID,
        messageID: info.id,
        type: "tool",
        callID: "call_skill",
        tool: "skill",
        state: {
          status: "completed",
          input: { name: "commit" },
          output: "",
          title: "commit",
          metadata: {
            get name() {
              return skillName()
            },
          },
          time: { start: 1, end: 2 },
        },
      },
    ],
  } as SessionFeedRow
}

function deckFeed(skillName: () => string): SessionFeed {
  return {
    rows: [assistantRow(skillName)],
    status: "ready",
    more: false,
    loadingOlder: false,
    newer: false,
    lastError: undefined,
    loadOlder: async () => {},
    loadLatest: async () => {},
    loadAround: async () => false,
    retry: () => {},
    subscribe: () => () => {},
  }
}

function deckClient(prompts: unknown[]) {
  const list: Command[] = [
    { name: "review", description: "Review the current diff", source: "skill", template: "", hints: [] },
    { name: "init", description: "Create AGENTS.md", source: "command", template: "", hints: [] },
  ]
  return {
    session: {
      status: async () => ({ data: {} }),
      messageVersions: async () => ({ data: [] }),
      promptAsync: (params: unknown) => {
        prompts.push(params)
        return Promise.resolve({ data: {} })
      },
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
    command: { list: async () => ({ data: list }) },
    config: { providers: async () => ({ data: { providers: [] } }) },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
}

test("the reader inserts the chosen skill into an empty draft and blocks a second insert", async () => {
  const prompts: unknown[] = []
  const client = deckClient(prompts)
  const root = document.createElement("div")
  document.body.append(root)
  const [name, setName] = createSignal("commit")
  const readName = vi.fn(name)
  using feedFactory = spyOn(realFeed, "createSessionFeed").mockImplementationOnce(() => deckFeed(readName))
  cleanups.push(
    render(
      () => (
        <SessionReader
          client={client}
          directory={directory}
          sessionID={sessionID}
          serverKey="desktop:local"
          mode="code"
        />
      ),
      root,
    ),
  )
  const field = () => root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!
  await waitFor(() => !!root.querySelector('[data-action="prompt-skills"]'), "skill deck trigger")

  expect(readName).not.toHaveBeenCalled()
  open(root)
  await waitFor(() => !!root.querySelector('[data-action="prompt-skills-insert"]'), "skill command list")
  // 已装载技能来自本会话已完成的 skill 工具 part；source !== "skill" 的命令不进面板。
  expect(root.textContent).toContain("Loaded in this session: commit")
  expect(root.textContent).not.toContain("Create AGENTS.md")
  setName("diagnose")
  expect(root.textContent).toContain("Loaded in this session: diagnose")

  root.querySelector<HTMLButtonElement>('[data-action="prompt-skills-insert"]')!.click()
  await waitFor(() => field().value === "/review ", "skill text inserted")
  expect(field().selectionStart).toBe(8)
  expect(field().selectionEnd).toBe(8)
  expect(prompts).toHaveLength(0)

  readName.mockClear()
  setName("ship")
  expect(readName).not.toHaveBeenCalled()
  open(root)
  await waitFor(() => !!root.querySelector('[data-action="prompt-skills-insert"]'), "deck reopened")
  expect(root.textContent).toContain("Loaded in this session: ship")
  expect(root.querySelector<HTMLButtonElement>('[data-action="prompt-skills-insert"]')!.disabled).toBe(true)
})
