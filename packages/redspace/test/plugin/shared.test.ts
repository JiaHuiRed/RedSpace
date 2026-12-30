import { describe, expect, test } from "bun:test"
import { parsePluginSpecifier } from "../../src/plugin/shared"

describe("parsePluginSpecifier", () => {
  for (const [title, specifier, pkg, version] of [
    ["parses standard npm package without version", "acme", "acme", "latest"],
    ["parses standard npm package with version", "acme@1.0.0", "acme", "1.0.0"],
    ["parses scoped npm package without version", "@redcode/acme", "@redcode/acme", "latest"],
    ["parses scoped npm package with version", "@redcode/acme@1.0.0", "@redcode/acme", "1.0.0"],
    ["parses package with git+https url", "acme@git+https://github.com/redcode/acme.git", "acme", "git+https://github.com/redcode/acme.git"],
    ["parses scoped package with git+https url", "@redcode/acme@git+https://github.com/redcode/acme.git", "@redcode/acme", "git+https://github.com/redcode/acme.git"],
    ["parses package with git+ssh url containing another @", "acme@git+ssh://git@github.com/redcode/acme.git", "acme", "git+ssh://git@github.com/redcode/acme.git"],
    ["parses scoped package with git+ssh url containing another @", "@redcode/acme@git+ssh://git@github.com/redcode/acme.git", "@redcode/acme", "git+ssh://git@github.com/redcode/acme.git"],
    ["parses unaliased git+ssh url", "git+ssh://git@github.com/redcode/acme.git", "git+ssh://git@github.com/redcode/acme.git", ""],
    ["parses npm alias using the alias name", "acme@npm:@redcode/acme@1.0.0", "acme", "npm:@redcode/acme@1.0.0"],
    ["parses bare npm protocol specifier using the target package", "npm:@redcode/acme@1.0.0", "@redcode/acme", "1.0.0"],
    ["parses unversioned npm protocol specifier", "npm:@redcode/acme", "@redcode/acme", "latest"],
  ] as const) {
    test(title, () => {
      expect(parsePluginSpecifier(specifier)).toEqual({ pkg, version })
    })
  }
})
