import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { guiV2Locale } from "./strings"
import { CLIPBOARD_MIME, type ClipboardItem, type IslandClipboard } from "./island-clipboard"
import "./island-clipboard.css"

export const clipboardLabels = {
  zh: {
    title: "剪贴板",
    capture: "暂存到灵动岛",
    selection: "暂存选区",
    files: "添加文件",
    clear: "清空",
    empty: "把文字、图片或文件放在这里",
    hint: "跨会话取用，也可以直接拖进灵动岛。",
    paste: "在这里粘贴文字或截图",
    insert: "放入草稿",
    all: "整组放入草稿",
    selected: "所选放入草稿",
    source: "回到来源",
    remove: "移除",
    copy: "复制文字",
    select: "选择",
    loading: "正在取回暂存内容…",
    windowOnly: "存储暂不可用，本次内容保留在当前窗口。",
    drop: "松开，暂存到灵动岛",
    noComposer: "打开一个会话或新草稿后即可取用。",
    added: "已暂存",
    limit: "部分内容未加入：最多 32 项、合计 24 MB，单文件 10 MB、单段文字 64 KB。",
    inserted: "已放入草稿",
    insertFailed: "部分内容未加入，请查看草稿的附件提示；原内容仍留在这里。",
    copied: "已复制",
    copyFailed: "复制失败，可选中文字后复制。",
    readFailed: "图片暂存失败，请重新拖入或粘贴。",
    clearLabel: "清空剪贴板中的暂存内容",
  },
  en: {
    title: "Clipboard",
    capture: "Keep in island",
    selection: "Keep selection",
    files: "Add files",
    clear: "Clear",
    empty: "Keep text, images and files here",
    hint: "Use them across sessions, or drag them into the island.",
    paste: "Paste text or a screenshot here",
    insert: "Add to draft",
    all: "Add all to draft",
    selected: "Add selected to draft",
    source: "Open source",
    remove: "Remove",
    copy: "Copy text",
    select: "Select",
    loading: "Loading saved items…",
    windowOnly: "Storage is unavailable. Items remain in this window.",
    drop: "Drop to keep in the island",
    noComposer: "Open a session or a new draft to use these items.",
    added: "Saved",
    limit: "Some items were not added: 32 items / 24 MB total, 10 MB per file, 64 KB per text item.",
    inserted: "Added to draft",
    insertFailed: "Some items were not added. Check the draft attachment message; the originals are still here.",
    copied: "Copied",
    copyFailed: "Could not copy. Select and copy the text instead.",
    readFailed: "Could not keep this image. Drag or paste it again.",
    clearLabel: "Clear saved clipboard items",
  },
  ja: {
    title: "クリップボード",
    capture: "アイランドに保存",
    selection: "選択範囲を保存",
    files: "ファイルを追加",
    clear: "クリア",
    empty: "テキスト・画像・ファイルを一時保存",
    hint: "会話をまたいで使用できます。ドラッグして追加できます。",
    paste: "テキストやスクリーンショットを貼り付け",
    insert: "下書きに追加",
    all: "すべて下書きに追加",
    selected: "選択項目を追加",
    source: "参照元へ",
    remove: "削除",
    copy: "テキストをコピー",
    select: "選択",
    loading: "保存した項目を読み込み中…",
    windowOnly: "保存先を利用できません。このウィンドウに保持します。",
    drop: "ドロップして一時保存",
    noComposer: "会話または新しい下書きを開いてください。",
    added: "保存しました",
    limit: "上限：32 項目・合計 24 MB、1 ファイル 10 MB、テキスト 64 KB。",
    inserted: "下書きに追加しました",
    insertFailed: "追加できない項目があります。下書きの添付メッセージを確認してください。元の内容は保持しています。",
    copied: "コピーしました",
    copyFailed: "コピーできません。テキストを選択してコピーしてください。",
    readFailed: "画像を保存できません。もう一度追加してください。",
    clearLabel: "保存した項目をクリア",
  },
}[guiV2Locale]

export function ClipboardIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M9 5H6a2 2 0 0 0-2 2v13h16V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 12h8M8 16h5" />
    </svg>
  )
}

function ClipboardThumbnail(props: { item: ClipboardItem }) {
  const [url, setURL] = createSignal<string>()
  createEffect(() => {
    const file = props.item.file
    if (!file?.type.startsWith("image/") || typeof URL.createObjectURL !== "function") return
    const next = URL.createObjectURL(file)
    setURL(next)
    onCleanup(() => URL.revokeObjectURL(next))
  })
  return (
    <Show when={url()}>
      {(src) => <img src={src()} alt={props.item.file?.name ?? ""} loading="lazy" decoding="async" />}
    </Show>
  )
}

export function IslandClipboardPanel(props: { clipboard: IslandClipboard }) {
  const c = props.clipboard
  const l = clipboardLabels
  const [chosen, setChosen] = createSignal<string[]>([])
  let picker!: HTMLInputElement
  const selected = () => chosen().filter((id) => c.state.items.some((item) => item.id === id))
  onMount(() => void c.load())
  return (
    <div class="island-clipboard-panel" data-slot="clipboard-panel">
      <div class="island-clipboard-tools">
        <Show when={c.state.selection?.text}>
          <button
            type="button"
            data-action="clipboard-capture"
            onClick={() => {
              const value = c.state.selection
              if (value) void c.add(value)
            }}
          >
            {l.selection}
          </button>
        </Show>
        <button type="button" onClick={() => picker.click()}>
          {l.files}
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            void c.add({ files })
            event.currentTarget.value = ""
          }}
        />
        <Show when={c.state.items.length}>
          <button
            type="button"
            aria-label={l.clearLabel}
            onClick={() => {
              void c.clear()
              setChosen([])
            }}
          >
            {l.clear}
          </button>
        </Show>
      </div>
      <textarea
        class="island-clipboard-paste"
        rows={1}
        aria-label={l.paste}
        placeholder={l.paste}
        onPaste={(event) => {
          const transfer = event.clipboardData
          if (!transfer) return
          const files = Array.from(transfer.files)
          const text = transfer.getData("text/plain")
          if (!files.length && !text.trim()) return
          event.preventDefault()
          void c.add({ files, text: files.length ? undefined : text })
        }}
        onKeyDown={async (event) => {
          if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
          const value = event.currentTarget.value.trim()
          if (!value) return
          event.preventDefault()
          const field = event.currentTarget
          const original = field.value
          if ((await c.add({ text: value })) && field.value === original) field.value = ""
        }}
      />
      <Show when={c.state.loading}>
        <p role="status">{l.loading}</p>
      </Show>
      <Show when={!c.state.loading && !c.state.items.length}>
        <div class="island-clipboard-empty">
          <ClipboardIcon />
          <strong>{l.empty}</strong>
          <small>{l.hint}</small>
        </div>
      </Show>
      <div class="island-clipboard-items">
        <For each={c.state.items}>
          {(item) => (
            <article
              class="island-clipboard-card"
              data-clipboard-id={item.id}
              draggable
              onDragStart={(event) => c.startDrag(event, selected().includes(item.id) ? selected() : [item.id])}
            >
              <label class="island-clipboard-select">
                <input
                  type="checkbox"
                  aria-label={l.select + " " + (item.file?.name ?? item.text?.slice(0, 40))}
                  checked={selected().includes(item.id)}
                  onChange={(event) =>
                    setChosen((ids) =>
                      event.currentTarget.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                    )
                  }
                />
                <span>{item.file?.name ?? item.text?.split("\n")[0]?.slice(0, 80)}</span>
              </label>
              <ClipboardThumbnail item={item} />
              <Show when={item.text}>
                <p class="island-clipboard-text">{item.text}</p>
              </Show>
              <Show when={item.source}>
                {(source) => (
                  <button
                    type="button"
                    class="island-clipboard-source"
                    title={l.source}
                    onClick={() => c.openSource(source())}
                  >
                    {source().title}
                    {source().path ? " · " + source().path : ""}
                  </button>
                )}
              </Show>
              <div class="island-clipboard-card-actions">
                <button type="button" disabled={!c.canInsert()} onClick={() => void c.insert([item.id])}>
                  {l.insert}
                </button>
                <Show when={item.text}>
                  <button type="button" onClick={() => void c.copy(item.id)}>
                    {l.copy}
                  </button>
                </Show>
                <button type="button" onClick={() => c.remove(item.id)}>
                  {l.remove}
                </button>
              </div>
            </article>
          )}
        </For>
      </div>
      <Show when={c.state.items.length}>
        <button
          type="button"
          class="island-clipboard-insert"
          data-action="clipboard-insert"
          disabled={!c.canInsert()}
          onClick={() => void c.insert(selected().length ? selected() : undefined)}
        >
          {selected().length ? l.selected : l.all}
        </button>
        <Show when={!c.canInsert() && !c.state.saving}>
          <small>{l.noComposer}</small>
        </Show>
      </Show>
      <Show when={c.state.windowOnly}>
        <small role="status">{l.windowOnly}</small>
      </Show>
      <Show when={c.state.message}>
        {(message) => (
          <p class="island-clipboard-status" role="status">
            {l[message()]}
          </p>
        )}
      </Show>
    </div>
  )
}

// Selection capture is explicit. No system clipboard polling or automatic copying.
export function IslandClipboardCapture(props: { clipboard: IslandClipboard }) {
  const c = props.clipboard
  const [position, setPosition] = createStore({ visible: false, left: 0, top: 0 })
  onMount(() => {
    const capture = (event: Event) => {
      const target = event.target instanceof Element ? event.target : undefined
      if (
        !target?.closest('[data-component="gui-v2"]') ||
        target.closest(".workbench-island, .island-selection-capture")
      )
        return
      let text = ""
      let element = target
      let rect: DOMRect | undefined
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        if (target instanceof HTMLInputElement && target.type === "password") return
        text = target.value.slice(target.selectionStart ?? 0, target.selectionEnd ?? 0)
        rect = target.getBoundingClientRect()
      } else {
        const selection = window.getSelection()
        if (selection?.rangeCount && !selection.isCollapsed) {
          const range = selection.getRangeAt(0)
          element =
            range.startContainer instanceof Element
              ? range.startContainer
              : (range.startContainer.parentElement ?? target)
          // The reply owns a selection-aware quote button directly below its text.
          if (element.closest('[data-slot="side-chat-answer"]')) {
            setPosition("visible", false)
            return
          }
          if (element.closest(".workbench-island, .island-selection-capture")) return
          text = selection.toString()
          rect = range.getBoundingClientRect?.()
        }
      }
      if (!text.trim()) {
        setPosition("visible", false)
        return
      }
      if (!c.select({ text, source: c.source?.(element) })) {
        setPosition("visible", false)
        return
      }
      if (rect)
        setPosition({
          visible: true,
          left: Math.max(8, Math.min(rect.right - 100, window.innerWidth - 176)),
          top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 44)),
        })
    }
    const hide = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".island-selection-capture")) return
      setPosition("visible", false)
    }
    const start = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes(CLIPBOARD_MIME)) return
      const target = event.target instanceof Element ? event.target : undefined
      if (target?.closest('[data-component="gui-v2"]')) {
        const text = event.dataTransfer?.getData("text/plain")
        if (text) c.select({ text, source: c.source?.(target) })
        const image = target.closest("img")
        if (image) c.imageDrag(image.currentSrc || image.src, image.alt, c.source?.(target))
      }
      c.drag(true)
    }
    const enter = (event: DragEvent) => {
      if (
        event.dataTransfer &&
        Array.from(event.dataTransfer.types).some((type) => ["Files", "text/plain", "text/uri-list"].includes(type))
      )
        c.drag(true)
    }
    const end = () => c.drag(false)
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget && (event.target === document || event.target === document.documentElement)) end()
    }
    document.addEventListener("pointerup", capture)
    document.addEventListener("keyup", capture)
    document.addEventListener("pointerdown", hide)
    document.addEventListener("scroll", hide, true)
    document.addEventListener("dragstart", start)
    document.addEventListener("dragenter", enter)
    document.addEventListener("dragleave", leave)
    document.addEventListener("dragend", end)
    document.addEventListener("drop", end)
    onCleanup(() => {
      document.removeEventListener("pointerup", capture)
      document.removeEventListener("keyup", capture)
      document.removeEventListener("pointerdown", hide)
      document.removeEventListener("scroll", hide, true)
      document.removeEventListener("dragstart", start)
      document.removeEventListener("dragenter", enter)
      document.removeEventListener("dragleave", leave)
      document.removeEventListener("dragend", end)
      document.removeEventListener("drop", end)
    })
  })
  return (
    <Show when={position.visible}>
      <button
        type="button"
        class="island-selection-capture"
        data-action="clipboard-selection"
        style={{ left: position.left + "px", top: position.top + "px" }}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          const selection = c.state.selection
          if (selection) void c.add(selection)
          setPosition("visible", false)
        }}
      >
        <ClipboardIcon />
        {clipboardLabels.capture}
      </button>
    </Show>
  )
}
