// Run with bun script/bench-dream-diary.ts on a stable host. Time only parsing.
import { parseDreamDiary } from "../src/utils/dream-diary"

const count = (8 * 1024 * 1024) / 128
const source = Array.from({ length: count }, (_, index) => {
  const month = String((index % 12) + 1).padStart(2, "0")
  const day = String((index % 28) + 1).padStart(2, "0")
  return ("## 2026-" + month + "-" + day + " 09:00\n\nDream " + index + " ").padEnd(126, "x") + "\n\n"
}).join("")

const started = performance.now()
const entries = parseDreamDiary(source)
const elapsed = performance.now() - started
if (entries.length !== count) throw new Error("Expected " + count + " dreams, got " + entries.length)
console.log("8 MiB / " + count + " dreams / " + elapsed.toFixed(1) + " ms")
