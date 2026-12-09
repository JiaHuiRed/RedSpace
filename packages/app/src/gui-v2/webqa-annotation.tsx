import { createStore } from "solid-js/store"
import { Show } from "solid-js"
import { t } from "./strings"

export type VisualFrame = { jpeg?: string; location?: string; revision: number }
export type VisualPoint = { x: number; y: number }
type Capture = VisualFrame & { jpeg: string; width: number; height: number }
type Box = VisualPoint & { w: number; h: number }
export type WebQaNote = { text: string; file: File }
export const VISUAL_PROTOTYPE_REQUEST = "请按 visual-prototype 流程先给我一份可交互 HTML 原型，不改正式代码。"

export function visualBox(a: VisualPoint, b: VisualPoint): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

function imageSrc(frame: { jpeg: string }) {
  return `data:image/jpeg;base64,${frame.jpeg}`
}

export function WebQaAnnotation(props: {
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
    comment: string
    message?: string
  }>({ mode: "live", comment: "" })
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

  function freeze() {
    const before = capture()
    if (!before) return
    drag = undefined
    set({
      before,
      after: undefined,
      mode: "annotate",
      from: undefined,
      box: undefined,
      comment: "",
      message: undefined,
    })
  }

  function compare() {
    const after = capture()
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

  async function add(prototype: boolean) {
    const before = state.before
    const box = state.box
    const comment = state.comment.trim()
    if (!before || !box || !comment || !props.add) return
    const source = imageSrc(before)
    // The pixels are attached only by this explicit action; nothing is sent until the composer submits.
    const bytes = Uint8Array.from(atob(before.jpeg), (byte) => byte.charCodeAt(0))
    const file = new File([bytes], "webqa-before.jpg", { type: "image/jpeg" })
    if (img.src !== source) return
    const rect = [box.x * before.width, box.y * before.height, box.w * before.width, box.h * before.height].map(
      Math.round,
    )
    const context = `WebQA 视觉批注 #1\n页面：${before.location ?? "未记录"}\n画面：${before.width}×${before.height}；框选 [x, y, 宽, 高]：${rect.join(", ")}\n批注：${comment}`
    const action = prototype
      ? VISUAL_PROTOTYPE_REQUEST
      : "请处理这个问题；改完后用 WebQA 回到同一页面、视口与交互状态以供对照。"
    if (!props.add({ text: context + "\n" + action, file })) return
    set({ mode: "live", message: t("visual.added") })
  }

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
          <button type="button" class="gui-v2-button" disabled={!props.frame?.jpeg || !props.add} onClick={freeze}>
            {t("visual.annotate")}
          </button>
          <Show when={state.before}>
            <button type="button" class="gui-v2-button" disabled={!props.frame?.jpeg} onClick={compare}>
              {t("visual.compare")}
            </button>
          </Show>
        </Show>
      </div>
      <Show when={state.message}>
        <p role="status">{state.message}</p>
      </Show>
      <Show when={state.mode === "live"}>
        <Show when={props.frame?.jpeg} fallback={<p role="status">{props.waiting}</p>}>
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
              onPointerUp={(event) => {
                if (drag !== event.pointerId) return
                const to = point(event)
                const box = state.from && to ? visualBox(state.from, to) : undefined
                drag = undefined
                set({ from: undefined, box: box && box.w >= 0.008 && box.h >= 0.008 ? box : undefined })
              }}
              onPointerCancel={() => {
                drag = undefined
                set({ from: undefined, box: undefined })
              }}
            >
              <img ref={img} draggable={false} alt={t("visual.before")} src={imageSrc(before())} />
              <Show when={state.box}>
                {(b) => (
                  <span
                    class="gui-v2-visual-box"
                    style={{
                      left: `${b().x * 100}%`,
                      top: `${b().y * 100}%`,
                      width: `${b().w * 100}%`,
                      height: `${b().h * 100}%`,
                    }}
                  >
                    1
                  </span>
                )}
              </Show>
            </div>
            <label class="gui-v2-visual-note">
              {t("visual.note")}
              <textarea
                rows="2"
                maxlength="600"
                value={state.comment}
                onInput={(event) => set("comment", event.currentTarget.value)}
              />
            </label>
            <div class="gui-v2-visual-actions">
              <button
                class="gui-v2-button"
                type="button"
                disabled={!state.box || !state.comment.trim()}
                onClick={() => void add(false)}
              >
                {t("visual.add")}
              </button>
              <button
                class="gui-v2-button"
                type="button"
                disabled={!state.box || !state.comment.trim()}
                onClick={() => void add(true)}
              >
                {t("visual.prototype")}
              </button>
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
