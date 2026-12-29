import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { render } from "solid-js/web"
import { ThemeProvider, useTheme } from "@redcode-ai/ui/theme/context"

test("the theme catalog lists every JSON once and loads non-default themes lazily", async () => {
  const files = await readdir(new URL("../../ui/src/theme/themes/", import.meta.url))
  const ids = files
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -5))
    .sort()
  let theme!: ReturnType<typeof useTheme>
  function Probe() {
    theme = useTheme()
    return null
  }
  const dispose = render(
    () => (
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    ),
    document.createElement("div"),
  )
  try {
    expect(theme.ids()).toEqual(ids)
    expect(Object.keys(theme.themes())).toEqual(["oc-2"])
    expect((await theme.loadTheme("dracula"))?.id).toBe("dracula")
    expect(theme.themes().dracula.name).toBe("Dracula")
  } finally {
    dispose()
  }
})
