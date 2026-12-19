import { describe, expect, test } from "bun:test"
import { mergeConfigText, parseConfig } from "../../../../script/merge-home-config"

describe("mergeConfigText", () => {
  test("retires the unmodified 1.2.3 index without losing neighboring comments or local customizations", () => {
    const index = {
      enabled: true,
      type: "local",
      command: ["uvx", "jcodemunch-mcp"],
      timeout: 300000,
      environment: { JCODEMUNCH_USE_AI_SUMMARIES: "false", PYTHONIOENCODING: "utf-8" },
      tools: [
        "index_repo", "index_folder", "get_index_job", "list_repos", "resolve_repo", "get_file_tree",
        "get_file_outline", "get_symbol_source", "get_file_content", "search_symbols", "search_text",
        "get_repo_outline", "find_importers", "find_references", "get_context_bundle", "get_ranked_context",
        "assemble_task_context", "check_references", "get_blast_radius", "find_dead_code",
      ],
    }
    const raw = `{
      "mcp": {"jcodemunch": ${JSON.stringify(index)}, /* keep */ "external": {"enabled": false}},
      "agent": {"explore": {"permission": {"jcodemunch_*": "allow",}}}
    }`
    const template = '{"mcp":{}}'
    const migrated = mergeConfigText(raw, template)
    expect(migrated).toContain("/* keep */")
    expect(parseConfig(migrated)).toEqual({
      mcp: { external: { enabled: false } },
      agent: { explore: { permission: {} } },
    })
    expect(mergeConfigText(migrated, template)).toBe(migrated)
    for (const custom of [raw.replace("300000", "90000"), raw.replace("allow", "deny")]) {
      expect(mergeConfigText(custom, template)).toBe(custom)
    }
    expect(mergeConfigText(raw, template, { mcp: { jcodemunch: { timeout: 42 } } })).toBe(raw)
    expect(mergeConfigText(raw, template, {}, false)).toBe(raw)
  })

  test("the shipped template disables retired providers only when the user has no override", async () => {
    const template = await Bun.file(new URL("../../../../seed/redcode.home.jsonc", import.meta.url)).text()
    const defaults = mergeConfigText("{}", template)
    expect(parseConfig(defaults).disabled_providers).toEqual(["opencode", "scnet-token-plan"])
    expect(mergeConfigText(defaults, template)).toBe(defaults)
    expect(parseConfig(mergeConfigText('{"disabled_providers":[]}', template)).disabled_providers).toEqual([])
    expect(parseConfig(mergeConfigText("{}", template, { disabled_providers: [] }))).not.toHaveProperty("disabled_providers")
  })

  test("adds missing keys without touching existing comments", () => {
    const raw = `{
  // keep this note
  "model": "a/b"
}
`
    const patched = mergeConfigText(raw, `{ "model": "a/b", "theme": "dark" }`)

    expect(patched).toContain("// keep this note")
    expect(parseConfig(patched)).toEqual({ model: "a/b", theme: "dark" })
  })

  test("keeps a single-line object with a block comment intact", () => {
    const raw = `{ "a": 1 /* keep */ }`
    const patched = mergeConfigText(raw, `{ "a": 1, "b": 2 }`)

    // 修复前手写扫描器在这里不跳块注释，会把新键插进 /* ... */ 里面。
    expect(patched).toContain("/* keep */")
    expect(parseConfig(patched)).toEqual({ a: 1, b: 2 })
  })

  test("is idempotent", () => {
    const raw = `{ "a": 1 }`
    const template = `{ "a": 1, "b": 2 }`

    const once = mergeConfigText(raw, template)
    expect(mergeConfigText(once, template)).toBe(once)
  })

  test("keeps user values when the template disagrees", () => {
    const patched = mergeConfigText(`{ "model": "user/model" }`, `{ "model": "template/model", "theme": "dark" }`)

    expect(parseConfig(patched)).toEqual({ model: "user/model", theme: "dark" })
  })

  test("local layer shadows template keys", () => {
    const patched = mergeConfigText(`{ "a": 1 }`, `{ "a": 1, "ollama": { "enabled": true } }`, { ollama: {} })

    expect(parseConfig(patched)).toEqual({ a: 1 })
  })

  test("reports invalid jsonc instead of silently dropping it", () => {
    expect(() => mergeConfigText("{ broken", "{}")).toThrow()
  })
})
