// A snapshot of the adjacent Code view when a companion message was sent.
export type WorkspaceFocus = {
  workspace: string
  directory?: string
  sessionID?: string
  title?: string
  partner?: string
  activity?: "busy" | "idle"
}

function label(value: unknown, limit: number) {
  if (typeof value === "string") return value.slice(0, limit).replace(/\s+/g, " ").trim() || undefined
}

// A session ID locates the exact conversation, including across worktrees.
// A project without an open conversation uses the directory filter instead.
export function workspaceFocus(value: unknown): WorkspaceFocus | undefined {
  if (!value || typeof value !== "object" || !("workspace" in value)) return
  const workspace = label(value.workspace, 80)
  if (!workspace) return
  if ("sessionID" in value && value.sessionID !== undefined) {
    const sessionID = value.sessionID
    if (typeof sessionID !== "string" || !/^ses_[\w-]{1,120}$/.test(sessionID)) return
    const activity = "activity" in value ? value.activity : undefined
    return {
      workspace,
      sessionID,
      title: label("title" in value && value.title, 120),
      partner: label("partner" in value && value.partner, 48),
      activity: activity === "busy" || activity === "idle" ? activity : undefined,
    }
  }
  if ("directory" in value && typeof value.directory === "string" && value.directory && value.directory.length <= 4096)
    return { workspace, directory: value.directory }
}
