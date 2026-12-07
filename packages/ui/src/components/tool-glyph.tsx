import { Icon, type IconProps } from "./icon"

export function toolIconName(tool: string): IconProps["name"] {
  switch (tool) {
    case "read": return "glasses"
    case "list": return "bullet-list"
    case "glob":
    case "grep": return "magnifying-glass-menu"
    case "webfetch":
    case "websearch": return "window-cursor"
    case "task": return "task"
    case "bash": return "console"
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
  return <Icon size="small" name={toolIconName(props.tool)} data-tool-glyph={toolIconName(props.tool)} />
}
