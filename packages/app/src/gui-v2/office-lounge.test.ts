import { expect, test } from "bun:test"
import { center, chooseMove, size, stones, undoRound, winningLine } from "./office-gomoku"
import { openingPage, readChapter, shortStory, storyPrompt, type Choice } from "./office-story"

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
  expect(shortStory([3, 0]).body).toContain("三下")
})

test("Every local decision has four distinct choices and an independent write-in route", () => {
  function visit(path: Choice[]): string | undefined {
    const page = shortStory(path)
    expect(page.body).not.toContain("undefined")
    if (typeof path.at(-1) === "string") expect(page.body).toContain("我写的第" + path.length + "句")
    if (path.length === 3) {
      expect(page.choices).toEqual([])
      return page.body
    }
    expect(page.choices).toHaveLength(4)
    expect(new Set(page.choices).size).toBe(4)
    const endings = page.choices.map((_, i) => visit([...path, i]))
    if (path.length === 2) expect(new Set(endings).size).toBe(4)
    visit([...path, "我写的第" + (path.length + 1) + "句"])
  }
  visit([])
})

test("Improvisation offers four actions even if a response repeats or omits suggestions", () => {
  expect(openingPage.choices).toHaveLength(4)
  expect(storyPrompt([], "冬夜")).toContain("四个")
  const page = readChapter("抬头", "雪落了。\n> 出门\n＞ 带伞\n3. 回家\n> 4、伸出手\n> 多余选项\n@ 下雪")!
  expect(page.choices).toEqual(["出门", "带伞", "回家", "伸出手"])
  expect(page.body).toBe("雪落了。")
  expect(page.note).toBe("下雪")
  const incomplete = readChapter("抬头", "雪落了。\n> 出门\n> 出门\n> ")!
  expect(incomplete.choices[0]).toBe("出门")
  expect(new Set(incomplete.choices).size).toBe(4)
  expect(readChapter("抬头", "雪落了。")?.choices).toHaveLength(4)
  expect(readChapter("抬头", "8.14，第一场雪。")?.body).toBe("8.14，第一场雪。")
})

test("An improvised story keeps a bounded recent history, isolating its notes and opening", () => {
  const chapter = readChapter("旧书", "渡口\n> 过去\n> 等一等\n@ 钥匙在她手里")!
  expect(chapter.body).toBe("渡口")
  expect(chapter.choices.slice(0, 2)).toEqual(["过去", "等一等"])
  const next = storyPrompt([chapter], "上船")
  expect(next).toContain("钥匙在她手里")
  expect(next).toContain("上船")
  expect(storyPrompt([], "新书")).not.toContain("旧书")
  expect(readChapter("开头", "@ 无正文")).toBeUndefined()
  const long = readChapter("走".repeat(800), "船".repeat(6000))!
  const prompt = storyPrompt([chapter, ...Array(12).fill(long)], "跑".repeat(1000))
  expect(prompt).toContain("旧书")
  expect(prompt).not.toContain("渡口")
  expect(prompt).toContain("钥匙在她手里")
  const later = readChapter("交钥匙", "交给船长。\n@ 钥匙在船长手里")!
  expect(storyPrompt([chapter, later, long], "登船")).toContain("钥匙在船长手里")
  expect(prompt.length).toBeLessThan(14_000)
})
