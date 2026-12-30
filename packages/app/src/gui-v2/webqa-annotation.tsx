import { createStore } from "solid-js/store"
import { SideDock } from "./side-dock"
import { createMemo, For, Show, useContext, type JSX } from "solid-js"
import { t } from "./strings"

export type VisualFrame = { jpeg?: string; location?: string; revision: number }
export type VisualPoint = { x: number; y: number }
type Capture = VisualFrame & { jpeg: string; width: number; height: number }
type Box = VisualPoint & { w: number; h: number }
type Annotation = { id: number; box: Box; comment: string }
const NOTE_LIMIT = 12
const COMMENT_LIMIT = 600
export type WebQaNote = { text: string; file: File }
export const VISUAL_PROTOTYPE_REQUEST = "请按 visual-prototype 流程先给我一份可交互 HTML 原型，不改正式代码。"

export function visualBox(a: VisualPoint, b: VisualPoint): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

function imageSrc(frame: { jpeg: string }) {
  return `data:image/jpeg;base64,${frame.jpeg}`
}

export function WebQaAnnotation(props: {
  native?: { surface: () => JSX.Element; capture: () => Promise<Capture | undefined> }
  frame?: VisualFrame
  alt: string
  waiting: string
  add?: (note: WebQaNote) => boolean
}) {
  const [state, set] = createStore<{
    before?: Capture
    after?: Capture
    mode: "live" | "annotate" | "compare"
    from?: VisualPoint
    box?: Box
    notes: Annotation[]
    selected?: number
    redraw?: number
    message?: string
  }>({ mode: "live", notes: [] })
  const selected = createMemo(() => state.notes.find((note) => note.id === state.selected))
  const complete = () => state.notes.length > 0 && state.notes.every((note) => note.comment.trim())
  let nextID = 0
  let attachment: File | undefined
  let img!: HTMLImageElement
  let drag: number | undefined

  function point(event: PointerEvent) {
    const bounds = event.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : undefined
    const clamp = (value: number) => Math.min(1, Math.max(0, value))
    if (!bounds?.width || !bounds.height) return
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height),
    }
  }

  function capture(): Capture | undefined {
    const frame = props.frame
    if (!frame?.jpeg || !img?.naturalWidth || img.src !== imageSrc({ jpeg: frame.jpeg })) return
    return { ...frame, jpeg: frame.jpeg, width: img.naturalWidth, height: img.naturalHeight }
  }

  async function freeze() {
    const before = props.native ? await props.native.capture() : capture()
    if (!before) return
    drag = undefined
    nextID = 0
    attachment = undefined
    set({
      before,
      after: undefined,
      mode: "annotate",
      from: undefined,
      box: undefined,
      notes: [],
      selected: undefined,
      redraw: undefined,
      message: undefined,
    })
  }

  async function compare() {
    const after = props.native ? await props.native.capture() : capture()
    const before = state.before
    if (
      !after ||
      !before ||
      !before.location ||
      after.location !== before.location ||
      before.revision >= after.revision ||
      before.jpeg === after.jpeg ||
      before.width !== after.width ||
      before.height !== after.height
    ) {
      set("message", t("visual.compareMismatch"))
      return
    }
    set({ after, mode: "compare", message: undefined })
  }

  const dock = useContext(SideDock)
  const daily = () => dock?.name() && dock.workspace() ? dock.toDaily() : undefined

  function add(prototype: boolean, quote = false) {
    const before = state.before
    if (state.mode !== "annotate" || state.from || !before || !complete() || !props.add || img.src !== imageSrc(before))
      return
    // One frozen frame is shared by every numbered note; retries reuse the same attachment.
    if (!attachment) {
      const bytes = Uint8Array.from(atob(before.jpeg), (byte) => byte.charCodeAt(0))
      attachment = new File([bytes], "webqa-before.jpg", { type: "image/jpeg" })
    }
    const notes = state.notes.map((note, index) => {
      const { box } = note
      const rect = [box.x * before.width, box.y * before.height, box.w * before.width, box.h * before.height].map(
        Math.round,
      )
      return `#${index + 1} 框选 [x, y, 宽, 高]：${rect.join(", ")}\n批注：${note.comment.trim().slice(0, COMMENT_LIMIT)}`
    })
    const context = `WebQA 视觉批注（共 ${notes.length} 处）\n页面：${before.location ?? "未记录"}\n画面：${before.width}×${before.height}\n\n${notes.join("\n\n")}`
    const action = prototype
      ? VISUAL_PROTOTYPE_REQUEST
      : "请处理以上问题；改完后用 WebQA 回到同一页面、视口与交互状态以供对照。"
    const added = quote
      ? daily()?.insert(context, attachment)
      : props.add({ text: context + "\n" + action, file: attachment })
    if (!added) return
    attachment = undefined
    set({ mode: "live", message: t("visual.added") })
  }

  function remove(id: number) {
    const notes = state.notes.filter((note) => note.id !== id)
    set({
      notes,
      selected: state.selected === id ? notes.at(-1)?.id : state.selected,
      redraw: state.redraw === id ? undefined : state.redraw,
      message: undefined,
    })
  }

  function finish(event: PointerEvent) {
    if (drag !== event.pointerId) return
    const to = point(event)
    const box = state.from && to ? visualBox(state.from, to) : undefined
    drag = undefined
    set({ from: undefined, box: undefined })
    if (!box || box.w < 0.008 || box.h < 0.008) return
    if (state.redraw !== undefined) {
      const index = state.notes.findIndex((note) => note.id === state.redraw)
      if (index >= 0) set("notes", index, "box", box)
      set("redraw", undefined)
      return
    }
    if (state.notes.length >= NOTE_LIMIT) return
    const id = ++nextID
    set({ notes: [...state.notes, { id, box, comment: "" }], selected: id, message: undefined })
  }

  const boxStyle = (box: Box) => ({
    left: `${box.x * 100}%`,
    top: `${box.y * 100}%`,
    width: `${box.w * 100}%`,
    height: `${box.h * 100}%`,
  })

  return (
    <div class="gui-v2-webqa-stage gui-v2-visual-stage" data-component="webqa-annotation">
      <div class="gui-v2-visual-actions">
        <Show
          when={state.mode === "live"}
          fallback={
            <button type="button" class="gui-v2-button" onClick={() => set({ mode: "live", message: undefined })}>
              {t("visual.live")}
            </button>
          }
        >
          <button type="button" class="gui-v2-button" disabled={(!props.native && !props.frame?.jpeg) || !props.add} onClick={freeze}>
            {t("visual.annotate")}
          </button>
          <Show when={state.before}>
            <button type="button" class="gui-v2-button" disabled={!props.native && !props.frame?.jpeg} onClick={compare}>
              {t("visual.compare")}
            </button>
          </Show>
        </Show>
      </div>
      <Show when={state.message}>
        <p role="status">{state.message}</p>
      </Show>
      <Show when={state.mode === "live"}>
        <Show when={props.frame?.jpeg} fallback={props.native ? props.native.surface() : <p role="status">{props.waiting}</p>}>
          {(jpeg) => <img ref={img} alt={props.alt} src={imageSrc({ jpeg: jpeg() })} />}
        </Show>
      </Show>
      <Show when={state.mode === "annotate" && state.before}>
        {(before) => (
          <>
            <div
              class="gui-v2-visual-canvas"
              data-component="visual-selection"
              onPointerDown={(event) => {
                if (event.button !== 0 || drag !== undefined) return
                if (state.notes.length >= NOTE_LIMIT && state.redraw === undefined) {
                  set("message", t("visual.limit"))
                  return
                }
                const start = point(event)
                if (!start) return
                drag = event.pointerId
                event.currentTarget.setPointerCapture(event.pointerId)
                set({ from: start, box: undefined })
              }}
              onPointerMove={(event) => {
                const to = drag === event.pointerId ? point(event) : undefined
                if (state.from && to) set("box", visualBox(state.from, to))
              }}
              onPointerUp={finish}
              onPointerCancel={() => {
                drag = undefined
                set({ from: undefined, box: undefined })
              }}
            >
              <img ref={img} draggable={false} alt={t("visual.before")} src={imageSrc(before())} />
              <For each={state.notes}>
                {(note, index) => (
                  <span
                    class="gui-v2-visual-box"
                    data-selected={note.id === state.selected ? "" : undefined}
                    style={boxStyle(note.box)}
                  >
                    {index() + 1}
                  </span>
                )}
              </For>
              <Show when={state.box}>
                {(box) => <span class="gui-v2-visual-box" data-drawing="" style={boxStyle(box())} />}
              </Show>
            </div>
            <p class="gui-v2-visual-hint">
              {state.redraw !== undefined ? t("visual.redrawHint") : t("visual.multipleHint")}
            </p>
            <div class="gui-v2-visual-notes" aria-label={t("visual.annotations")}>
              <For each={state.notes}>
                {(note, index) => (
                  <div class="gui-v2-visual-note-chip" data-selected={note.id === state.selected ? "" : undefined}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      aria-pressed={note.id === state.selected}
                      data-action="visual-select-note"
                      onClick={() => set({ selected: note.id, redraw: undefined })}
                    >
                      <b>{index() + 1}</b>
                      <span>{note.comment.trim() || t("visual.emptyNote")}</span>
                    </button>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="visual-remove-note"
                      aria-label={`${t("visual.removeNote")} ${index() + 1}`}
                      onClick={() => remove(note.id)}
                    >
                      ×
                    </button>
                  </div>
                )}
              </For>
            </div>
            <Show when={selected()}>
              {(note) => (
                <label class="gui-v2-visual-note">
                  <span>
                    {state.notes.findIndex((item) => item.id === note().id) + 1}. {t("visual.note")}
                  </span>
                  <textarea
                    rows="2"
                    maxlength={COMMENT_LIMIT}
                    value={note().comment}
                    onInput={(event) =>
                      set(
                        "notes",
                        state.notes.findIndex((item) => item.id === note().id),
                        "comment",
                        event.currentTarget.value.slice(0, COMMENT_LIMIT),
                      )
                    }
                  />
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="visual-redraw-note"
                    onClick={() => set({ redraw: note().id, message: undefined })}
                  >
                    {t("visual.redraw")}
                  </button>
                </label>
              )}
            </Show>
            <div class="gui-v2-visual-actions">
              <button
                class="gui-v2-button"
                type="button"
                disabled={!complete() || state.from !== undefined}
                onClick={() => void add(false)}
              >
                {t("visual.add")}
              </button>
              <button
                class="gui-v2-button"
                type="button"
                disabled={!complete() || state.from !== undefined}
                onClick={() => void add(true)}
              >
                {t("visual.prototype")}
              </button>
              <Show when={daily()}>
                {(target) => (
                  <button type="button" class="gui-v2-button" disabled={!complete() || state.from !== undefined}
                    onClick={() => add(false, true)}>{target().label}</button>
                )}
              </Show>
            </div>
          </>
        )}
      </Show>
      <Show when={state.mode === "compare" && state.before && state.after}>
        <div class="gui-v2-visual-pair" data-component="visual-comparison">
          <figure>
            <figcaption>{t("visual.before")}</figcaption>
            <img alt={t("visual.before")} src={imageSrc(state.before!)} />
          </figure>
          <figure>
            <figcaption>{t("visual.after")}</figcaption>
            <img alt={t("visual.after")} src={imageSrc(state.after!)} />
          </figure>
        </div>
      </Show>
    </div>
  )
}
