import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import { createV2Tooltip } from "./v2-tooltip"

const label = "240,644 / 1,000,000 · 24%"

function Probe(props: { delay?: number }) {
  const tip = createV2Tooltip({ label: () => label, delay: props.delay })
  return (
    <div>
      <button type="button" {...tip.trigger}>
        ring
      </button>
      {tip.tooltip()}
    </div>
  )
}

function mount(ui: () => unknown) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(ui as never, root)
  return { root, dispose }
}

/** 按触发器自己的 aria-describedby 找气泡，避免并行测试里 document 上的其他实例干扰。 */
function bubbleFor(trigger: HTMLElement) {
  const id = trigger.getAttribute("aria-describedby")
  return id ? document.getElementById(id) : null
}

/** happy-dom 的 focus() 不保证派发冒泡的 focusin；显式补一次，测的是同一个处理器。 */
function focusIn(trigger: HTMLElement) {
  trigger.focus()
  trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))
}

async function waitFor(assertion: () => boolean, message: string) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${message}`)
}

test("hover shows the themed tooltip and pointer leave hides it", async () => {
  const view = mount(() => <Probe delay={0} />)
  try {
    const trigger = view.root.querySelector("button")!
    expect(bubbleFor(trigger) === null).toBe(true)
    trigger.dispatchEvent(new PointerEvent("pointerenter"))
    await waitFor(() => bubbleFor(trigger) !== null, "tooltip on hover")
    const bubble = bubbleFor(trigger)!
    expect(bubble.textContent).toBe(label)
    expect(bubble.getAttribute("role")).toBe("tooltip")
    trigger.dispatchEvent(new PointerEvent("pointerleave"))
    await waitFor(() => bubbleFor(trigger) === null, "tooltip hidden on leave")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("keyboard focus shows immediately, Escape hides, and the trigger keeps its own click semantics", async () => {
  let clicks = 0
  const view = mount(() => {
    const tip = createV2Tooltip({ label: () => label })
    return (
      <div>
        <button
          type="button"
          {...tip.trigger}
          onClick={() => {
            clicks += 1
          }}
        >
          ring
        </button>
        {tip.tooltip()}
      </div>
    )
  })
  try {
    const trigger = view.root.querySelector("button")!
    focusIn(trigger)
    await waitFor(() => bubbleFor(trigger) !== null, "tooltip on focus")
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await waitFor(() => bubbleFor(trigger) === null, "tooltip hidden on Escape")
    trigger.click()
    expect(clicks).toBe(1)
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("removing an open trigger takes the tooltip with it", async () => {
  const view = mount(() => <Probe delay={0} />)
  try {
    const trigger = view.root.querySelector("button")!
    trigger.dispatchEvent(new PointerEvent("pointerenter"))
    await waitFor(() => bubbleFor(trigger) !== null, "tooltip on hover")
    const id = bubbleFor(trigger)!.id
    trigger.remove()
    await waitFor(() => document.getElementById(id) === null, "tooltip removed with trigger")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("focus caused by a pointer press does not raise the tooltip", async () => {
  const view = mount(() => <Probe />)
  try {
    const trigger = view.root.querySelector("button")!
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
    focusIn(trigger)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(bubbleFor(trigger) === null).toBe(true)
    trigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    trigger.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
    focusIn(trigger)
    await waitFor(() => bubbleFor(trigger) !== null, "tooltip after keyboard focus")
  } finally {
    view.dispose()
    view.root.remove()
  }
})
