import { expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigLSP } from "../../src/config/lsp"

const decode = Schema.decodeUnknownSync(ConfigLSP.Info)
const builtin = { typescript: { command: ["typescript-language-server", "--stdio"] } }
const command = ["my-lsp-bin"]
const custom = { "my-lsp": { command, extensions: [".ml"] } }

test("LSP toggles, builtin servers and disabled servers need no extensions", () => {
  for (const input of [true, false, builtin, { "my-lsp": { disabled: true as const } }]) {
    expect(decode(input)).toEqual(input)
  }
})

test("custom LSP servers may specify an empty extensions array", () => {
  for (const input of [custom, { ...builtin, ...custom }, { "my-lsp": { command, extensions: [] } }]) {
    expect(decode(input)).toEqual(input)
  }
})

test("a missing extensions array fails even alongside a valid builtin", () => {
  const missing = { "my-lsp": { command } }
  for (const input of [missing, { ...builtin, ...missing }]) {
    expect(() => decode(input)).toThrow("For custom LSP servers, 'extensions' array is required.")
  }
})
