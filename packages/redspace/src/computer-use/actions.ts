import type { ComputerMode, ComputerRegion } from "@redcode-ai/core/computer-use"
import type { WindowElement } from "./driver"
import type { ControlEvidence } from "./window-watch"
import type { NativeAction } from "./native-input"

export const clickVariants = ["single", "double", "right", "invoke"] as const
export type ClickVariant = (typeof clickVariants)[number]
const selectionKeys = ["Ctrl+A", "Shift+ArrowLeft", "Shift+ArrowRight"] as const
export function isSelectionKey(key: string) {
  return selectionKeys.some((k) => k === key)
}

export const nativeKeys = [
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
  ...selectionKeys,
] as const
export function validNativeText(text: string) {
  return (
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= 256 &&
    !/[\uD800-\uDFFF]/.test(text) &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)
  )
}
export function invokable(role: string) {
  return role === "Button" || role === "Hyperlink" || role === "MenuItem"
}

type Coordinates = { x: number; y: number; space?: "pixel" | "normalized" }
export type FocusTarget = Coordinates | { element: number }
export type Request = { observationID: string; purpose: string } & (
  | ({ kind: "click"; variant?: ClickVariant } & (Coordinates | { element: number }))
  | ({ kind: "scroll"; delta: number } & Coordinates)
  | {
      kind: "type"
      text: string
      replace?: boolean
      focus?: FocusTarget
      enter?: boolean
      resultRegion?: ComputerRegion
      readyControl?: number
    }
  | { kind: "key"; key: string }
)

function numberedTarget(req: { element: number }, controls?: WindowElement[]) {
  if ("x" in req || "y" in req || "space" in req || !Number.isInteger(req.element) || req.element < 1)
    throw new Error("Invalid element target")
  const control = controls?.[req.element - 1]
  if (!control?.enabled) throw new Error("Element unavailable in this observation")
  return control
}

export function resolveAction(
  req: Request,
  frame: { width: number; height: number; controls?: WindowElement[] },
): NativeAction {
  if (!req.purpose.trim() || req.purpose.length > 160) throw new Error("Invalid desktop action purpose")
  switch (req.kind) {
    case "type":
      if (!validNativeText(req.text))
        throw new Error("Expected 1-256 single-line characters without control codes or surrogate pairs")
      if (req.replace !== undefined && typeof req.replace !== "boolean") throw new Error("Invalid edit mode")
      return { kind: "type", text: req.text, ...(req.replace && { replace: true }) }
    case "key":
      if (!nativeKeys.some((key) => key === req.key)) throw new Error("Unsupported desktop key")
      return { kind: "key", key: req.key }
    case "scroll":
    case "click": {
      if (req.kind === "click" && req.variant !== undefined && !clickVariants.includes(req.variant))
        throw new Error("Invalid click variant")
      if (req.kind === "scroll" && ("element" in req || "variant" in req)) throw new Error("Invalid scroll target")
      const target = "element" in req ? numberedTarget(req, frame.controls) : req
      if (req.kind === "click" && req.variant === "invoke" && (!("role" in target) || !invokable(target.role)))
        throw new Error("Invoke requires an enabled numbered button, hyperlink or menu item")
      const { width, height } = frame
      const space = "space" in req ? req.space : undefined
      const pixels = space === "pixel"
      if (
        (space !== undefined && !pixels && space !== "normalized") ||
        ![target.x, target.y].every((n) => Number.isInteger(n) && n >= 0) ||
        target.x >= (pixels ? width : 1000) ||
        target.y >= (pixels ? height : 1000)
      )
        throw new Error("Invalid screenshot coordinates")
      const point = {
        x: pixels ? target.x : Math.round((target.x * (width - 1)) / 999),
        y: pixels ? target.y : Math.round((target.y * (height - 1)) / 999),
        width,
        height,
      }
      if (req.kind === "click")
        return req.variant && req.variant !== "single"
          ? { kind: "click", ...point, variant: req.variant }
          : { kind: "click", ...point }
      if (![-2, -1, 1, 2].includes(req.delta)) throw new Error("Invalid scroll amount")
      return { kind: "scroll", ...point, delta: req.delta }
    }
    default:
      throw new Error("Unsupported desktop action")
  }
}

// Build a closed set of operations. Resolve every step before the first
// approval, so an invalid line/target cannot leave a partially executed click.
export function resolveSteps(request: Request, frame: Parameters<typeof resolveAction>[1]) {
  function step(req: Request) {
    const action = resolveAction(req, frame)
    const element = "element" in req ? frame.controls?.[req.element - 1] : undefined
    return { action, element, request: req }
  }
  if (request.kind !== "type") return [step(request)]
  const { focus, enter, replace, observationID, purpose, text } = request
  if (enter !== undefined && typeof enter !== "boolean") throw new Error("Invalid submission")
  if (replace && (focus !== undefined || enter)) throw new Error("Replacement must be a single action")
  const line = step({ kind: "type", observationID, purpose, replace, text })
  const steps = [line]
  if (focus !== undefined) {
    if (
      !focus ||
      typeof focus !== "object" ||
      Object.keys(focus).some((key) => !["x", "y", "space", "element"].includes(key))
    )
      throw new Error("Invalid focus target")
    const point = step({ ...focus, kind: "click", observationID, purpose })
    if (point.element && point.element.role !== "Edit") throw new Error("Expected an Edit element")
    steps.unshift(point)
  }
  if (enter) {
    const submit = step({ kind: "key", key: "Enter", observationID, purpose })
    if (line.action.kind !== "type" || submit.action.kind !== "key") throw new Error("Invalid input sequence")
    line.action.guardEnter = true
    submit.action.guardEnter = true
    steps.push(submit)
  }
  return steps
}

export type EditIdentity = Pick<ControlEvidence, "id" | "name">
export function safeEdit(control?: ControlEvidence): control is ControlEvidence & { role: "Edit" } {
  return !!control?.id && control.role === "Edit" && control.enabled && !control.password
}
export function matchesEdit(field: EditIdentity, control?: ControlEvidence) {
  return safeEdit(control) && field.id === control.id && field.name === control.name
}

// Only positive, bounded UI Automation evidence can relax approval. A model's
// description can force a question, never establish the identity of a control.
const sensitive =
  /删除|移除|清空|清除|重置|覆盖|撤销|购买|支付|付款|下单|转账|交易|订阅|续费|发送|分享|发布|发表|上传|提交|确认|同意|授权|登录|密码|密钥|凭证|验证码|注销|退出|安装|执行|运行|delete|remove|erase|reset|overwrite|buy|order|pay|purchase|checkout|transfer|subscribe|send|share|publish|post\b|upload|submit|confirm|approve|consent|sign[ -]?in|log[ -]?in|password|secret|token|install|execute/i
const navigation =
  /^(?:返回|后退|前进|上一页|下一页|首页|末页|目录|概览|预览|搜索|设置|帮助|back|forward|previous page|next page|home|overview|preview|search|settings|help)$/i
const fields = /^(?:搜索|查找|筛选|过滤|文档标题|名称|备注|search|search box|find|filter|document title|name|notes?)$/i
const localSettings =
  /^(?:自动换行|显示行号|深色模式|浅色模式|显示网格|行号|word wrap|show line numbers|dark mode|light mode|show grid|line numbers)$/i

export function approval(
  mode: ComputerMode,
  action: NativeAction,
  evidence: ControlEvidence | undefined,
  purpose: string,
  title: string,
) {
  if (mode === "plan" || evidence?.password || evidence?.enabled === false) return "deny"
  if (action.kind === "click" && action.variant === "invoke")
    return evidence && invokable(evidence.role) ? "ask" : "deny"
  if (action.kind === "type" && action.replace) return evidence?.focused && evidence.role === "Edit" ? "ask" : "deny"
  if (action.kind === "click" && action.variant !== undefined && action.variant !== "single")
    return evidence && clickVariants.includes(action.variant) ? "ask" : "deny"
  if (!evidence) return action.kind === "click" ? "ask" : "deny"
  const { role, focused } = evidence
  if ((action.kind === "type" || action.kind === "key") && !focused) return "deny"
  if (action.kind === "key") {
    if (!nativeKeys.some((key) => key === action.key)) return "deny"
    if (isSelectionKey(action.key)) return role === "Edit" ? "ask" : "deny"
  }
  if (action.kind === "type" && role !== "Edit" && role !== "Document") return "deny"
  if (action.kind === "scroll" && !evidence.scrollID) return "deny"
  const name = evidence.name.normalize("NFKC").trim()
  if ([title, purpose, name].some((value) => sensitive.test(value.normalize("NFKC")))) return "ask"
  // Only an identified edit field can be offered for this turn. Reclassify
  // every operation before looking at a previous answer, including its text.
  const edit = role === "Edit" && evidence.id ? "ask-edit" : "ask"
  switch (action.kind) {
    case "scroll":
      return "allow"
    case "click":
      if (["TabItem", "Button", "Hyperlink", "MenuItem"].includes(role) && navigation.test(name)) return "allow"
      if (mode === "auto" && ["CheckBox", "RadioButton"].includes(role) && localSettings.test(name)) return "allow"
      return edit
    case "type":
      if (sensitive.test(action.text.normalize("NFKC"))) return "ask"
      return mode === "auto" && role === "Edit" && fields.test(name) ? "allow" : edit
    case "key":
      // Enter can activate the window's default button, even while an edit box has focus.
      if (action.key === "Enter") return "ask"
      if (mode === "auto" && ((role === "Edit" && fields.test(name)) || (role === "TabItem" && navigation.test(name))))
        return "allow"
      return ["ArrowLeft", "ArrowRight", "Home", "End"].includes(action.key) ? edit : "ask"
  }
}

export function sameControl(a?: ControlEvidence, b?: ControlEvidence) {
  if (!a || !b) return a === b
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.name === b.name &&
    a.enabled === b.enabled &&
    a.password === b.password &&
    a.focused === b.focused &&
    a.scrollID === b.scrollID &&
    a.scrollPercent === b.scrollPercent &&
    a.checked === b.checked &&
    a.selected === b.selected
  )
}

export function caption(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 256)
}
export function describe(action: NativeAction) {
  switch (action.kind) {
    case "type":
      return (action.replace ? "替换输入框全部内容　" : "输入文字　") + JSON.stringify(action.text)
    case "key":
      if (isSelectionKey(action.key)) return "选择文本　" + action.key
      return "按键　" + action.key
    case "scroll":
      return `向${action.delta > 0 ? "下" : "上"}滚动（${Math.abs(action.delta) === 1 ? "小幅" : "大幅"}）　(${action.x}, ${action.y})`
    case "click": {
      if (action.variant === "invoke") return "调用控件的默认操作（UIA Invoke）"
      const button = action.variant === "right" ? "右键单击" : action.variant === "double" ? "左键双击" : "左键单击"
      return `后台${button}　(${action.x}, ${action.y}) / ${action.width} × ${action.height}`
    }
  }
}
