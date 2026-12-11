import { afterEach, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { t } from "./strings"
import { VISUAL_PROTOTYPE_REQUEST, WebQaAnnotation, type VisualFrame, type WebQaNote } from "./webqa-annotation"

const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

function button(label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((node) => node.textContent === label)!
}

function mount() {
  const before = { jpeg: btoa("first frame"), location: "http://localhost/preview", revision: 1 }
  const [frame, setFrame] = createSignal<VisualFrame>(before)
  const added: WebQaNote[] = []
  cleanups.push(
    render(
      () => (
        <WebQaAnnotation
          frame={frame()}
          alt="Live"
          waiting="Loading"
          add={(note) => {
            added.push(note)
            return true
          }}
        />
      ),
      document.body,
    ),
  )
  const dimensions = () =>
    Object.defineProperties(document.querySelector("img")!, {
      naturalWidth: { configurable: true, value: 1000 },
      naturalHeight: { configurable: true, value: 500 },
    })
  dimensions()
  button(t("visual.annotate")).click()
  const canvas = document.querySelector<HTMLElement>("[data-component=visual-selection]")!
  canvas.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: 1000,
    height: 500,
    right: 1000,
    bottom: 500,
    toJSON() {},
  })
  canvas.setPointerCapture = () => {}
  function draw(x = 10, y = 10, w = 100, h = 50) {
    canvas.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: x, clientY: y, bubbles: true }),
    )
    canvas.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: x + w, clientY: y + h, bubbles: true }),
    )
    canvas.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: x + w, clientY: y + h, bubbles: true }))
  }
  function comment(value: string) {
    const input = document.querySelector<HTMLTextAreaElement>("textarea")!
    input.value = value
    input.dispatchEvent(new Event("input", { bubbles: true }))
  }
  return { added, before, setFrame, dimensions, canvas, draw, comment }
}

test("one frozen image carries several edited, numbered annotations into a single draft entry", async () => {
  const h = mount()
  h.draw(10, 20)
  h.comment("First issue")
  h.draw(400, 100, 200, 80)
  h.comment("Second issue")
  expect(document.querySelectorAll(".gui-v2-visual-box")).toHaveLength(2)
  document.querySelector<HTMLButtonElement>("[data-action=visual-select-note]")!.click()
  h.comment("Edited first issue")
  h.setFrame({ jpeg: btoa("new frame"), location: h.before.location, revision: 2 })
  expect(h.added).toHaveLength(0)
  button(t("visual.add")).click()
  expect(h.added).toHaveLength(1)
  expect(h.added[0].text).toContain("共 2 处")
  expect(h.added[0].text).toContain("#1 框选 [x, y, 宽, 高]：10, 20, 100, 50\n批注：Edited first issue")
  expect(h.added[0].text).toContain("#2 框选 [x, y, 宽, 高]：400, 100, 200, 80\n批注：Second issue")
  expect(h.added[0].file.name).toBe("webqa-before.jpg")
  expect(await h.added[0].file.text()).toBe("first frame")
  expect(document.querySelector("[data-component=visual-selection]")).toBeNull()
  h.dimensions()
  button(t("visual.compare")).click()
  expect(document.querySelectorAll("[data-component=visual-comparison] img")).toHaveLength(2)
})

test("removing and redrawing a note preserves comments and sends consecutive numbers", () => {
  const h = mount()
  h.draw()
  h.comment("Remove this")
  h.draw(200, 200)
  h.comment("Keep this")
  document.querySelector<HTMLButtonElement>("[data-action=visual-remove-note]")!.click()
  document.querySelector<HTMLButtonElement>("[data-action=visual-redraw-note]")!.click()
  h.draw(500, 300, 150, 100)
  expect(document.querySelectorAll(".gui-v2-visual-box")).toHaveLength(1)
  expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Keep this")
  button(t("visual.prototype")).click()
  expect(h.added[0].text).toContain("#1 框选 [x, y, 宽, 高]：500, 300, 150, 100\n批注：Keep this")
  expect(h.added[0].text).not.toContain("#2")
  expect(h.added[0].text).toContain(VISUAL_PROTOTYPE_REQUEST)
})

test("incomplete notes cannot be submitted and the frozen frame has a bounded number of notes", () => {
  const h = mount()
  h.draw()
  expect(button(t("visual.add")).disabled).toBe(true)
  h.comment("Ready")
  expect(button(t("visual.add")).disabled).toBe(false)
  for (let n = 1; n < 12; n++) {
    h.draw(n * 5, n * 5)
    h.comment(`Note ${n + 1}`)
  }
  h.draw(500, 100)
  expect(document.querySelectorAll(".gui-v2-visual-box")).toHaveLength(12)
  expect(document.body.textContent).toContain(t("visual.limit"))
  document.querySelector<HTMLButtonElement>("[data-action=visual-remove-note]")!.click()
  h.draw(500, 100)
  expect(document.querySelectorAll(".gui-v2-visual-box")).toHaveLength(12)
  expect(button(t("visual.add")).disabled).toBe(true)
})
