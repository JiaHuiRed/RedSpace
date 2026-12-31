import { expect, test } from "bun:test"
import { computePromptTraits } from "../../../../src/cli/cmd/tui/component/prompt/traits"

for (const [mode, autocompleteVisible, capture, status] of [
  ["normal", false, ["tab"], undefined],
  ["normal", true, ["escape", "navigate", "submit", "tab"], undefined],
  ["shell", false, undefined, "SHELL"],
] as const) {
  test(`${mode} prompt with autocomplete visible=${autocompleteVisible}`, () => {
    const traits = computePromptTraits({ mode, autocompleteVisible })
    expect(traits.capture).toEqual(capture)
    expect(traits.status).toBe(status)
    expect(traits.suspend).toBeUndefined() // Keymap owns suspension.
  })
}
