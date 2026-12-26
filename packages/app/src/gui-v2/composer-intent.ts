import type { Command, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { ModelSelection } from "./session-model"

export type DirectAction = { kind: "shell"; text: string } | { kind: "command"; name: string; args: string }

export function composerIntent(value: string, commands?: Command[]) {
  // A pasted Markdown image and ordinary punctuation are not terminal requests.
  if (/^!\s*[\w./\\~$"'(-]/.test(value)) {
    return { kind: "shell" as const, text: value.slice(1).trim() }
  }
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(value)
  if (!match) return
  const name = match[1]!
  if (!commands?.some((item) => item.name === name)) {
    if (name.includes("/") && commands) return
    return { kind: "unknown" as const, name }
  }
  return { kind: "command" as const, name, args: match[2] ?? "" }
}

export async function runDirect(
  client: OpencodeClient,
  directory: string,
  sessionID: string,
  input: DirectAction,
  selection: { agent?: string; model?: ModelSelection; variant?: string },
) {
  const { model, variant } = selection
  const target = { directory, sessionID, agent: selection.agent ?? "build" }
  if (input.kind === "shell") {
    await client.session.shell({ ...target, command: input.text, model }, { throwOnError: true })
    return
  }
  await client.session.command({
    ...target,
    command: input.name,
    arguments: input.args,
    ...(model ? { model: `${model.providerID}/${model.modelID}`, variant } : {}),
  }, { throwOnError: true })
}
