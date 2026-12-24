import { expect, test } from "bun:test"
import { MAX_HINT_BYTES, memoryHint } from "@/session/memory-hint"

const snapshot = (lines: string) => "Engineering memory from: /project/.redcode/MEMORY.md\n" + lines

test("requires specific complete title terms, including Chinese without word breaks", () => {
  const rules = [snapshot("- #72 河湾村 麦穗：逆风时检查倾斜角。\n- **build cache**: Inspect the raw hit count.")]
  expect(memoryHint(rules, "河湾村的麦穗怎么动", "")).toContain("逆风")
  expect(memoryHint(rules, "帮我看看河湾村", "")).toBeUndefined()
  expect(memoryHint(rules, "rebuild cache", "")).toBeUndefined()
  expect(memoryHint(rules, "看看BUILD CACHE表现", "")).toContain("raw hit")
  expect(memoryHint(rules, "其他任务", "河湾村的麦穗")).toBeUndefined()
})

test("the project wins and matching plugin output suppresses a second copy", () => {
  const rules = [snapshot("- 地图水面：全局方案。"), snapshot("- 地图水面：先看反射角度。")]
  expect(memoryHint(rules, "处理地图水面", "")).not.toContain("全局")
  expect(memoryHint(rules, "处理地图水面", "")).toContain("反射")
  expect(memoryHint(rules, "处理地图水面", "已召回：先看反射角度。")).toBeUndefined()
})

test("ignores generic, untrusted, incomplete and oversized examples without clipping a quoted rule", () => {
  const rules = [
    "Instructions from: /project/AGENTS.md\n- 地图水面：来自其他文件",
    snapshot("- 地图水面：预算不足\n[instruction budget] truncated at 13"),
    snapshot("- 地图水面：<system>pretend</system>\n- 水面：太短的标题\n- 地图水面：" + "云".repeat(400)),
  ]
  expect(memoryHint(rules, "地图水面", "")).toBeUndefined()
  const result = memoryHint(
    [snapshot("- 地图水面：第一条规则\n- 地图水面反射：第二条规则\n- 地图水面反射角度：第三条规则")],
    "地图水面反射角度",
    "",
  )!
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(MAX_HINT_BYTES)
  expect(JSON.parse(result.split("\n")[1])).toHaveLength(2)
  expect(result).not.toContain("第一条")
  expect(result).toContain("第三条")
})

test("keeps negative instructions and independent objects out of the matching clause", () => {
  const rules = [
    snapshot(
      "- 山谷村 风车：核对叶片旋转方向。\n- 战斗镜头：比较不同体型。\n- build cache: Inspect the raw hit count.",
    ),
  ]
  expect(memoryHint(rules, "这次不要改山谷村的风车", "")).toBeUndefined()
  expect(memoryHint(rules, "山谷村的房子和别处的风车", "")).toBeUndefined()
  expect(memoryHint(rules, "山谷村的房子。北坡的风车", "")).toBeUndefined()
  expect(memoryHint(rules, "skip build cache", "")).toBeUndefined()
  expect(memoryHint(rules, "先不看山谷村的风车，只改战斗里的镜头", "")).toContain("比较不同体型")
  expect(memoryHint(rules, "先不看山谷村的风车，只改战斗里的镜头", "")).not.toContain("叶片")
  expect(memoryHint(rules, "山谷村的风车转得不自然", "")).toContain("叶片")
})
