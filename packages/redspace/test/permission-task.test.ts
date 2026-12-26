import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Config } from "@/config/config"
import { Permission } from "../src/permission"
import { testEffect } from "./lib/effect"

const it = testEffect(Config.defaultLayer)
const load = Config.use.get().pipe(Effect.map((config) => Permission.fromConfig(config.permission ?? {})))

describe("permission.task in redcode.json", () => {
  it.instance(
    "exact deny and wildcard ask override a default allow",
    () =>
      Effect.gen(function* () {
        const rules = yield* load
        expect(Permission.evaluate("task", "general", rules).action).toBe("allow")
        expect(Permission.evaluate("task", "code-reviewer", rules).action).toBe("deny")
        expect(Permission.evaluate("task", "review-docs", rules).action).toBe("ask")
      }),
    { config: { permission: { task: { "*": "allow", "code-reviewer": "deny", "review-*": "ask" } } } },
  )

  it.instance(
    "a wildcard deny only applies to matching agents",
    () =>
      Effect.gen(function* () {
        const rules = yield* load
        expect(Permission.evaluate("task", "general", rules).action).toBe("ask")
        expect(Permission.evaluate("task", "orchestrator-fast", rules).action).toBe("deny")
      }),
    { config: { permission: { task: { "*": "ask", "orchestrator-*": "deny" } } } },
  )

  it.instance(
    "specific overrides keep task available and unlisted agents fall back to ask",
    () =>
      Effect.gen(function* () {
        const rules = yield* load
        expect(Permission.evaluate("task", "orchestrator-slow", rules).action).toBe("allow")
        expect(Permission.evaluate("task", "orchestrator-fast", rules).action).toBe("deny")
        expect(Permission.evaluate("task", "unknown-agent", rules).action).toBe("ask")
        expect(Permission.disabled(["task"], rules).has("task")).toBe(false)
      }),
    { config: { permission: { task: { "orchestrator-*": "allow", "orchestrator-fast": "deny" } } } },
  )

  it.instance(
    "an exception after a blanket deny keeps task available without affecting other tools",
    () =>
      Effect.gen(function* () {
        const rules = yield* load
        expect(Permission.evaluate("task", "general", rules).action).toBe("allow")
        expect(Permission.evaluate("task", "code-reviewer", rules).action).toBe("deny")
        expect(Permission.evaluate("bash", "*", rules).action).toBe("allow")
        expect(Permission.evaluate("edit", "*", rules).action).toBe("ask")
        expect(Permission.disabled(["bash", "edit", "task"], rules).size).toBe(0)
      }),
    { config: { permission: { bash: "allow", edit: "ask", task: { "*": "deny", general: "allow" } } } },
  )

  it.instance(
    "a final blanket deny overrides both allow and ask and disables task",
    () =>
      Effect.gen(function* () {
        const rules = yield* load
        expect(Permission.evaluate("task", "general", rules).action).toBe("deny")
        expect(Permission.evaluate("task", "code-reviewer", rules).action).toBe("deny")
        expect(Permission.evaluate("task", "unknown", rules).action).toBe("deny")
        expect(Permission.disabled(["task"], rules).has("task")).toBe(true)
      }),
    { config: { permission: { task: { general: "allow", "code-reviewer": "ask", "*": "deny" } } } },
  )
})
