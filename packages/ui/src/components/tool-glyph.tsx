import { Show } from "solid-js"
import { SealIcon } from "./seal-icon"
import { Icon, type IconProps } from "./icon"

export function toolIconName(tool: string): IconProps["name"] {
  switch (tool) {
    case "read": return "glasses"
    case "list": return "bullet-list"
    case "glob":
    case "grep": return "magnifying-glass-menu"
    case "computer_status":
    case "computer_observe":
    case "computer_click":
    case "computer_scroll":
    case "computer_type":
    case "computer_key":
    case "webfetch":
    case "websearch": return "window-cursor"
    case "task": return "task"
    case "bash": return "console"
    case "multiedit":
    case "edit":
    case "write":
    case "apply_patch": return "code-lines"
    case "todowrite": return "checklist"
    case "question": return "bubble-5"
    case "skill": return "brain"
    default: return "mcp"
  }
}

export function ToolGlyph(props: { tool: string }) {
  const name = () => toolIconName(props.tool)
  return (
    <Show when={props.tool === "bash"} fallback={<Icon size="small" name={name()} data-tool-glyph={name()} />}>
      <SealIcon aria-hidden="true" data-tool-glyph="seal" />
    </Show>
  )
}
