import { Npm } from "@redcode-ai/core/npm"
import type { InstanceContext } from "../project/instance-context"
import { Filesystem } from "@/util/filesystem"
import { Process } from "@/util/process"
import { which } from "../util/which"

export interface Context extends Pick<InstanceContext, "directory" | "worktree"> {
  experimentalOxfmt: boolean
}

export interface Info {
  name: string
  environment?: Record<string, string>
  extensions: string[]
  enabled(context: Context): Promise<string[] | false>
}

function pathFormatter(name: string, extensions: string[], ...args: string[]): Info {
  return {
    name,
    extensions,
    async enabled() {
      const match = which(name)
      return match ? [match, ...args, "$FILE"] : false
    },
  }
}

export const gofmt = pathFormatter("gofmt", [".go"], "-w")
export const mix = pathFormatter("mix", [".ex", ".exs", ".eex", ".heex", ".leex", ".neex", ".sface"], "format")

async function dependencyCommand(context: Context, name: string, ...args: string[]): Promise<string[] | false> {
  const items = await Filesystem.findUp("package.json", context.directory, context.worktree)
  for (const item of items) {
    const json = await Filesystem.readJson<{
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }>(item)
    if (!json.dependencies?.[name] && !json.devDependencies?.[name]) continue
    const bin = await Npm.which(name)
    if (bin) return [bin, ...args, "$FILE"]
  }
  return false
}

const scriptExtensions = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]
const webExtensions = [
  ...scriptExtensions,
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".vue",
  ".svelte",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".md",
  ".mdx",
  ".graphql",
  ".gql",
]

export const prettier: Info = {
  name: "prettier",
  environment: { BUN_BE_BUN: "1" },
  extensions: [...webExtensions],
  enabled(context) {
    return dependencyCommand(context, "prettier", "--write")
  },
}

export const oxfmt: Info = {
  name: "oxfmt",
  environment: { BUN_BE_BUN: "1" },
  extensions: scriptExtensions,
  async enabled(context) {
    if (!context.experimentalOxfmt) return false
    return dependencyCommand(context, "oxfmt")
  },
}

export const biome: Info = {
  name: "biome",
  environment: { BUN_BE_BUN: "1" },
  extensions: [...webExtensions],
  async enabled(context) {
    const configs = ["biome.json", "biome.jsonc"]
    for (const config of configs) {
      const found = await Filesystem.findUp(config, context.directory, context.worktree)
      if (found.length > 0) {
        const bin = await Npm.which("@biomejs/biome")
        if (bin) return [bin, "format", "--write", "$FILE"]
      }
    }
    return false
  },
}

export const zig = pathFormatter("zig", [".zig", ".zon"], "fmt")

export const clang: Info = {
  name: "clang-format",
  extensions: [".c", ".cc", ".cpp", ".cxx", ".c++", ".h", ".hh", ".hpp", ".hxx", ".h++", ".ino", ".C", ".H"],
  async enabled(context) {
    const items = await Filesystem.findUp(".clang-format", context.directory, context.worktree)
    if (items.length > 0) {
      const match = which("clang-format")
      if (match) return [match, "-i", "$FILE"]
    }
    return false
  },
}

export const ktlint = pathFormatter("ktlint", [".kt", ".kts"], "-F")

export const ruff: Info = {
  name: "ruff",
  extensions: [".py", ".pyi"],
  async enabled(context) {
    if (!which("ruff")) return false
    const configs = ["pyproject.toml", "ruff.toml", ".ruff.toml"]
    for (const config of configs) {
      const found = await Filesystem.findUp(config, context.directory, context.worktree)
      if (found.length > 0) {
        if (config === "pyproject.toml") {
          const content = await Filesystem.readText(found[0])
          if (content.includes("[tool.ruff]")) return ["ruff", "format", "$FILE"]
        } else {
          return ["ruff", "format", "$FILE"]
        }
      }
    }
    const deps = ["requirements.txt", "pyproject.toml", "Pipfile"]
    for (const dep of deps) {
      const found = await Filesystem.findUp(dep, context.directory, context.worktree)
      if (found.length > 0) {
        const content = await Filesystem.readText(found[0])
        if (content.includes("ruff")) return ["ruff", "format", "$FILE"]
      }
    }
    return false
  },
}

export const rlang: Info = {
  name: "air",
  extensions: [".R"],
  async enabled() {
    const air = which("air")
    if (air == null) return false

    const output = await Process.text([air, "--help"], { nothrow: true })

    // Check for "Air: An R language server and formatter"
    const firstLine = output.text.split("\n")[0]
    const hasR = firstLine.includes("R language")
    const hasFormatter = firstLine.includes("formatter")
    if (output.code === 0 && hasR && hasFormatter) return [air, "format", "$FILE"]
    return false
  },
}

export const uvformat: Info = {
  name: "uv",
  extensions: [".py", ".pyi"],
  async enabled(context) {
    if (await ruff.enabled(context)) return false
    const uv = which("uv")
    if (uv == null) return false
    const output = await Process.run([uv, "format", "--help"], { nothrow: true })
    if (output.code === 0) return [uv, "format", "--", "$FILE"]
    return false
  },
}

export const rubocop = pathFormatter("rubocop", [".rb", ".rake", ".gemspec", ".ru"], "--autocorrect")
export const standardrb = pathFormatter("standardrb", [".rb", ".rake", ".gemspec", ".ru"], "--fix")
export const htmlbeautifier = pathFormatter("htmlbeautifier", [".erb", ".html.erb"])
export const dart = pathFormatter("dart", [".dart"], "format")

export const ocamlformat: Info = {
  name: "ocamlformat",
  extensions: [".ml", ".mli"],
  async enabled(context) {
    if (!which("ocamlformat")) return false
    const items = await Filesystem.findUp(".ocamlformat", context.directory, context.worktree)
    if (items.length > 0) return ["ocamlformat", "-i", "$FILE"]
    return false
  },
}

export const terraform = pathFormatter("terraform", [".tf", ".tfvars"], "fmt")
export const latexindent = pathFormatter("latexindent", [".tex"], "-w", "-s")
export const gleam = pathFormatter("gleam", [".gleam"], "format")
export const shfmt = pathFormatter("shfmt", [".sh", ".bash"], "-w")
export const nixfmt = pathFormatter("nixfmt", [".nix"])
export const rustfmt = pathFormatter("rustfmt", [".rs"])

export const pint: Info = {
  name: "pint",
  extensions: [".php"],
  async enabled(context) {
    const items = await Filesystem.findUp("composer.json", context.directory, context.worktree)
    for (const item of items) {
      const json = await Filesystem.readJson<{
        require?: Record<string, string>
        "require-dev"?: Record<string, string>
      }>(item)
      if (json.require?.["laravel/pint"] || json["require-dev"]?.["laravel/pint"]) return ["./vendor/bin/pint", "$FILE"]
    }
    return false
  },
}

export const ormolu = pathFormatter("ormolu", [".hs"], "-i")
export const cljfmt = pathFormatter("cljfmt", [".clj", ".cljs", ".cljc", ".edn"], "fix", "--quiet")
export const dfmt = pathFormatter("dfmt", [".d"], "-i")
