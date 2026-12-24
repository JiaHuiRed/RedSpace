import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"

const directory = new URL("./", import.meta.url)

test("workbench colors resolve to the V2 palette and surface roles have one owner", async () => {
  const problems: string[] = []
  const source = new URL(import.meta.resolve("@redcode-ai/ui/v2/styles/theme.css"))
  const theme = await readFile(source, "utf8")
  const colors = await readFile(new URL("colors.css", source), "utf8")
  const tokens = await readFile(new URL("surface-tokens.css", directory), "utf8")
  const declared = new Set(`${colors}\n${theme}\n${tokens}`.match(/--v2-[\w-]+(?=\s*:)/g))
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".css"))) {
    const owner = name === "surface-tokens.css"
    const css = (owner ? tokens : await readFile(new URL(name, directory), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "")
    if (!owner) {
      for (const [definition] of css.matchAll(/--v2-(?:(?:surface|glass)-[\w-]+|composer-fill)\s*:/g)) {
        problems.push(`${name}: ${definition}`)
      }
    }
    for (const [ref] of css.matchAll(/var\(\s*--(?:surface|text|border|font-family)-[\w-]+/g)) {
      problems.push(`${name}: ${ref}`)
    }
    for (const [token] of css.matchAll(/--v2-(?:(?:surface|glass|background|text|state|border|icon|grey)-[\w-]+|composer-fill)/g)) {
      if (!declared.has(token)) problems.push(`${name}: ${token}`)
    }
  }
  expect(problems).toEqual([])
})
