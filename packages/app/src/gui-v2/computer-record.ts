import { validComputerRegion, type ComputerRecord } from "@redcode-ai/core/computer-use"
import { toolAttachmentReference } from "@redcode-ai/core/util/tool-attachment"
import type { ToolPart } from "@redcode-ai/sdk/v2/client"
import type { SessionFeedRow } from "./session-feed"
import { guiV2Locale } from "./strings"

function label(zh: string, en: string, ja: string) {
  return { zh, en, ja }[guiV2Locale]
}

export const screenLabels = {
  show: label("查看截图", "View screenshots", "画像を表示"),
  hide: label("收起截图", "Hide screenshots", "画像を閉じる"),
  before: label("操作前", "Before", "操作前"),
  after: label("操作后", "After", "操作後"),
  observed: label("窗口截图", "Window screenshot", "ウィンドウの画像"),
  missing: label("截图不可用", "Screenshot unavailable", "画像は利用できません"),
  privacy: label(
    "截图可能包含敏感内容。",
    "Screenshots may show sensitive content.",
    "画像に機密情報が含まれる場合があります。",
  ),
}

const actions = {
  observe: label("查看窗口", "Observe window", "ウィンドウを確認"),
  click: label("单击", "Click", "クリック"),
  scroll: label("滚动", "Scroll", "スクロール"),
  type: label("输入文字", "Type text", "テキスト入力"),
  key: label("按键", "Press key", "キー操作"),
} satisfies Record<ComputerRecord["action"], string>
const approvals = {
  auto: label("自动允许", "Automatically allowed", "自動許可"),
  approved: label("用户已确认", "Approved by user", "ユーザーが許可"),
  denied: label("用户已拒绝", "Denied by user", "ユーザーが拒否"),
  none: label("未审批", "No approval recorded", "承認記録なし"),
} satisfies Record<ComputerRecord["approval"], string>
const outcomes = {
  observed: label("已截图", "Screenshot captured", "画像を取得"),
  changed: label("画面有变化，效果待核对", "Screen changed, effect unconfirmed", "画面の変化あり、効果は未確認"),
  unchanged: label("未检测到变化", "No change detected", "変化なし"),
  verified: label("已验证控件变化", "Control change verified", "コントロールの変化を確認"),
  boundary: label("已到滚动边界", "Scroll limit reached", "スクロールの端に到達"),
  uncertain: label("结果不明", "Result unknown", "結果不明"),
  blocked: label("操作已阻止", "Action blocked", "操作をブロック"),
  cancelled: label("操作已中止", "Action interrupted", "操作を中断"),
} satisfies Record<ComputerRecord["outcome"], string>
const reasons = {
  protected: label(
    "无法确认安全的目标或焦点",
    "Could not verify a safe target or focus",
    "安全な対象またはフォーカスを確認できません",
  ),
  denied: label("用户未允许本次操作", "The user declined this action", "ユーザーがこの操作を拒否しました"),
  target_changed: label("目标已改变", "The target changed", "対象が変わりました"),
  expired: label("截图已过期", "The screenshot expired", "画像の有効期限が切れました"),
  interrupted: label(
    "操作被打断，请核对窗口",
    "Interrupted. Check the window.",
    "中断しました。ウィンドウを確認してください",
  ),
  no_effect: label("未能验证操作效果", "Could not verify the effect", "操作の効果を確認できません"),
  unstable: label("画面仍在变化", "The screen was still changing", "画面が変化し続けています"),
  edge: label(
    "无法继续向该方向滚动",
    "Cannot scroll farther in this direction",
    "この方向にはこれ以上スクロールできません",
  ),
  unverified: label("请核对窗口中的结果", "Check the result in the window", "ウィンドウで結果を確認してください"),
  duplicate: label("已阻止重复操作", "Repeated action prevented", "重複操作を防ぎました"),
  capture_failed: label("无法获取有效截图", "Could not capture a valid screenshot", "有効な画像を取得できません"),
  unsupported: label("目标不支持此操作", "The target does not support this action", "対象はこの操作に対応していません"),
  budget: label("已用完截图额度", "Screenshot budget exhausted", "画像の上限に達しました"),
  busy: label("已有操作正在执行", "Another action was in progress", "別の操作を実行中です"),
  stale: label("需要新的整窗截图", "A new full-window screenshot is needed", "ウィンドウ全体の新しい画像が必要です"),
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
  Edit: label("输入框", "Text field", "入力欄"),
  Document: label("文档", "Document", "ドキュメント"),
  TabItem: label("标签页", "Tab", "タブ"),
  Button: label("按钮", "Button", "ボタン"),
  Hyperlink: label("链接", "Link", "リンク"),
  MenuItem: label("菜单项", "Menu item", "メニュー項目"),
  CheckBox: label("复选框", "Checkbox", "チェックボックス"),
  RadioButton: label("单选按钮", "Radio button", "ラジオボタン"),
  List: label("列表", "List", "リスト"),
  Pane: label("面板", "Pane", "パネル"),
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
  const target =
    (action === "click" || action === "scroll") && count(point?.x, 999) && count(point?.y, 999) ? point : undefined
  const detail = [name]
  if (action === "type") {
    const n = record?.textLength ?? state.input?.textLength
    detail.push(
      count(n, 256)
        ? label(`${n} 个字符，已隐藏`, `${n} ${n === 1 ? "character" : "characters"} hidden`, `${n} 文字を非表示`)
        : label("内容已隐藏", "Text hidden", "内容を非表示"),
    )
  }
  if (action === "key" && record?.key && keys.has(record.key)) detail.push(record.key)
  if (action === "scroll" && record?.delta && [-2, -1, 1, 2].includes(record.delta))
    detail.push((record.delta > 0 ? "↓ " : "↑ ") + Math.abs(record.delta))
  if (target) detail.push(`(${target.x}, ${target.y}) / 999`)
  if (action === "observe" && validComputerRegion(record?.region)) {
    const r = record.region
    detail.push(
      label("只读区域", "Read-only region", "読み取り専用領域"),
      `(${r.x}, ${r.y}) · ${r.width} × ${r.height} / 1000`,
    )
  }
  const role = lookup(roles, record?.role)
  if (role) detail.push(role)
  const outcome =
    lookup(outcomes, record?.outcome) ??
    (done ? label("无验证记录", "No verification record", "検証記録なし") : undefined)
  const facts = [
    lookup(modes, record?.mode),
    lookup(approvals, record?.approval),
    count(elapsed) && `${elapsed} ms`,
    count(record?.samples) &&
      label(
        `采样 ${record.samples} 次`,
        `${record.samples} ${record.samples === 1 ? "sample" : "samples"}`,
        `サンプル ${record.samples} 回`,
      ),
    count(record?.bytes) && `${(record.bytes / 1024).toFixed(1)} KiB Base64`,
  ]
  return {
    title: detail.join(" · "),
    outcome,
    facts: facts.filter(Boolean).join(" · "),
    reason: lookup(reasons, record?.reason),
    target,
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
