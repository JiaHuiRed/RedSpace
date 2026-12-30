import { describe, expect, test } from "bun:test"
import { parsePluginSpecifier } from "../../src/plugin/shared"

describe("parsePluginSpecifier", () => {
  const https = "git+https://github.com/redcode/acme.git"
  const ssh = "git+ssh://git@github.com/redcode/acme.git"
  for (const [title, specifier, pkg, version] of [
    ["parses standard npm package without version", "acme", "acme", "latest"],
    ["parses standard npm package with version", "acme@1.0.0", "acme", "1.0.0"],
    ["parses scoped npm package without version", "@redcode/acme", "@redcode/acme", "latest"],
    ["parses scoped npm package with version", "@redcode/acme@1.0.0", "@redcode/acme", "1.0.0"],
    ["parses package with git+https url", `acme@${https}`, "acme", https],
    ["parses scoped package with git+https url", `@redcode/acme@${https}`, "@redcode/acme", https],
    ["parses package with git+ssh url containing another @", `acme@${ssh}`, "acme", ssh],
    ["parses scoped package with git+ssh url containing another @", `@redcode/acme@${ssh}`, "@redcode/acme", ssh],
    ["parses unaliased git+ssh url", ssh, ssh, ""],
    ["parses npm alias using the alias name", "acme@npm:@redcode/acme@1.0.0", "acme", "npm:@redcode/acme@1.0.0"],
    [
      "parses bare npm protocol specifier using the target package",
      "npm:@redcode/acme@1.0.0", "@redcode/acme", "1.0.0",
    ],
    ["parses unversioned npm protocol specifier", "npm:@redcode/acme", "@redcode/acme", "latest"],
  ] as const) {
    test(title, () => {
      expect(parsePluginSpecifier(specifier)).toEqual({ pkg, version })
    })
  }
})
