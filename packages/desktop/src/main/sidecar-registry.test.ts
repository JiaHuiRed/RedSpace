import { afterEach, describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import path from "node:path"

import { sidecarTreeFile } from "./sidecar-registry"

const original = process.env.REDCODE_TEST_HOME

afterEach(() => {
  if (original === undefined) delete process.env.REDCODE_TEST_HOME
  else process.env.REDCODE_TEST_HOME = original
})

describe("sidecar tree registry file", () => {
  test("follows REDCODE_TEST_HOME so isolated instances never touch the live registration", () => {
    process.env.REDCODE_TEST_HOME = "D:\\redcode-fixture-home"
    expect(sidecarTreeFile()).toBe(path.join("D:\\redcode-fixture-home", ".redcode", "data", "sidecar-tree.json"))
  })

  test("falls back to the user home for normal runs", () => {
    delete process.env.REDCODE_TEST_HOME
    expect(sidecarTreeFile()).toBe(path.join(homedir(), ".redcode", "data", "sidecar-tree.json"))
  })
})
