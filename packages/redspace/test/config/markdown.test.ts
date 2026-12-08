import { expect, test, describe } from "bun:test"
import path from "node:path"
import { ConfigMarkdown } from "@/config/markdown"
import { tmpdir } from "../fixture/fixture"

describe("ConfigMarkdown: frontmatter language allowlist", () => {
  // 261113 Red gray-matter 内置 javascript 引擎走 eval，且 engines 是合并而非替换，
  // 配置层移除不掉。agent / command / skill 三处消费者都经 parse()，这里收口一次。
  const readProbe = (key: string) => (globalThis as unknown as Record<string, unknown>)[key]

  test("rejects javascript frontmatter without executing it", async () => {
    await using tmp = await tmpdir()
    const probe = "__red_markdown_js_probe"
    const file = path.join(tmp.path, "agent.md")
    await Bun.write(file, `---js\nglobalThis["${probe}"] = "executed"\n---\n\nbody\n`)

    await expect(ConfigMarkdown.parse(file)).rejects.toThrow("Unsupported frontmatter language")
    expect(readProbe(probe)).toBeUndefined()
  })

  test("rejects javascript frontmatter behind a BOM", async () => {
    await using tmp = await tmpdir()
    const probe = "__red_markdown_bom_probe"
    const file = path.join(tmp.path, "command.md")
    await Bun.write(file, `\uFEFF---js\nglobalThis["${probe}"] = "executed"\n---\n\nbody\n`)

    await expect(ConfigMarkdown.parse(file)).rejects.toThrow("Unsupported frontmatter language")
    expect(readProbe(probe)).toBeUndefined()
  })

  test("accepts explicit yaml and yml markers", async () => {
    await using tmp = await tmpdir()
    for (const language of ["yaml", "yml"]) {
      const file = path.join(tmp.path, `${language}.md`)
      await Bun.write(file, `---${language}\ndescription: ok\n---\n\nbody\n`)
      const parsed = await ConfigMarkdown.parse(file)
      expect(parsed.data.description).toBe("ok")
    }
  })
})

describe("ConfigMarkdown: normal template", () => {
  const template = `This is a @valid/path/to/a/file and it should also match at
  the beginning of a line:

  @another-valid/path/to/a/file

  but this is not:

     - Adds a "Co-authored-by:" footer which clarifies which AI agent
       helped create this commit, using an appropriate \`noreply@...\`
       or \`noreply@anthropic.com\` email address.

  We also need to deal with files followed by @commas, ones
  with @file-extensions.md, even @multiple.extensions.bak,
  hidden directories like @.config/ or files like @.bashrc
  and ones at the end of a sentence like @foo.md.

  Also shouldn't forget @/absolute/paths.txt with and @/without/extensions,
  as well as @~/home-files and @~/paths/under/home.txt.

  If the reference is \`@quoted/in/backticks\` then it shouldn't match at all.`

  test("extracts all file references in order", () => {
    expect(ConfigMarkdown.files(template).map((match) => match[1])).toEqual([
      "valid/path/to/a/file",
      "another-valid/path/to/a/file",
      "commas",
      "file-extensions.md",
      "multiple.extensions.bak",
      ".config/",
      ".bashrc",
      "foo.md",
      "/absolute/paths.txt",
      "/without/extensions",
      "~/home-files",
      "~/paths/under/home.txt",
    ])
  })

  test("should not match when preceded by backtick", () => {
    const backtickTest = "This `@should/not/match` should be ignored"
    const backtickMatches = ConfigMarkdown.files(backtickTest)
    expect(backtickMatches.length).toBe(0)
  })

  test("should not match email addresses", () => {
    const emailTest = "Contact user@example.com for help"
    const emailMatches = ConfigMarkdown.files(emailTest)
    expect(emailMatches.length).toBe(0)
  })
})

test("ConfigMarkdown parses frontmatter values and leaves Markdown content intact", async () => {
  const parsed = await ConfigMarkdown.parse(import.meta.dir + "/fixtures/frontmatter.md")
  expect(parsed.data).toEqual({
    description: "This is a description wrapped in quotes",
    occupation: "This man has the following occupation: Software Engineer",
    title: "Hello World",
    name: 'John "Doe"',
    family: "He has no 'family'",
    summary: "This is a summary\n",
    url: "https://example.com:8080/path?query=value",
    time: "The time is 12:30:00 PM",
    nested: "First: Second: Third: Fourth",
    quoted_colon: "Already quoted: no change needed",
    single_quoted_colon: "Single quoted: also fine",
    mixed: 'He said "hello: world" and then left',
    empty: null,
    dollar: "Use $' and $& for special patterns",
  })
  expect(parsed.content).toContain("Content that should not be parsed:")
  expect(parsed.content).toContain("fake_field: this is not yaml")
  expect(parsed.content).toContain("url: https://should-not-be-parsed.com:3000")
})

test("ConfigMarkdown preserves content after empty frontmatter", async () => {
  const result = await ConfigMarkdown.parse(import.meta.dir + "/fixtures/empty-frontmatter.md")
  expect(result.data).toEqual({})
  expect(result.content.trim()).toBe("Content")
})

test("ConfigMarkdown preserves a Markdown header and body without frontmatter", async () => {
  const result = await ConfigMarkdown.parse(import.meta.dir + "/fixtures/markdown-header.md")
  expect(result.data).toEqual({})
  expect(result.content.trim().replace(/\r\n/g, "\n")).toBe(`# Response Formatting Requirements

Always structure your responses using clear markdown formatting:

- By default don't put information into tables for questions (but do put information into tables when creating or updating files)
- Use headings (##, ###) to organise sections, always
- Use bullet points or numbered lists for multiple items
- Use code blocks with language tags for any code
- Use **bold** for key terms and emphasis
- Use tables when comparing options or listing structured data
- Break long responses into logical sections with headings`)
})

test("ConfigMarkdown parses a model ID containing a colon", async () => {
  const result = await ConfigMarkdown.parse(import.meta.dir + "/fixtures/weird-model-id.md")
  expect(result.data["description"]).toEqual("General coding and planning agent")
  expect(result.data["mode"]).toEqual("subagent")
  expect(result.data["model"]).toEqual("synthetic/hf:zai-org/GLM-4.7")
  expect(result.data["tools"]["write"]).toBeTrue()
  expect(result.data["tools"]["read"]).toBeTrue()
  expect(result.data["stuff"]).toBe("This is some stuff\n")

  expect(result.content.trim()).toBe("Strictly follow da rules")
})
