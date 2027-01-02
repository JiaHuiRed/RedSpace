import { copyText } from "@redcode-ai/ui/clipboard"
import { Icon } from "@redcode-ai/ui/icon"
import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { guiV2Locale } from "./strings"
import { turnDeliverablesT } from "./turn-deliverables.strings"
import type { TurnFile } from "./turn-deliverables"
import type { CodeLine } from "./review-lines"
import { summarizeTurnPatches, turnPatchTotals, type TurnPatchSection } from "./turn-patch"
import { createSyntax, SyntaxText, type SyntaxGroup } from "./syntax-code"
import "./turn-deliverables.css"

const zh = guiV2Locale === "zh"

function baseName(path: string) {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function PatchSection(props: {
  section: TurnPatchSection
  position: number
  multiple: boolean
  path: string
}) {
  const syntax = createSyntax(() => {
    const current = props.section.rows
    if (!current.length) return
    // 与代码审查页一致：按 hunk 和新旧两侧分组，避免删除行污染新增行的语法状态；
    // context 只把 token 记到新增侧，删除侧仅借用文本喂给语法状态机（index = -1）。
    const groups = new Map<string, SyntaxGroup>()
    for (const row of current) {
      if (row.kind !== "add" && row.kind !== "del" && row.kind !== "context") continue
      for (const side of ["additions", "deletions"] as const) {
        if (row[side] === undefined) continue
        const key = `${row.hunk}:${side}`
        let group = groups.get(key)
        if (!group) groups.set(key, (group = { rows: [] }))
        group.rows.push({
          index: row.kind === "context" && side === "deletions" ? -1 : row.index,
          text: row.text.slice(1),
        })
      }
    }
    return { groups: [...groups.values()], target: { path: props.path } }
  })

  const code = (row: CodeLine) => (
    <code class="gui-v2-turn-patch-code">
      {row.kind === "add" || row.kind === "del" || row.kind === "context" ? (
        <SyntaxText text={row.text || " "} prefix={row.text[0]} tokens={syntax()?.get(row.index)} />
      ) : (
        row.text
      )}
    </code>
  )

  return (
    <section class="gui-v2-turn-patch-section" data-patch-section={props.section.index}>
      <Show when={props.multiple}>
        <header class="gui-v2-turn-patch-section-head">
          <span class="gui-v2-turn-patch-section-title">
            {zh ? `第 ${props.position + 1} 次补丁` : `Patch ${props.position + 1}`}
          </span>
          <span class="gui-v2-turn-patch-section-stats">
            <span data-kind="add">+{sectionStat(props.section.additions)}</span>
            <span data-kind="del">−{sectionStat(props.section.deletions)}</span>
          </span>
        </header>
      </Show>
      <div class="gui-v2-turn-patch-card">
        <div class="gui-v2-turn-patch-table gui-v2-syntax" dir="ltr">
          <div class="gui-v2-turn-patch-inner">
            <For each={props.section.rows}>
              {(row) => (
                <div class="gui-v2-turn-patch-line" data-kind={row.kind}>
                  <span class="gui-v2-turn-patch-num" data-side="old" aria-hidden="true">
                    {row.deletions ?? ""}
                  </span>
                  <span class="gui-v2-turn-patch-num" data-side="new" aria-hidden="true">
                    {row.additions ?? ""}
                  </span>
                  {code(row)}
                </div>
              )}
            </For>
          </div>
        </div>
      </div>
    </section>
  )
}

function sectionStat(n: number) {
  return n.toLocaleString()
}

export function TurnPatch(props: { file: TurnFile }) {
  let dialog!: HTMLDialogElement
  let body: HTMLDivElement | undefined
  const [state, setState] = createStore({
    open: false,
    wrap: false,
    copy: "idle" as "idle" | "copied" | "error",
  })
  const title = zh ? "看这轮差异" : "View turn changes"
  const path = createMemo(() => [...(props.file.previousPaths ?? []), props.file.path].join(" → "))
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  let pressedBackdrop = false
  onCleanup(() => clearTimeout(copyTimer))

  const sections = createMemo(() =>
    state.open && props.file.patches ? summarizeTurnPatches(props.file.patches) : [],
  )
  const totals = createMemo(() => turnPatchTotals(sections()))
  const copyLabel = () =>
    state.copy === "copied"
      ? zh
        ? "已复制"
        : "Copied"
      : state.copy === "error"
        ? zh
          ? "复制失败"
          : "Copy failed"
        : zh
          ? "复制补丁"
          : "Copy patches"

  function openDialog() {
    setState("copy", "idle")
    setState("open", true)
    if (!dialog.open) dialog.showModal()
    queueMicrotask(() => {
      if (dialog.open) body?.focus({ preventScroll: true })
    })
  }

  function closeDialog() {
    if (dialog.open) dialog.close()
  }

  function jumpTo(index: number) {
    const target = body?.querySelector<HTMLElement>(`[data-patch-section="${index}"]`)
    if (!body || !target) return
    // 只滚弹窗内滚动容器，不用 scrollIntoView 以免连带滚动背景会话页。
    const top = target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 8
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    body.scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" })
  }

  async function copyPatches() {
    const text = props.file.patches?.join("\n\n") ?? ""
    if (!text) return
    // 模态 dialog 打开时 document.body 处于 inert 子树，临时 textarea 放进 dialog 内
    // 才能正常 select + execCommand；失败再交给统一 clipboard 回退。
    let copied = false
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.style.position = "fixed"
    textarea.style.opacity = "0"
    textarea.style.pointerEvents = "none"
    dialog.appendChild(textarea)
    const active = document.activeElement
    try {
      textarea.select()
      if (typeof document.execCommand === "function") copied = document.execCommand("copy")
    } catch {
      copied = false
    } finally {
      textarea.remove()
      if (active instanceof HTMLElement) active.focus({ preventScroll: true })
    }
    if (!copied) copied = await copyText(text).catch(() => false)
    clearTimeout(copyTimer)
    setState("copy", copied ? "copied" : "error")
    if (copied) copyTimer = setTimeout(() => setState("copy", "idle"), 2000)
  }

  return (
    <Show when={props.file.patches?.length ? props.file.patches : undefined}>
      {(patches) => (
        <>
          <button
            type="button"
            class="gui-v2-turn-deliverable-compact-source gui-v2-turn-patch-trigger"
            data-action="turn-patch"
            aria-haspopup="dialog"
            onClick={openDialog}
          >
            {title}
          </button>
          <dialog
            ref={dialog}
            class="gui-v2-turn-patch"
            data-wrap={state.wrap ? "" : undefined}
            aria-label={title + " · " + path()}
            onClose={() => {
              clearTimeout(copyTimer)
              setState({ open: false, copy: "idle" })
            }}
            onKeyDown={(event) => {
              // 阻止 Esc 冒泡触发背景面板的快捷键，但保留浏览器原生关闭 dialog 的默认行为。
              if (event.key === "Escape") event.stopPropagation()
            }}
            onPointerDown={(event) => {
              pressedBackdrop = event.target === event.currentTarget
            }}
            onClick={(event) => {
              if (pressedBackdrop && event.target === event.currentTarget) closeDialog()
              pressedBackdrop = false
            }}
          >
            <Show when={state.open}>
              <header class="gui-v2-turn-patch-head">
                <div class="gui-v2-turn-patch-titlerow">
                  <div class="gui-v2-turn-patch-identity">
                    <span class="gui-v2-turn-patch-icon" aria-hidden="true">
                      <Icon name="code" size="small" />
                    </span>
                    <div class="gui-v2-turn-patch-heading">
                      <div class="gui-v2-turn-patch-name-line">
                        <strong class="gui-v2-turn-patch-name" data-v2-tooltip={props.file.path}>
                          {baseName(props.file.path)}
                        </strong>
                        <span class="gui-v2-turn-patch-change">
                          {turnDeliverablesT(`change.${props.file.change}`)}
                        </span>
                        <span class="gui-v2-turn-patch-totals" aria-label={zh ? "本轮增删行数" : "Lines added and deleted"}>
                          <span data-kind="add">+{totals().additions.toLocaleString()}</span>
                          <span data-kind="del">−{totals().deletions.toLocaleString()}</span>
                        </span>
                      </div>
                      <span
                        class="gui-v2-turn-patch-path"
                        dir="auto"
                        data-v2-tooltip={path()}
                        data-moved={props.file.previousPaths?.length ? "" : undefined}
                      >
                        {path()}
                      </span>
                    </div>
                  </div>
                  <div class="gui-v2-turn-patch-actions">
                    <button
                      type="button"
                      class="gui-v2-turn-patch-tool"
                      data-action="turn-patch-wrap"
                      aria-pressed={state.wrap}
                      data-v2-tooltip={zh ? "长行自动换行，免横向滚动" : "Soft-wrap long lines"}
                      onClick={() => setState("wrap", !state.wrap)}
                    >
                      {zh ? "自动换行" : "Wrap"}
                    </button>
                    <button
                      type="button"
                      class="gui-v2-turn-patch-tool gui-v2-turn-patch-copy"
                      data-action="turn-patch-copy"
                      data-copy={state.copy}
                      onClick={() => void copyPatches()}
                    >
                      <Icon name={state.copy === "copied" ? "check" : "copy"} size="small" />
                      <span>{copyLabel()}</span>
                    </button>
                    <button
                      type="button"
                      class="gui-v2-turn-patch-close"
                      data-action="turn-patch-close"
                      aria-label={zh ? "关闭" : "Close"}
                      data-v2-tooltip={zh ? "关闭 (Esc)" : "Close (Esc)"}
                      onClick={closeDialog}
                    >
                      <Icon name="close" size="small" />
                    </button>
                  </div>
                </div>
                <div class="gui-v2-turn-patch-subbar">
                  <span class="gui-v2-turn-patch-hint">
                    {zh
                      ? "本轮工具记录的补丁 · 按执行顺序显示"
                      : "Patches recorded in this turn, in execution order"}
                  </span>
                  <Show when={patches().length > 1}>
                    <nav class="gui-v2-turn-patch-jump" aria-label={zh ? "跳转补丁" : "Jump to patch"}>
                      <For each={sections()}>
                        {(section, position) => (
                          <button
                            type="button"
                            data-patch-jump={section.index}
                            data-v2-tooltip={zh ? `跳到第 ${position() + 1} 次补丁` : `Jump to patch ${position() + 1}`}
                            onClick={() => jumpTo(section.index)}
                          >
                            #{position() + 1}
                          </button>
                        )}
                      </For>
                    </nav>
                  </Show>
                </div>
              </header>
              <div class="gui-v2-turn-patch-scroll" tabIndex={-1} ref={(el) => (body = el)}>
                <Show
                  when={sections().some((section) => section.rows.length > 0)}
                  fallback={
                    <p class="gui-v2-turn-patch-empty" role="status">
                      {zh ? "这段补丁里没有可展示的文本行" : "No displayable text lines in this patch"}
                    </p>
                  }
                >
                  <For each={sections()}>
                    {(section, position) => (
                      <PatchSection
                        section={section}
                        position={position()}
                        multiple={patches().length > 1}
                        path={props.file.path}
                      />
                    )}
                  </For>
                </Show>
              </div>
            </Show>
          </dialog>
        </>
      )}
    </Show>
  )
}
