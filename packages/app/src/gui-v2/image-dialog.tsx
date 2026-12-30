import { matchKeybind, parseKeybind } from "@/context/command"
import { canDispatch, previousImageKey, nextImageKey, workspaceBinding, shortcutTooltip } from "./workspace-shortcuts"
import { Icon } from "@redcode-ai/ui/icon"
import { onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { guiV2Locale } from "./strings"
import "./image-dialog.css"

const labels = {
  en: {
    close: "Close preview",
    fit: "Fit to window",
    actual: "Actual size",
    plus: "Zoom in",
    minus: "Zoom out",
    loading: "Loading original…",
    failed: "Original unavailable. Showing thumbnail.",
    retry: "Retry",
    hint: "Scroll to zoom · Drag to pan · Double-click to toggle actual size",
  },
  zh: {
    close: "关闭预览",
    fit: "适应窗口",
    actual: "实际大小",
    plus: "放大",
    minus: "缩小",
    loading: "正在加载原图…",
    failed: "原图加载失败，当前显示缩略图。",
    retry: "重试",
    hint: "滚轮缩放 · 拖动查看 · 双击切换实际大小",
  },
}[guiV2Locale]

const maxScale = 8

export function ImageDialog(props: {
  src: string
  filename: string
  original?: (signal: AbortSignal) => Promise<Blob | undefined>
  target?: { x: number; y: number }
  group?: { previous?: () => void; next?: () => void }
  onClose: () => void
}) {
  let afterClose: (() => void) | undefined
  function change(next?: () => void) {
    if (!next || !dialog.open) return
    afterClose = next
    dialog.close()
  }
  let dialog!: HTMLDialogElement
  let stage!: HTMLDivElement
  let image!: HTMLImageElement
  const [view, setView] = createStore({
    width: 0,
    height: 0,
    fit: 1,
    scale: 1,
    x: 0,
    y: 0,
    original: "",
    loading: false,
    failed: false,
  })
  const request = new AbortController()
  async function loadOriginal() {
    if (!props.original || view.loading) return
    setView({ loading: true, failed: false })
    const data = await props.original(request.signal).catch(() => undefined)
    if (request.signal.aborted) return
    if (!data) return setView({ loading: false, failed: true })
    setView({ original: URL.createObjectURL(data), loading: false })
  }

  function fallback() {
    if (!view.original) return
    URL.revokeObjectURL(view.original)
    setView({ original: "", failed: true })
  }

  // Offsets are in viewport pixels, relative to the centre of the fitted image.
  function place(scale: number, x: number, y: number) {
    const dx = Math.max(0, (view.width * scale - stage.clientWidth) / 2)
    const dy = Math.max(0, (view.height * scale - stage.clientHeight) / 2)
    setView({ scale, x: Math.max(-dx, Math.min(dx, x)), y: Math.max(-dy, Math.min(dy, y)) })
  }

  function measure() {
    const width = image.naturalWidth
    const height = image.naturalHeight
    if (!width || !height || !dialog.open) return
    // Fit against the viewport, not the previous thumbnail's frame. Zoom only moves the image inside it.
    const frameWidth = dialog.offsetWidth - stage.clientWidth
    const frameHeight = dialog.offsetHeight - stage.clientHeight
    const fit = Math.min(1, (window.innerWidth - 24 - frameWidth) / width, (window.innerHeight - 24 - frameHeight) / height)
    if (fit <= 0) return
    dialog.style.width = Math.ceil(width * fit) + frameWidth + "px"
    dialog.style.height = Math.ceil(height * fit) + frameHeight + "px"
    const fitted = view.scale === view.fit
    // Preserve the visual width if a zoomed thumbnail is replaced by the original.
    const scale = (view.scale * view.width) / width
    setView({ width, height, fit })
    place(fitted ? fit : Math.max(fit, Math.min(maxScale, scale)), view.x, view.y)
  }

  function zoom(value: number, pointer?: MouseEvent) {
    const scale = Math.max(view.fit, Math.min(maxScale, value))
    const rect = stage.getBoundingClientRect()
    const x = pointer ? pointer.clientX - rect.left - rect.width / 2 : 0
    const y = pointer ? pointer.clientY - rect.top - rect.height / 2 : 0
    // Keep the same pixel under the cursor while inspecting a detail.
    place(scale, x + ((view.x - x) * scale) / view.scale, y + ((view.y - y) * scale) / view.scale)
  }

  function wheel(event: WheelEvent) {
    event.preventDefault()
    event.stopPropagation()
    if (!event.deltaY || !stage.contains(event.target as Node)) return
    const delta = event.deltaMode ? Math.sign(event.deltaY) * 100 : event.deltaY
    zoom(view.scale * Math.pow(1.25, Math.max(-1, Math.min(1, -delta / 100))), event)
  }

  let drag: { id: number; x: number; y: number } | undefined
  onMount(() => {
    dialog.showModal()
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(document.documentElement)
    resize.observe(stage)
    // The tool detail and the transcript are both scroll containers behind the dialog.
    dialog.addEventListener("wheel", wheel, { passive: false })
    onCleanup(() => {
      resize.disconnect()
      dialog.removeEventListener("wheel", wheel)
      request.abort()
      if (view.original) URL.revokeObjectURL(view.original)
    })
    void loadOriginal()
  })

  return (
    <dialog
      class="gui-v2-image-dialog"
      ref={dialog}
      aria-label={props.filename}
      onClose={() => {
        props.onClose()
        afterClose?.()
      }}
      onClick={(e) => {
        if (e.target === dialog || e.target === stage) dialog.close()
      }}
      onKeyDown={(e) => {
        if (props.group && canDispatch(e)) {
          const previous = matchKeybind(parseKeybind(workspaceBinding(previousImageKey)), e)
          if (previous || matchKeybind(parseKeybind(workspaceBinding(nextImageKey)), e)) {
            e.preventDefault()
            e.stopPropagation()
            change(previous ? props.group.previous : props.group.next)
            return
          }
        }
        if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
        if (e.key === "+" || e.key === "=") zoom(view.scale * 1.25)
        else if (e.key === "-") zoom(view.scale / 1.25)
        else if (e.key === "0") zoom(view.fit)
        else if (e.key === "1") zoom(1)
        else if (e.key === "ArrowLeft") place(view.scale, view.x + 64, view.y)
        else if (e.key === "ArrowRight") place(view.scale, view.x - 64, view.y)
        else if (e.key === "ArrowUp") place(view.scale, view.x, view.y + 64)
        else if (e.key === "ArrowDown") place(view.scale, view.x, view.y - 64)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div class="image-dialog-header">
        <span class="image-dialog-name" dir="auto">
          {props.filename}
        </span>
        <Show when={view.width && !view.loading}>
          <span class="image-dialog-size">
            {view.width} × {view.height}
          </span>
        </Show>
        <Show when={props.group}>
          <button type="button" data-action="previous-image" disabled={!props.group?.previous}
            aria-label={guiV2Locale === "zh" ? "上一张" : "Previous"}
            title={shortcutTooltip(guiV2Locale === "zh" ? "上一张" : "Previous", previousImageKey)}
            onClick={() => change(props.group?.previous)}>‹</button>
          <button type="button" data-action="next-image" disabled={!props.group?.next}
            aria-label={guiV2Locale === "zh" ? "下一张" : "Next"}
            title={shortcutTooltip(guiV2Locale === "zh" ? "下一张" : "Next", nextImageKey)}
            onClick={() => change(props.group?.next)}>›</button>
        </Show>
        <button
          type="button"
          aria-label={labels.close}
          data-action="close-image"
          autofocus
          onClick={() => dialog.close()}
        >
          <Icon name="close" />
        </button>
      </div>
      <div class="image-dialog-stage" ref={stage}>
        <div
          class="image-dialog-plane"
          data-zoomed={view.scale > view.fit || undefined}
          style={{
            width: view.width * view.scale + "px",
            height: view.height * view.scale + "px",
            transform: "translate(" + view.x + "px, " + view.y + "px)",
          }}
          onDblClick={(e) => zoom(view.scale > view.fit ? view.fit : view.fit < 1 ? 1 : 2, e)}
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0 || view.scale <= view.fit) return
            drag = { id: e.pointerId, x: e.clientX - view.x, y: e.clientY - view.y }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (drag?.id === e.pointerId) place(view.scale, e.clientX - drag.x, e.clientY - drag.y)
          }}
          onLostPointerCapture={() => {
            drag = undefined
          }}
        >
          <img
            ref={image}
            src={view.original || props.src}
            alt={props.filename}
            draggable={false}
            decoding="async"
            referrerpolicy="no-referrer"
            onLoad={measure}
            onError={fallback}
          />
          <Show when={props.target}>
            {(point) => (
              <span
                data-slot="computer-target"
                aria-hidden="true"
                style={{ left: (point().x / 999) * 100 + "%", top: (point().y / 999) * 100 + "%" }}
              />
            )}
          </Show>
        </div>
      </div>
      <div class="image-dialog-footer">
        <div class="image-dialog-tools">
          <button
            type="button"
            data-action="zoom-out"
            aria-label={labels.minus}
            disabled={view.scale <= view.fit}
            onClick={() => zoom(view.scale / 1.25)}
          >
            −
          </button>
          <span data-slot="image-scale">{Math.round(view.scale * 100)}%</span>
          <button
            type="button"
            data-action="zoom-in"
            aria-label={labels.plus}
            disabled={view.scale >= maxScale}
            onClick={() => zoom(view.scale * 1.25)}
          >
            +
          </button>
          <button
            type="button"
            data-action="image-actual"
            aria-label={labels.actual}
            data-current={(view.scale === 1 && view.fit < 1) || undefined}
            onClick={() => zoom(1)}
          >
            1:1
          </button>
          <button
            type="button"
            data-action="image-fit"
            data-current={view.scale === view.fit || undefined}
            onClick={() => zoom(view.fit)}
          >
            {labels.fit}
          </button>
        </div>
        <Show when={view.loading || view.failed} fallback={<span class="image-dialog-hint">{labels.hint}</span>}>
          <span role="status">{view.failed ? labels.failed : labels.loading}</span>
          <Show when={view.failed}>
            <button type="button" data-action="retry-original" onClick={loadOriginal}>
              {labels.retry}
            </button>
          </Show>
        </Show>
      </div>
    </dialog>
  )
}
