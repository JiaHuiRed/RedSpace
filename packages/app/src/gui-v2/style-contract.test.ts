import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"

const directory = new URL("./", import.meta.url)

test("V2 styles use V2 palette references, four font weights and readable text sizes", async () => {
  const problems: string[] = []
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".css"))) {
    const style = (await readFile(new URL(name, directory), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "")
    // The shared model-picker's scoped legacy aliases are declarations, not V1 references.
    for (const [reference] of style.matchAll(/var\(\s*--(?:surface|text|border|font-family)-[\w-]+/g)) {
      problems.push(`${name}: ${reference}`)
    }
    for (const [declaration, weight] of style.matchAll(/\bfont-weight:\s*(\d+)\b/g)) {
      if (![400, 500, 600, 700].includes(Number(weight))) problems.push(`${name}: ${declaration}`)
    }
    for (const [declaration, size] of style.matchAll(/\bfont-size:\s*([\d.]+)px\b/g)) {
      if (Number(size) < 11) problems.push(`${name}: ${declaration}`)
    }
  }
  expect(problems).toEqual([])
})

test("workbench controls use the shared shape and type scales", async () => {
  const problems: string[] = []
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".css") && file !== "office-preview.css")) {
    const style = (await readFile(new URL(name, directory), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "")
    for (const [declaration, value] of style.matchAll(/\bborder(?:-[a-z-]+)?-radius:\s*([^;]+);/g)) {
      if (/\dpx/.test(value)) problems.push(`${name}: ${declaration}`)
    }
    for (const [declaration, value] of style.matchAll(/\bfont-size:\s*(\d+(?:\.\d+)?)px\s*;/g)) {
      if (Number(value) < 20) problems.push(`${name}: ${declaration}`)
    }
  }
  expect(problems).toEqual([])
})
