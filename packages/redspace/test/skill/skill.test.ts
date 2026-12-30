import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Skill, boundedScan } from "../../src/skill"
import { Discovery } from "../../src/skill/discovery"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config/config"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import { inDirectory, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "path"

const node = CrossSpawnSpawner.defaultLayer

const it = testEffect(Layer.mergeAll(Skill.defaultLayer, node))
// 先分配每个用例的 home，再装配 Skill，避免复用已绑定默认目录的服务。
const itWithHome = testEffect(node)

it.live("a stalled optional root does not discard a successful sibling", function* () {
  const found = yield* Effect.all([
    boundedScan(Effect.never, "stalled", 1),
    boundedScan(Effect.succeed(["/ok/SKILL.md"]), "ok"),
  ], { concurrency: 2 })
  expect(found).toEqual([[], ["/ok/SKILL.md"]])
})

function skillLayer(flags: Partial<RuntimeFlags.Info>, home?: string) {
  return Skill.layer.pipe(
    Layer.provide(Discovery.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(home ? Global.layerWith({ home }) : Global.layer),
    Layer.provide(RuntimeFlags.layer(flags)),
  )
}

const itWithoutClaudeCodeSkills = testEffect(Layer.merge(skillLayer({ disableClaudeCodeSkills: true }), node))
const itWithoutExternalSkills = testEffect(Layer.merge(skillLayer({ disableExternalSkills: true }), node))

describe("skill", () => {
  // 261203 Karina 同名 skill 的胜出者必须只由发现顺序决定。此前解析与赋值在同一次
  // 并发 forEach 里，谁后读完谁覆盖，同一个仓库两次启动可能拿到不同副本。
  it.live("resolves duplicate skill names by discovery order, not by read timing", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        // 发现顺序：configDirs（.redcode）在前，配置 skills.paths 在后。
        Bun.write(
          path.join(dir, ".redcode", "skill", "dup-skill", "SKILL.md"),
          `---
name: dup-skill
description: Config dir copy.
---
`,
        ),
        Bun.write(
          path.join(dir, "extra-skills", "dup-skill", "SKILL.md"),
          `---
name: dup-skill
description: Extra path copy.
---
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    // 两份都必须被发现，否则这条用例证明不了覆盖顺序。
    const dirs = yield* skill.dirs()
    expect(dirs).toContain(path.join(dir, ".redcode", "skill", "dup-skill"))
    expect(dirs).toContain(path.join(dir, "extra-skills", "dup-skill"))

    expect((yield* skill.get("dup-skill"))?.description).toBe("Extra path copy.")
  }, { git: true, config: { skills: { paths: ["extra-skills"] } } }))

  it.live("discovers project skill metadata and directories from .redcode/skill/", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(dir, ".redcode", "skill", "skill-one", "SKILL.md"),
          `---
name: skill-one
description: First test skill.
---

# Skill One
`,
        ),
        Bun.write(
          path.join(dir, ".redcode", "skill", "skill-two", "SKILL.md"),
          `---
name: skill-two
description: Second test skill.
---

# Skill Two
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.length).toBe(2)
    expect(list.find((x) => x.name === "skill-one")).toMatchObject({
      description: "First test skill.", location: path.join(dir, ".redcode", "skill", "skill-one", "SKILL.md"),
    })
    expect(list.find((x) => x.name === "skill-two")).toBeDefined()
    expect(yield* skill.dirs()).toContain(path.join(dir, ".redcode", "skill", "skill-two"))
  }))

  it.live("skips skills with missing frontmatter", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(dir, ".redcode", "skill", "no-frontmatter", "SKILL.md"),
        `# No Frontmatter

Just some content without YAML frontmatter.
`,
      ),
    )

    const skill = yield* Skill.Service
    expect((yield* skill.all()).filter((s) => s.location !== "<built-in>")).toEqual([])
  }))

  it.live("discovers skills without descriptions", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(dir, ".redcode", "skill", "manual-skill", "SKILL.md"),
        `---
name: manual-skill
---

# Manual Skill

Instructions here.
`,
      ),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.length).toBe(1)
    const item = list.find((x) => x.name === "manual-skill")
    expect(item).toBeDefined()
    expect(item!.description).toBeUndefined()
    expect(Skill.fmt(list, { verbose: false })).toBe("No skills are currently available.")
    expect(Skill.fmt(list, { verbose: true })).toBe("No skills are currently available.")
  }))

  it.live("discovers skills from .claude/skills/ directory", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
        `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
      ),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.length).toBe(1)
    const item = list.find((x) => x.name === "claude-skill")
    expect(item).toBeDefined()
    expect(item!.location).toContain(path.join(".claude", "skills", "claude-skill", "SKILL.md"))
  }))

  for (const [folder, name] of [[".claude", "global-test-skill"], [".agents", "global-agent-skill"]]) {
    itWithHome.live(`discovers global skills from ~/${folder}/skills/ directory`, inDirectory(function* () {
      // home 和项目必须分开，否则只扫描项目也能通过全局发现测试。
      const home = yield* tmpdirScoped()
      const file = path.join(home, folder, "skills", name, "SKILL.md")
      const description = `A global skill from ~/${folder}/skills for testing.`
      yield* Effect.promise(() => Bun.write(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n# Global skill\n`))
      const skills = yield* Skill.Service.use((svc) => svc.all()).pipe(Effect.provide(skillLayer({}, home)))
      const list = skills.filter((s) => s.location !== "<built-in>")
      expect(list).toHaveLength(1)
      expect(list[0].name).toBe(name)
      expect(list[0].description).toBe(description)
      expect(list[0].location).toBe(file)
    }))
  }

  it.live("returns empty array when no skills exist", inDirectory(function* () {
    const skill = yield* Skill.Service
    expect((yield* skill.all()).filter((s) => s.location !== "<built-in>")).toEqual([])
  }))

  it.live("discovers skills from .agents/skills/ directory", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
        `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
      ),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.length).toBe(1)
    const item = list.find((x) => x.name === "agent-skill")
    expect(item).toBeDefined()
    expect(item!.location).toContain(path.join(".agents", "skills", "agent-skill", "SKILL.md"))
  }))

  it.live("discovers skills from both .claude/skills/ and .agents/skills/", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
          `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
        ),
        Bun.write(
          path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
          `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.length).toBe(2)
    expect(list.find((x) => x.name === "claude-skill")).toBeDefined()
    expect(list.find((x) => x.name === "agent-skill")).toBeDefined()
  }))

  itWithoutClaudeCodeSkills.live("skips Claude Code skills when disabled", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
          `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
        ),
        Bun.write(
          path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
          `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.map((s) => s.name)).toEqual(["agent-skill"])
  }))

  itWithoutExternalSkills.live("skips external skill directories when disabled", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
          `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
        ),
        Bun.write(
          path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
          `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
        ),
        Bun.write(
          path.join(dir, ".redcode", "skill", "redcode-skill", "SKILL.md"),
          `---
name: redcode-skill
description: A skill in the .redcode/skill directory.
---

# RedCode Skill
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
    expect(list.map((s) => s.name)).toEqual(["redcode-skill"])
  }))

  it.live("properly resolves directories that skills live in", inDirectory(function* (dir) {
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
          `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
        ),
        Bun.write(
          path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
          `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
        ),
        Bun.write(
          path.join(dir, ".redcode", "skill", "agent-skill", "SKILL.md"),
          `---
name: redcode-skill
description: A skill in the .redcode/skill directory.
---

# RedCode Skill
`,
        ),
        Bun.write(
          path.join(dir, ".redcode", "skills", "agent-skill", "SKILL.md"),
          `---
name: redcode-skill
description: A skill in the .redcode/skills directory.
---

# RedCode Skill
`,
        ),
      ]),
    )

    const skill = yield* Skill.Service
    expect((yield* skill.dirs()).length).toBe(4)
  }))
})

// 260911 Red skill description 硬上限：来源不可控（用户/第三方 SKILL.md frontmatter），
// 且随 <available_skills> 每轮全量注入系统提示词。超限必须尾部截断并标注，短描述逐字节不变。
describe("Skill.fmt description budget", () => {
  const shortSkill: Skill.Info = {
    name: "short-skill", description: "short one", location: "/tmp/short/SKILL.md", content: "",
  }
  const longSkill: Skill.Info = {
    name: "long-skill", description: "x".repeat(Skill.MAX_DESCRIPTION_CHARS + 123),
    location: "/tmp/long/SKILL.md", content: "",
  }
  const skills = [shortSkill, longSkill]

  it.effect("caps UTF-8 names and descriptions while retaining the project entry", () =>
    Effect.sync(() => {
      const list: Skill.Info[] = Array.from({ length: 500 }, (_, i) => ({
        ...shortSkill, name: "a-" + "工具".repeat(10) + i, description: "🌱".repeat(500),
      }))
      list.push({ ...shortSkill, name: "project-example", location: "/local/project/SKILL.md" })
      for (const namesOnly of [false, true]) {
        const out = Skill.fmt(list, { verbose: !namesOnly, namesOnly, projectRoot: "/local" })
        expect(Buffer.byteLength(out)).toBeLessThanOrEqual(namesOnly ? Skill.MAX_NAMES_BYTES : Skill.MAX_CATALOG_BYTES)
        expect(out).toContain(namesOnly ? "- project-example" : "<name>project-example</name>")
        expect(out).not.toContain("\uFFFD")
      }
    }),
  )

  it.effect("caps an over-long description in the verbose prompt block and annotates the cut", () =>
    Effect.sync(() => {
      const out = Skill.fmt(skills, { verbose: true })
      expect(out).toContain("[...truncated 123 chars]")
      expect(out).toContain("<name>long-skill</name>")
      expect(out).toContain("<description>short one</description>")
      expect(Skill.fmt(skills, { verbose: true, projectRoot: "/tmp/short" })).toBe(out)
    }),
  )

  it.effect("caps an over-long description in the plain tool-description list too", () =>
    Effect.sync(() => {
      const out = Skill.fmt(skills, { verbose: false })
      expect(out).toContain("**long-skill**: ")
      expect(out).toContain("[...truncated 123 chars]")
    }),
  )

  it.effect("aggregate budget omits overflow entries, keeping their names in the marker", () =>
    Effect.sync(() => {
      // 每条描述 1024=单条上限；预算 16_384 恰好装 16 条，第 17 条起被移出。
      const many: Skill.Info[] = Array.from({ length: 17 }, (_, i) => ({
        name: `skill-${String(i).padStart(2, "0")}`,
        description: "y".repeat(Skill.MAX_TOTAL_DESCRIPTION_CHARS / 16), location: `/tmp/skill-${i}/SKILL.md`,
        content: "",
      }))
      const out = Skill.fmt(many, { verbose: true })
      expect(out).toContain("<name>skill-00</name>")
      expect(out).toContain("<name>skill-15</name>")
      expect(out).not.toContain("<name>skill-16</name>")
      expect(out).toContain("omitted by description budget: skill-16")

      const prioritized = Skill.fmt(many, { verbose: true, projectRoot: "/tmp/skill-16" })
      expect(prioritized).toContain("<name>skill-16</name>")
      expect(prioritized).toContain("omitted by description budget: skill-15")
      expect(prioritized.indexOf("<name>skill-00</name>")).toBeLessThan(prioritized.indexOf("<name>skill-16</name>"))
    }),
  )
})
