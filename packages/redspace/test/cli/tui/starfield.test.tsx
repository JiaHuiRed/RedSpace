/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { Starfield } from "@tui/component/starfield"
import { context as ThemeContext } from "@tui/context/theme"

test("home stars blend over the theme background and fill the resized terminal", async () => {
  const background = RGBA.fromHex("#182438")
  const theme = { textMuted: RGBA.fromHex("#b4c6df") }
  const app = await testRender(() => (
    <ThemeContext.Provider value={{ theme } as never}>
      <box width="100%" height="100%" backgroundColor={background}>
        <box position="absolute" top={0} left={0} right={0} bottom={0}>
          <Starfield />
        </box>
        <text zIndex={1}>REDSPACE</text>
      </box>
    </ThemeContext.Provider>
  ), { width: 80, height: 24 })
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("REDSPACE")
    const spans = app.captureSpans().lines.flatMap((line) => line.spans)
    expect(spans.some((span) => /[.*·]/.test(span.text) && !span.fg.equals(background))).toBe(true)
    expect(spans.every((span) => span.bg.equals(background))).toBe(true)

    app.resize(120, 36)
    await app.renderOnce()
    expect(app.captureCharFrame().split("\n").slice(24).some((line) => /[.*·]/.test(line.slice(80)))).toBe(true)
  } finally {
    app.renderer.destroy()
  }
})
