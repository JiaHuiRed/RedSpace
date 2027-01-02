import { Schema } from "effect"
import DESCRIPTION from "./shell.md" with { type: "text" }
import { PositiveInt } from "@redcode-ai/core/schema"

export type Limits = {
  maxLines: number
  maxBytes: number
}

const output = Schema.NonEmptyString.check(Schema.isMaxLength(1024))
export const Parameters = Schema.Struct({
  deliver: Schema.optional(Schema.Array(Schema.Struct({
    file: output,
    pages: Schema.optional(Schema.Array(output).check(Schema.isMaxLength(80))),
    attachment: Schema.optional(Schema.Boolean),
  })).check(Schema.isMaxLength(8))).annotate({
    description: "Foreground document or image outputs, with optional ordered page images. Paths relative to workdir or absolute.",
  }),
  command: Schema.String,
  timeout: Schema.optional(PositiveInt).annotate({
    description: "Foreground timeout in ms. On redspace-poll, wait up to this long for exit without stopping the job; omit for an immediate read.",
  }),
  workdir: Schema.optional(Schema.String).annotate({ description: "Working directory. Omit for current directory." }),
  shell: Schema.optional(Schema.Literals(["default", "bash", "powershell"])).annotate({
    description: 'Windows: "bash" for Git Bash. For PowerShell 7+ and .ps1 use shell="powershell" (UTF-8) directly, not powershell.exe or pwsh inside Bash.',
  }),
  background: Schema.optional(Schema.Boolean).annotate({
    description: "Detach without timeout. List via redspace-jobs. Stop via redspace-stop with the job directory as workdir.",
  }),
  keep_alive_on_exit: Schema.optional(Schema.Boolean).annotate({
    description:
      "Background only. False stops on archive, deletion, workspace disposal or host exit. Defaults true except in background tasks: omit to wait and cancel together, true for a persistent service.",
  }),
  description: Schema.String.annotate({ description: "Describe the action in 5–10 words." }),
})
export type Parameters = Schema.Schema.Type<typeof Parameters>

function renderPrompt(template: string, values: Record<string, string>) {
  return template.replace(/\$\{(\w+)\}/g, (_, key: string) => {
    const value = values[key]
    if (value === undefined) throw new Error(`Missing shell prompt value: ${key}`)
    return value
  })
}

export function execution(shell: string) {
  switch (shell) {
    case "powershell":
    case "pwsh": {
      const chain = shell === "powershell"
        ? "Windows PowerShell 5.1 does not support `&&`. Chain with `cmd1; if ($?) { cmd2 }`."
        : "PowerShell 7+ supports `&&` and `||`."
      return chain + ' Use full cmdlet names, Test-Path -LiteralPath, single quotes for literals and & "path/to/exe" for spaced paths.'
    }
    case "cmd":
      return "cmd.exe: use %VAR%, if exist, call for batch files and && for dependent commands."
    default:
      return "Chain dependent commands with &&. A semicolon ignores earlier failures."
  }
}

export function render(name: string, platform: NodeJS.Platform, limits: Limits, tmpDir: string) {
  return {
    description: renderPrompt(DESCRIPTION, {
      os: platform,
      shell: name,
      tmp: tmpDir,
      commandSection: [
        "Check parent directories before creating files. Quote paths with spaces. Use a single command line except inside quoted strings.",
        execution(name),
        `Timeout: 120000 ms default, clamped at 600000. Output is limited to ${limits.maxLines} lines or ${limits.maxBytes} bytes. Long successes may be summarized. Read or search the saved file for omitted lines.`,
      ].join("\n"),
    }),
    parameters: Parameters,
  }
}

export * as ShellPrompt from "./prompt"
