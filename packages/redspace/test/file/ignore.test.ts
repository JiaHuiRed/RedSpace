import { expect, test } from "bun:test"
import { FileIgnore } from "../../src/file/ignore"

test("node_modules must be a complete path segment at any depth", () => {
  for (const path of [
    "node_modules",
    "node_modules/",
    "node_modules/index.js",
    "ui/node_modules/foo/",
    "ui\\node_modules\\foo",
  ]) {
    expect(FileIgnore.match(path), path).toBe(true)
  }
  expect(FileIgnore.match("ui/node_modules_backup/index.js")).toBe(false)
})
