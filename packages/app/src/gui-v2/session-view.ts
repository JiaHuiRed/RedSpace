import { pathKey } from "@/utils/path-key"

// 会话视图状态：离开视图后仍要找回的轻量工作位置。只在窗口内存里按 server + 目录 + 会话
// 留一份，阅读器卸载不丢、回来时恢复；不保存消息正文，不跨应用重启（审计 F02）。

export type SessionViewState = {
  // true：跟随尾部；false：用户在上翻读历史，流式增长不把人拉回底部。
  follow: boolean
  // 第一个可见行的身份，以及它在视口里的偏移（可为负）。恢复时把这一行放回同一偏移，
  // 而不是保存 scrollTop：宽度、字号或上方内容变了也能落到同一行附近。
  anchor?: { id: string; offset: number }
  // 只记编辑位置。草稿由独立存储恢复，同长度改稿也要丢弃旧选区。
  selection?: {
    length: number
    checksum: string
    start: number
    end: number
    direction: HTMLTextAreaElement["selectionDirection"]
    top: number
    focus?: boolean
  }
  // 用户显式展开（true）或收起（false）的 part；没有记录的 part 沿用组件默认值。
  expanded: Map<string, boolean>
}

// 窗口内最多记住这些会话；超出丢最久未访问的。展开记录每会话有上限，不随工具数无限增长。
const VIEW_LIMIT = 24
const EXPANDED_LIMIT = 200

const views = new Map<string, SessionViewState>()

const viewKey = (serverKey: string, directory: string, sessionID: string) =>
  JSON.stringify([serverKey, pathKey(directory), sessionID])

/** 取得（或建立）这个会话的视图状态；访问即刷新近况。 */
export function sessionView(serverKey: string, directory: string, sessionID: string): SessionViewState {
  const key = viewKey(serverKey, directory, sessionID)
  const existing = views.get(key)
  if (existing) {
    views.delete(key)
    views.set(key, existing)
    return existing
  }
  if (views.size >= VIEW_LIMIT) views.delete(views.keys().next().value!)
  const created: SessionViewState = { follow: true, expanded: new Map() }
  views.set(key, created)
  return created
}

export function setPartExpanded(view: SessionViewState, partID: string, open: boolean) {
  view.expanded.delete(partID)
  view.expanded.set(partID, open)
  if (view.expanded.size > EXPANDED_LIMIT) view.expanded.delete(view.expanded.keys().next().value!)
}

/** 同进程的多个窗口实例（测试）之间清空记忆；产品代码不调用。 */
export function clearSessionViews() {
  views.clear()
}
