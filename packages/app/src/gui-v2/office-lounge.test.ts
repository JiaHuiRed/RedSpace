import { expect, test } from "bun:test"
import { center, chooseMove, size, stones, undoRound, winningLine } from "./office-gomoku"
import { readChapter, shortStory, storyPrompt } from "./office-story"

test("Five in a row accepts overlines in every direction but never wraps over an edge", () => {
  for (const step of [1, size, size + 1, size - 1]) {
    const cells = Array.from({ length: 6 }, (_, i) => center + (i - 2) * step)
    const board = new Uint8Array(size * size)
    cells.forEach((cell) => (board[cell] = 1))
    expect(new Set(winningLine(board, center))).toEqual(new Set(cells))
  }
  const board = stones([12, 40, 13, 45, 14, 60, 15, 65, 16])
  expect(winningLine(board, 16)).toEqual([])
})

test("Takes a win before a block, defends a gap and undoes from either side of the reply", () => {
  expect(chooseMove([])).toBe(center)
  const game = [0, 15, 1, 16, 3, 17, 4]
  expect(chooseMove(game)).toBe(2)
  expect(chooseMove([...game, 18])).toBe(2)
  expect(chooseMove([...game, 18, 37])).toBe(19)
  expect(undoRound([1], false)).toEqual([])
  expect(undoRound([1, 9], false)).toEqual([])
  expect(undoRound([1, 9], true)).toEqual([1])
  expect(undoRound([1, 9, 2], true)).toEqual([1])
})

test("The caller's edit changes what Jiang Yao knows six weeks later", () => {
  expect(shortStory([0, 0]).body).toContain("谁呀")
  expect(shortStory([1, 0]).body).toContain("为什么要敲")
  expect(shortStory([2, 0]).body).toContain("江对岸")
  for (const i of [0, 1, 2]) {
    for (const j of [0, 1]) {
      for (const k of [0, 1]) expect(shortStory([i, j, k]).choices).toEqual([])
    }
  }
})

test("An improvised story keeps a bounded recent history, isolating its notes and opening", () => {
  const chapter = readChapter("旧书", "渡口\n> 过去\n> 等一等\n@ 钥匙在她手里")!
  expect(chapter.body).toBe("渡口")
  expect(chapter.choices).toEqual(["过去", "等一等"])
  const next = storyPrompt([chapter], "上船")
  expect(next).toContain("钥匙在她手里")
  expect(next).toContain("上船")
  expect(storyPrompt([], "新书")).not.toContain("旧书")
  expect(readChapter("开头", "@ 无正文")).toBeUndefined()
  const long = readChapter("走".repeat(800), "船".repeat(6000))!
  const prompt = storyPrompt([chapter, ...Array(12).fill(long)], "跑".repeat(1000))
  expect(prompt).toContain("旧书")
  expect(prompt).not.toContain("渡口")
  expect(prompt.length).toBeLessThan(14_000)
})
