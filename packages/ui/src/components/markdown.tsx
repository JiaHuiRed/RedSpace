import { useMarked } from "../context/marked"
import { useI18n } from "../context/i18n"
import { copyText } from "../utils/clipboard"
import DOMPurify from "dompurify"
import morphdom from "morphdom"
import { checksum } from "@redcode-ai/core/util/encode"
import { ComponentProps, createEffect, createResource, createSignal, onCleanup, splitProps } from "solid-js"
import { isServer } from "solid-js/web"
import { blockChecksum, createMarkdownStream } from "./markdown-stream"

type Entry = {
  hash: string
  html: string
}

// 260907 ZCode 块缓存上限从「条数 200」改为「字节预算 8MB」：30KB 一条的长回答就有
// 8+ 个块，几百条消息的长会话滚动时 200 条上限会互相挤掉（virtua 反复挂载/卸载行），
// 挤掉 = 重跑 parse+sanitize（shiki 已迁 worker，但前两样仍在主线程）。字节预算下
// 4KB 级块能缓存数千条而内存有界（8MB 字符串对桌面端无感），命中率不再随会话长度
// 劣化。逐出仍按 LRU（Map 插入序），单条超预算的巨块不会被自己挤出（size > 1 守卫）。
const MAX_CACHE_BYTES = 8 * 1024 * 1024
const cache = new Map<string, Entry>()
const pendingBlocks: string[] = []
let cacheBytes = 0

if (typeof window !== "undefined" && DOMPurify.isSupported) {
  DOMPurify.addHook("afterSanitizeAttributes", (node: Element) => {
    if (!(node instanceof HTMLAnchorElement)) return
    if (node.target !== "_blank") return

    const rel = node.getAttribute("rel") ?? ""
    const set = new Set(rel.split(/\s+/).filter(Boolean))
    set.add("noopener")
    set.add("noreferrer")
    node.setAttribute("rel", Array.from(set).join(" "))
  })
}

const config = {
  USE_PROFILES: { html: true, mathMl: true },
  SANITIZE_NAMED_PROPS: true,
  FORBID_TAGS: ["style"],
  FORBID_CONTENTS: ["style", "script"],
  ADD_TAGS: ["svg", "path"],
  ADD_ATTR: ["d", "viewBox", "preserveAspectRatio", "xmlns", "target"],
}

const iconPaths = {
  copy: '<path d="M6.2513 6.24935V2.91602H17.0846V13.7493H13.7513M13.7513 6.24935V17.0827H2.91797V6.24935H13.7513Z" stroke="currentColor" stroke-linecap="round"/>',
  check: '<path d="M5 11.9657L8.37838 14.7529L15 5.83398" stroke="currentColor" stroke-linecap="square"/>',
}

function sanitize(html: string) {
  if (!DOMPurify.isSupported) return ""
  return DOMPurify.sanitize(html, config)
}

function escape(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function fallback(markdown: string) {
  return escape(markdown).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>")
}

type CopyLabels = {
  copy: string
  copied: string
}

const urlPattern = /^https?:\/\/[^\s<>()`"']+$/

function codeUrl(text: string) {
  const href = text.trim().replace(/[),.;!?]+$/, "")
  if (!urlPattern.test(href)) return
  try {
    const url = new URL(href)
    return url.toString()
  } catch {
    return
  }
}

function createIcon(path: string, slot: string) {
  const icon = document.createElement("div")
  icon.setAttribute("data-component", "icon")
  icon.setAttribute("data-size", "small")
  icon.setAttribute("data-slot", slot)
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("data-slot", "icon-svg")
  svg.setAttribute("fill", "none")
  svg.setAttribute("viewBox", "0 0 20 20")
  svg.setAttribute("aria-hidden", "true")
  svg.innerHTML = path
  icon.appendChild(svg)
  return icon
}

function createCopyButton(labels: CopyLabels) {
  const button = document.createElement("button")
  button.type = "button"
  button.setAttribute("data-component", "icon-button")
  button.setAttribute("data-variant", "secondary")
  button.setAttribute("data-size", "small")
  button.setAttribute("data-slot", "markdown-copy-button")
  button.setAttribute("aria-label", labels.copy)
  button.setAttribute("data-tooltip", labels.copy)
  button.appendChild(createIcon(iconPaths.copy, "copy-icon"))
  button.appendChild(createIcon(iconPaths.check, "check-icon"))
  return button
}

function setCopyState(button: HTMLButtonElement, labels: CopyLabels, copied: boolean) {
  if (copied) {
    button.setAttribute("data-copied", "true")
    button.setAttribute("aria-label", labels.copied)
    button.setAttribute("data-tooltip", labels.copied)
    return
  }
  button.removeAttribute("data-copied")
  button.setAttribute("aria-label", labels.copy)
  button.setAttribute("data-tooltip", labels.copy)
}

function ensureCodeWrapper(block: HTMLPreElement, labels: CopyLabels) {
  const parent = block.parentElement
  if (!parent) return
  const wrapped = parent.getAttribute("data-component") === "markdown-code"
  if (!wrapped) {
    const wrapper = document.createElement("div")
    wrapper.setAttribute("data-component", "markdown-code")
    parent.replaceChild(wrapper, block)
    wrapper.appendChild(block)
    wrapper.appendChild(createCopyButton(labels))
    return
  }

  const buttons = Array.from(parent.querySelectorAll('[data-slot="markdown-copy-button"]')).filter(
    (el): el is HTMLButtonElement => el instanceof HTMLButtonElement,
  )

  if (buttons.length === 0) {
    parent.appendChild(createCopyButton(labels))
    return
  }

  for (const button of buttons.slice(1)) {
    button.remove()
  }
}

function markCodeLinks(root: HTMLDivElement) {
  const codeNodes = Array.from(root.querySelectorAll(":not(pre) > code"))
  for (const code of codeNodes) {
    const href = codeUrl(code.textContent ?? "")
    const parentLink =
      code.parentElement instanceof HTMLAnchorElement && code.parentElement.classList.contains("external-link")
        ? code.parentElement
        : null

    if (!href) {
      if (parentLink) parentLink.replaceWith(code)
      continue
    }

    if (parentLink) {
      parentLink.href = href
      continue
    }

    const link = document.createElement("a")
    link.href = href
    link.className = "external-link"
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    code.parentNode?.replaceChild(link, code)
    link.appendChild(code)
  }
}

function decorate(root: HTMLDivElement, labels: CopyLabels) {
  const blocks = Array.from(root.querySelectorAll("pre"))
  for (const block of blocks) {
    ensureCodeWrapper(block, labels)
  }
  markCodeLinks(root)
}

function setupCodeCopy(root: HTMLDivElement, getLabels: () => CopyLabels) {
  const timeouts = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>()

  const updateLabel = (button: HTMLButtonElement) => {
    const labels = getLabels()
    const copied = button.getAttribute("data-copied") === "true"
    setCopyState(button, labels, copied)
  }

  const handleClick = async (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return

    const button = target.closest('[data-slot="markdown-copy-button"]')
    if (!(button instanceof HTMLButtonElement)) return
    const code = button.closest('[data-component="markdown-code"]')?.querySelector("code")
    const content = code?.textContent ?? ""
    if (!content) return
    // 260909 Red copyText 带 execCommand 兜底：局域网 HTTP 下 navigator.clipboard 为
    // undefined，旧实现直接 return——手机上点复制毫无反应也毫无提示
    if (!(await copyText(content))) return
    const labels = getLabels()
    setCopyState(button, labels, true)
    const existing = timeouts.get(button)
    if (existing) clearTimeout(existing)
    const timeout = setTimeout(() => setCopyState(button, labels, false), 2000)
    timeouts.set(button, timeout)
  }

  const buttons = Array.from(root.querySelectorAll('[data-slot="markdown-copy-button"]'))
  for (const button of buttons) {
    if (button instanceof HTMLButtonElement) updateLabel(button)
  }

  root.addEventListener("click", handleClick)

  return () => {
    root.removeEventListener("click", handleClick)
    for (const timeout of timeouts.values()) {
      clearTimeout(timeout)
    }
  }
}

function touch(key: string, value: Entry) {
  const prev = cache.get(key)
  cache.delete(key)
  cache.set(key, value)
  cacheBytes += value.html.length - (prev ? prev.html.length : 0)

  while (cacheBytes > MAX_CACHE_BYTES && cache.size > 1) {
    const first = cache.keys().next().value
    if (!first) break
    const evicted = cache.get(first)
    cache.delete(first)
    if (evicted) cacheBytes -= evicted.html.length
  }
}

type SavedSelection = { text: string; backward: boolean }

// 261205 Red 完成态把多个 live 块收成单个 full 块；被收起块里的选区不能随节点删除一起丢。
// 只在选区确实落在本组件内时保存；恢复只按“唯一相同可见文本”对齐，出现多个候选就不动，
// 宁可不恢复也不把选区映射到别的文本。
function saveSelection(container: HTMLElement): SavedSelection | undefined {
  // Reading the document selection can force layout between successive message mounts.
  if (!container.hasChildNodes()) return
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
  const anchor = selection.anchorNode
  const focus = selection.focusNode
  if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) return
  const text = selection.toString()
  if (!text) return
  const backward =
    anchor === focus
      ? selection.anchorOffset > selection.focusOffset
      : (anchor.compareDocumentPosition(focus) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
  return { text, backward }
}

function locateText(container: HTMLElement, text: string) {
  const full = container.textContent ?? ""
  const start = full.indexOf(text)
  if (start < 0) return
  if (full.indexOf(text, start + 1) >= 0) return
  const end = start + text.length
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let offset = 0
  let startNode: Text | undefined
  let startOffset = 0
  let endNode: Text | undefined
  let endOffset = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (!(node instanceof Text)) continue
    const next = offset + node.data.length
    if (!startNode && start < next) {
      startNode = node
      startOffset = start - offset
    }
    if (startNode && end <= next) {
      endNode = node
      endOffset = end - offset
      break
    }
    offset = next
  }
  if (!startNode || !endNode) return
  return { startNode, startOffset, endNode, endOffset }
}

function restoreSelection(container: HTMLElement, saved: SavedSelection) {
  const current = window.getSelection()
  // 已有非空选区就交给当前状态（更新保留了它，或用户/浏览器已经做了新选择），不夺回。
  if (current && current.rangeCount > 0 && !current.isCollapsed) return
  const location = locateText(container, saved.text)
  if (!location) return
  const selection = window.getSelection()
  if (!selection) return
  if (saved.backward)
    selection.setBaseAndExtent(location.endNode, location.endOffset, location.startNode, location.startOffset)
  else selection.setBaseAndExtent(location.startNode, location.startOffset, location.endNode, location.endOffset)
}

export function Markdown(
  props: ComponentProps<"div"> & {
    text: string
    cacheKey?: string
    streaming?: boolean
    class?: string
    classList?: Record<string, boolean>
  },
) {
  const [local, others] = splitProps(props, ["text", "cacheKey", "streaming", "class", "classList"])
  const marked = useMarked()
  const i18n = useI18n()
  const [root, setRoot] = createSignal<HTMLDivElement>()
  const streamMarkdown = createMarkdownStream()
  let initialText = local.text
  let placeholder: string[] | undefined
  const [blocks] = createResource(
    () => ({
      text: local.text,
      key: local.cacheKey,
      streaming: local.streaming ?? false,
    }),
    (src) => {
      if (isServer) return [fallback(src.text)]
      if (!src.text) return [] as string[]

      const chunks = streamMarkdown(src.text, src.streaming, src.key)
      const base = src.key ?? (
        chunks.length === 1 && chunks[0]?.raw === src.text ? blockChecksum(chunks[0]) : checksum(src.text)
      )
      const parsed = chunks.map((block, index) => {
        const hash = blockChecksum(block)
        const blockKey = base ? `${base}:${index}:${block.mode}` : hash
        const key = blockKey && marked.deferMedia ? `defer-media:${marked.workspaceImageLinks ? "workspace:" : ""}${blockKey}` : blockKey

        if (key && hash) {
          const cached = cache.get(key)
          if (cached && cached.hash === hash) {
            touch(key, cached)
            return cached.html
          }
        }

        return Promise.resolve()
          .then(() => marked.parse(block.src, { highlight: !src.streaming }))
          .then((next) => {
            const safe = sanitize(next)
            if (key && hash) touch(key, { hash, html: safe })
            return safe
          })
      })
      // 缓存全命中时同步交给 DOM，避免虚拟行重挂载先构造整篇纯文本、随后再替换一遍。
      if (parsed.every((block) => typeof block === "string")) return parsed
      return Promise.all(parsed).catch(() => [fallback(src.text)] as string[])
    },
    { initialValue: pendingBlocks },
  )

  let copyCleanup: (() => void) | undefined

  // 260907 Red 流式 DOM 也分块：此前每 tick 把全部块的 HTML join 成一个字符串，整篇
  // innerHTML 解析 + 全树 decorate + 全树 morphdom——块缓存只省了 parse/sanitize，DOM
  // 一步仍与全文长度成正比，长回答越写越卡。现在每个块一个 display:contents 子容器
  // （布局与拼接 HTML 完全等价，见 markdown.css），HTML 没变的块（stream() 保证已定型
  // 前缀的 raw 恒定 ⇒ 缓存命中 ⇒ 同一字符串引用）一个字节不动；每 tick 只有正在长的
  // settled 尾段与活跃尾块重跑 innerHTML+morphdom。决策记录：
  // docs/notes/implemented/bug-fix/2026-09-07-markdown-block-dom.md
  const rendered: { el: HTMLDivElement; html: string; force?: boolean }[] = []

  createEffect(() => {
    const container = root()
    if (!container || isServer) return

    const result = blocks.latest ?? pendingBlocks
    // Warm remounts already have parsed HTML. Escape and retain a placeholder only for a cold read.
    const list = local.text ? (result === pendingBlocks ? (placeholder ??= [fallback(initialText)]) : result) : []
    if (result !== pendingBlocks) {
      placeholder = undefined
      initialText = ""
    }
    if (list.length === 0) {
      container.innerHTML = ""
      rendered.length = 0
      return
    }

    const saved = !local.streaming || list.length < rendered.length ? saveSelection(container) : undefined

    const labels = {
      copy: i18n.t("ui.message.copy"),
      copied: i18n.t("ui.message.copied"),
    }

    while (rendered.length < list.length) {
      const el = document.createElement("div")
      el.setAttribute("data-slot", "markdown-block")
      container.appendChild(el)
      rendered.push({ el, html: "" })
    }
    if (list.length < rendered.length) {
      const target = rendered[list.length - 1]
      if (saved && target) {
        // 完成态/缩块时把被移除块的子节点移进仍保留的最后一层，不先删掉选中的节点；
        // 目标块随后强制 morph，由最终全文语义校正剩余差异。没有本组件内的非空选区时
        // 仍走原来的直接删除路径，保持普通完成态的成本不变。
        for (let index = list.length; index < rendered.length; index += 1) {
          const extra = rendered[index]
          if (!extra) continue
          while (extra.el.firstChild) target.el.appendChild(extra.el.firstChild)
          extra.el.remove()
        }
        target.force = true
      } else {
        while (rendered.length > list.length) rendered.pop()!.el.remove()
      }
      rendered.length = list.length
    }

    list.forEach((html, index) => {
      const entry = rendered[index]!
      if (!entry.force && entry.html === html) return
      entry.force = false
      entry.html = html
      const temp = document.createElement("div")
      temp.innerHTML = html
      decorate(temp, labels)

      morphdom(entry.el, temp, {
        childrenOnly: true,
        onBeforeElUpdated: (fromEl, toEl) => {
          if (
            fromEl instanceof HTMLButtonElement &&
            toEl instanceof HTMLButtonElement &&
            fromEl.getAttribute("data-slot") === "markdown-copy-button" &&
            toEl.getAttribute("data-slot") === "markdown-copy-button" &&
            fromEl.getAttribute("data-copied") === "true"
          ) {
            setCopyState(toEl, labels, true)
          }
          if (fromEl.isEqualNode(toEl)) return false
          return true
        },
      })
    })

    if (saved) restoreSelection(container, saved)

    if (!copyCleanup)
      copyCleanup = setupCodeCopy(container, () => ({
        copy: i18n.t("ui.message.copy"),
        copied: i18n.t("ui.message.copied"),
      }))
  })

  onCleanup(() => {
    if (copyCleanup) copyCleanup()
  })

  return (
    <div
      data-component="markdown"
      classList={{
        ...local.classList,
        [local.class ?? ""]: !!local.class,
      }}
      ref={setRoot}
      {...others}
    />
  )
}
