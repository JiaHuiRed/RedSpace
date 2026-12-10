import { describe, expect, test } from "bun:test"
import { sourceSyntax } from "./source-syntax"

describe("shared source highlighting", () => {
  test("shares an in-flight request and its cached tokens across paths", async () => {
    const chunks = ['const pending = <main className="content" />']
    const [first, second] = await Promise.all([
      sourceSyntax(chunks, { path: "src/component.tsx" }),
      sourceSyntax(chunks, { path: "C:\\project\\preview.tsx" }),
    ])
    expect(first?.[0]?.[0]?.length).toBeGreaterThan(1)
    expect(second).toBe(first)
    expect(await sourceSyntax(chunks, { language: "tsx" })).toBe(first)
  })

  test("keeps grammar and ordered hunk boundaries distinct", async () => {
    const chunks = ["/*", "const result = 1"]
    const split = await sourceSyntax(chunks, { path: "work.ts" })
    const merged = await sourceSyntax([chunks.join("\n")], { path: "work.ts" })
    const other = await sourceSyntax(chunks, { path: "work.md" })
    expect(split?.[1]?.[0]?.length).toBeGreaterThan(1)
    expect(merged?.[0]?.[1]?.length).toBe(1)
    expect(other).not.toBe(split)
  })

  test("falls back to Pierre for special names and retains explicit language", async () => {
    const chunks = ["FROM node:22", "WORKDIR /app"]
    const file = await sourceSyntax(chunks, { path: "docker/Dockerfile" })
    expect(file?.[0]?.[0]?.length).toBeGreaterThan(1)
    expect(await sourceSyntax(chunks, { path: "readme.md", language: "dockerfile" })).toBe(file)
  })
})
