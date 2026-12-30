import { describe, expect, test, afterEach } from "bun:test"
import { Ide } from "../../src/ide"

describe("ide", () => {
  const original = { ...process.env }

  afterEach(() => {
    Object.keys(process.env).forEach((key) => {
      delete process.env[key]
    })
    Object.assign(process.env, original)
  })

  for (const [title, program, askpass, expected] of [
    ["should detect Visual Studio Code", "vscode", "/path/to/Visual Studio Code.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "Visual Studio Code"],
    ["should detect Visual Studio Code Insiders", "vscode", "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "Visual Studio Code - Insiders"],
    ["should detect Cursor", "vscode", "/path/to/Cursor.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "Cursor"],
    ["should detect VSCodium", "vscode", "/path/to/VSCodium.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "VSCodium"],
    ["should detect Windsurf", "vscode", "/path/to/Windsurf.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "Windsurf"],
    ["should return unknown when TERM_PROGRAM is not vscode", "iTerm2", "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions/git/dist/askpass.sh", "unknown"],
    ["should return unknown when GIT_ASKPASS does not contain IDE name", "vscode", "/path/to/unknown/askpass.sh", "unknown"],
  ] as const) {
    test(title, () => {
      process.env["TERM_PROGRAM"] = program
      process.env["GIT_ASKPASS"] = askpass

      expect(Ide.ide()).toBe(expected)
    })
  }

  for (const [title, caller, installed] of [
    ["should recognize vscode-insiders REDCODE_CALLER", "vscode-insiders", true],
    ["should recognize vscode REDCODE_CALLER", "vscode", true],
    ["should return false for unknown REDCODE_CALLER", "unknown", false],
  ] as const) {
    test(title, () => {
      process.env["REDCODE_CALLER"] = caller

      expect(Ide.alreadyInstalled()).toBe(installed)
    })
  }
})
