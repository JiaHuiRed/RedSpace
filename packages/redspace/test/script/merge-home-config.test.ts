import { describe, expect, test } from "bun:test"
import { mergeConfigText, parseConfig } from "../../../../script/merge-home-config"

describe("mergeConfigText", () => {
  const common = { type: "local", cwd: "$REDCODE_ROOT", enabled: true }
  const previous = {
    webqa: { ...common, command: ["node", "./webqa-server/index.js"], timeout: 120000 },
    "web-search": { ...common, command: ["node", "./seed/search-server/index.js"], timeout: 120000 },
    "su-prememory": {
      ...common,
      command: ["bun", "./plugins/mcp-su-prememory-local/src/index.ts"],
      tools: ["list-memories"],
    },
    "mcp-process-mgmt": {
      ...common,
      command: ["bun", "./plugins/mcp-process-mgmt/src/index.ts"],
      disabledTools: ["pty_resize"],
    },
  }
  const lazy = Object.fromEntries(Object.entries(previous).map(([name, item]) => [name, { ...item, startup: "lazy" }]))
  const template = JSON.stringify({ mcp: lazy })

  test("seeds and upgrades exactly the four repository services without changing external services", async () => {
    const seed = await Bun.file(new URL("../../../../seed/redcode.home.jsonc", import.meta.url)).text()
    const external = {
      fff: { type: "local", command: ["fff-mcp"], enabled: true },
      markitdown: { type: "local", command: ["markitdown-mcp"], enabled: true, startup: "lazy" },
    }
    const expected = { ...external, ...lazy }
    expect(parseConfig(mergeConfigText("{}", seed)).mcp).toEqual(expected)
    const raw = `{ /* keep */ "mcp": ${JSON.stringify({ ...external, ...previous })} }`
    const upgraded = mergeConfigText(raw, seed)
    expect(upgraded).toContain("/* keep */")
    expect(parseConfig(upgraded).mcp).toEqual(expected)
    expect(mergeConfigText(upgraded, seed)).toBe(upgraded)
  })

  test("preserves explicit startup, custom services and partial overrides across repeated syncs", () => {
    const custom = {
      webqa: { ...previous.webqa, startup: "eager" },
      "web-search": { ...previous["web-search"], command: ["node", "./other.js"] },
      "su-prememory": { ...previous["su-prememory"], tools: ["stats"] },
      "mcp-process-mgmt": { ...common, command: previous["mcp-process-mgmt"].command },
    }
    for (const webqa of [
      custom.webqa,
      { ...previous.webqa, enabled: false },
      { ...previous.webqa, timeout: 42 },
      { ...previous.webqa, cwd: "another-directory" },
      { type: "remote", url: "https://example.com" },
    ]) {
      const raw = JSON.stringify({ mcp: { ...custom, webqa } })
      expect(mergeConfigText(raw, template)).toBe(raw)
    }
  })

  test("local patches protect only their service, and unreadable local files prevent unverified migrations", () => {
    const raw = JSON.stringify({ mcp: previous })
    const local = { mcp: { webqa: { timeout: 42 } } }
    const upgraded = mergeConfigText(raw, template, local)
    expect(parseConfig(upgraded).mcp).toEqual({ ...lazy, webqa: previous.webqa })
    expect(mergeConfigText(upgraded, template, local)).toBe(upgraded)
    expect(parseConfig(mergeConfigText('{"mcp":{}}', template, local)).mcp).not.toHaveProperty("webqa")
    expect(mergeConfigText(raw, template, {}, false)).toBe(raw)
    expect(mergeConfigText(raw, template, { mcp: null })).toBe(raw)
    expect(parseConfig(mergeConfigText("{}", template, {}, false)).mcp).toEqual({})
  })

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
