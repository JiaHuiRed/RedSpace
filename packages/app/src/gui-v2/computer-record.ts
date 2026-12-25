import { validComputerRegion, type ComputerRecord } from "@redcode-ai/core/computer-use"
import { toolAttachmentReference } from "@redcode-ai/core/util/tool-attachment"
import type { ToolPart } from "@redcode-ai/sdk/v2/client"
import type { SessionFeedRow } from "./session-feed"
import { guiV2Locale } from "./strings"

function label(zh: string, en: string) {
  return guiV2Locale === "zh" ? zh : en
}

export const screenLabels = {
  show: label("查看截图", "View screenshots"),
  hide: label("收起截图", "Hide screenshots"),
  before: label("操作前", "Before"),
  after: label("操作后", "After"),
  observed: label("窗口截图", "Window screenshot"),
  missing: label("截图不可用", "Screenshot unavailable"),
  privacy: label("截图可能包含敏感内容。", "Screenshots may show sensitive content."),
}

const actions = {
  observe: label("查看窗口", "Observe window"),
  click: label("单击", "Click"),
  scroll: label("滚动", "Scroll"),
  type: label("输入文字", "Type text"),
  key: label("按键", "Press key"),
} satisfies Record<ComputerRecord["action"], string>
const clicks = {
  single: actions.click,
  double: label("双击", "Double-click"),
  right: label("右键单击", "Right-click"),
  invoke: label("调用控件", "Invoke control"),
} satisfies Record<NonNullable<ComputerRecord["variant"]>, string>
const selections = {
  "Ctrl+A": label("全选", "Select all"),
  "Shift+ArrowLeft": label("向左扩选", "Extend selection left"),
  "Shift+ArrowRight": label("向右扩选", "Extend selection right"),
}
const approvals = {
  auto: label("自动允许", "Automatically allowed"),
  approved: label("用户已确认", "Approved by user"),
  denied: label("用户已拒绝", "Denied by user"),
  none: label("未审批", "No approval recorded"),
} satisfies Record<ComputerRecord["approval"], string>
const outcomes = {
  observed: label("已截图", "Screenshot captured"),
  changed: label("画面有变化，效果待核对", "Screen changed, effect unconfirmed"),
  unchanged: label("未检测到变化", "No change detected"),
  verified: label("已验证控件变化", "Control change verified"),
  boundary: label("已到滚动边界", "Scroll limit reached"),
  uncertain: label("结果不明", "Result unknown"),
  blocked: label("操作已阻止", "Action blocked"),
  cancelled: label("操作已中止", "Action interrupted"),
} satisfies Record<ComputerRecord["outcome"], string>
const reasons = {
  focus_pending: label("焦点尚未就绪，需重新观察", "Focus not ready. Observe again."),
  protected: label("无法确认安全的目标或焦点", "Could not verify a safe target or focus"),
  denied: label("用户未允许本次操作", "The user declined this action"),
  target_changed: label("目标已改变", "The target changed"),
  expired: label("截图已过期", "The screenshot expired"),
  interrupted: label("操作被打断，请核对窗口", "Interrupted. Check the window."),
  no_effect: label("未能验证操作效果", "Could not verify the effect"),
  unstable: label("画面仍在变化", "The screen was still changing"),
  edge: label("无法继续向该方向滚动", "Cannot scroll farther in this direction"),
  unverified: label("请核对窗口中的结果", "Check the result in the window"),
  duplicate: label("已阻止重复操作", "Repeated action prevented"),
  capture_failed: label("无法获取有效截图", "Could not capture a valid screenshot"),
  unsupported: label("目标不支持此操作", "The target does not support this action"),
  budget: label("截图或操作额度不足", "Insufficient screenshot or action budget"),
  cleanup: label("驱动清理未确认，需重新授权", "Driver cleanup unconfirmed. Authorize again."),
  busy: label("已有操作正在执行", "Another action was in progress"),
  stale: label("需要新的整窗截图", "A new full-window screenshot is needed"),
} satisfies Record<NonNullable<ComputerRecord["reason"]>, string>
const modes = { plan: "Plan", redmind: "RedMind", auto: "Auto" }
const keys = new Set([
  "Enter",
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
])
const roles = {
  Edit: label("输入框", "Text field"),
  ComboBox: label("组合框", "Combo box"),
  Spinner: label("数值调节框", "Spinner"),
  Document: label("文档", "Document"),
  Tab: label("标签栏", "Tab bar"),
  TabItem: label("标签页", "Tab"),
  Button: label("按钮", "Button"),
  SplitButton: label("拆分按钮", "Split button"),
  Hyperlink: label("链接", "Link"),
  MenuBar: label("菜单栏", "Menu bar"),
  Menu: label("菜单", "Menu"),
  MenuItem: label("菜单项", "Menu item"),
  CheckBox: label("复选框", "Checkbox"),
  RadioButton: label("单选按钮", "Radio button"),
  List: label("列表", "List"),
  ListItem: label("列表项", "List item"),
  Tree: label("树形列表", "Tree"),
  TreeItem: label("树形列表项", "Tree item"),
  Group: label("分组", "Group"),
  ToolBar: label("工具栏", "Toolbar"),
  Pane: label("面板", "Pane"),
}

function lookup(map: Record<string, string>, key: unknown) {
  if (typeof key === "string" && Object.hasOwn(map, key)) return map[key]
}

function recordOf(part: ToolPart) {
  const { state } = part
  if (state.status !== "completed" && state.status !== "error") return
  const value = state.metadata?.computer as ComputerRecord | undefined
  if (
    value?.version === 1 &&
    typeof value.action === "string" &&
    part.tool.toLowerCase() === "computer_" + value.action &&
    lookup(actions, value.action)
  )
    return value
}

function count(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
}

// Never use raw tool input, title, platform errors or output for desktop history.
// This also applies while arguments are streaming and to pre-record tool calls.
export function computerDetail(part: ToolPart) {
  const tool = part.tool.toLowerCase()
  if (!tool.startsWith("computer_")) return
  const action = tool.slice("computer_".length)
  const name = lookup(actions, action)
  if (!name) return
  const record = recordOf(part)
  const { state } = part
  const done = state.status === "completed" || state.status === "error"
  const elapsed = record?.elapsedMs ?? (done ? state.time.end - state.time.start : undefined)
  const point = record?.point
  const max = record?.space === "pixel" ? 1919 : 999
  const steps = action === "type" && Array.isArray(record?.steps) ? record.steps.slice(0, 3) : []
  const aimed = action === "click" || action === "scroll" || steps[0]?.action === "click"
  const target = aimed && count(point?.x, max) && count(point?.y, max) ? point : undefined
  function marker() {
    if (!target || record?.space !== "pixel") return target
    const size = record.imageSize
    if (
      !size ||
      !count(size.width, 1920) ||
      !count(size.height, 1920) ||
      target.x >= size.width ||
      target.y >= size.height
    )
      return
    return { x: (999 * (target.x + 0.5)) / size.width, y: (999 * (target.y + 0.5)) / size.height }
  }
  const click = action === "click" ? lookup(clicks, record?.variant) : undefined
  const selection = action === "key" ? lookup(selections, record?.key) : undefined
  const detail = [
    action === "type" && record?.replace === true
      ? label("替换全部内容", "Replace entire field")
      : (click ?? selection ?? name),
  ]
  // Treat persisted steps like other untrusted history. Never render raw keys, descriptions or tool input.
  const trail = steps.flatMap((step) => {
    const name = step?.action === "key" ? "Enter" : lookup(actions, step?.action)
    const status = lookup(outcomes, step?.outcome)
    if (!name || !status) return []
    const sent = step.dispatch === "not_sent" ? label("未派发", "Not sent") : status
    return [name + " (" + sent + ")"]
  })
  if (trail.length) detail[0] = trail.join(" → ")
  if (action === "observe" && count(record?.controls)) {
    const n = record.controls
    detail.push(label(`${n} 个控件`, `${n} ${n === 1 ? "control" : "controls"}`))
  }
  if (action === "click" && count(record?.element) && record.element > 0)
    detail.push(label(`控件 #${record.element}`, `Control #${record.element}`))
  if (action === "type") {
    const n = record?.textLength ?? state.input?.textLength
    detail.push(
      count(n, 256)
        ? label(`${n} 个字符，已隐藏`, `${n} ${n === 1 ? "character" : "characters"} hidden`)
        : label("内容已隐藏", "Text hidden"),
    )
  }
  if (action === "key" && record?.key && (selection || keys.has(record.key))) detail.push(record.key)
  if (action === "scroll" && record?.delta && [-2, -1, 1, 2].includes(record.delta))
    detail.push((record.delta > 0 ? "↓ " : "↑ ") + Math.abs(record.delta))
  if (target) detail.push(`(${target.x}, ${target.y})` + (record?.space === "pixel" ? " px" : " / 999"))
  if (record?.dispatch === "not_sent") detail.push(label("未派发", "Not sent"))
  if (record?.dispatch === "unconfirmed") detail.push(label("效果未确认", "Effect unconfirmed"))
  if (record?.capture === "wgc") detail.push("WGC")
  if (record?.capture === "print") detail.push("PrintWindow")
  if (action === "observe" && validComputerRegion(record?.region)) {
    const r = record.region
    detail.push(label("只读区域", "Read-only region"), `(${r.x}, ${r.y}) · ${r.width} × ${r.height} / 1000`)
  }
  const role = lookup(roles, record?.role)
  if (role) detail.push(role)
  const outcome =
    action === "observe" && record?.outcome === "observed" && record.bytes === 0 && record.samples === 0
      ? label("本次未生成新截图", "No new screenshot")
      : (lookup(outcomes, record?.outcome) ?? (done ? label("无验证记录", "No verification record") : undefined))
  const facts = [
    lookup(modes, record?.mode),
    lookup(approvals, record?.approval),
    count(elapsed) && `${elapsed} ms`,
    count(record?.samples) &&
      label(`采样 ${record.samples} 次`, `${record.samples} ${record.samples === 1 ? "sample" : "samples"}`),
    count(record?.bytes) && `${(record.bytes / 1024).toFixed(1)} KiB Base64`,
  ]
  return {
    title: detail.join(" · "),
    outcome,
    facts: facts.filter(Boolean).join(" · "),
    reason: lookup(reasons, record?.reason),
    target: marker(),
    observe: action === "observe",
    beforeID: record?.beforeID,
    done,
  }
}

// Search the loaded session window only, including earlier tools in the same message.
// Do not substitute the nearest screenshot when the matching observation was paged out.
export function previousComputerPart(rows: readonly SessionFeedRow[], part: ToolPart, beforeID?: string) {
  if (!beforeID || typeof beforeID !== "string") return
  const current = rows.findIndex(({ info }) => info.id === part.messageID && info.sessionID === part.sessionID)
  for (let row = current; row >= 0; row--) {
    const { info, parts } = rows[row]!
    if (info.sessionID !== part.sessionID || info.role !== "assistant") continue
    const end = row === current ? parts.findIndex((item) => item.id === part.id) : parts.length
    if (end < 0) return
    for (let i = end - 1; i >= 0; i--) {
      const prior = parts[i]!
      if (prior.type !== "tool" || prior.sessionID !== part.sessionID || prior.messageID !== info.id) continue
      if (recordOf(prior)?.afterID === beforeID) return prior
    }
  }
}

export function computerFrame(part?: ToolPart) {
  if (part?.state.status !== "completed") return
  const file = part.state.attachments?.[0]
  if (file?.metadata?.trust === "untrusted" || !file?.mime?.startsWith("image/")) return
  if (file.url === toolAttachmentReference(0)) return file
  // A live SSE update can precede the reference-only session snapshot. Resolve it
  // through the same thumbnail API without copying its payload into the DOM.
  if (file.url?.startsWith("data:image/")) return { ...file, url: toolAttachmentReference(0) }
}
