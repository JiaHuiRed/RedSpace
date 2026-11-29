import { describe, expect, test } from "bun:test"
import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { BasicTool, GenericTool, type BasicToolProps } from "@redcode-ai/ui/basic-tool"

function mountTool(props: Partial<BasicToolProps> = {}) {
  const counts = { created: 0, disposed: 0 }
  function Body() {
    counts.created++
    onCleanup(() => counts.disposed++)
    return <div data-test-body>Tool details</div>
  }
  const host = document.createElement("div")
  document.body.appendChild(host)
  // HappyDOM omits these computed defaults used by Kobalte presence and Motion sizing.
  const style = document.createElement("style")
  style.textContent = '[data-slot="collapsible-content"] { animation-name: none; padding: 0; }'
  document.head.appendChild(style)
  const dispose = render(
    () => (
      <BasicTool icon="mcp" trigger={{ title: "Tool" }} {...props}>
        <Body />
      </BasicTool>
    ),
    host,
  )
  return {
    host,
    counts,
    toggle: () => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
    bodies: () => host.querySelectorAll("[data-test-body]").length,
    dispose: () => {
      dispose()
      host.remove()
      style.remove()
    },
  }
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

async function until(check: () => boolean) {
  const deadline = performance.now() + 2_000
  while (!check()) {
    if (performance.now() >= deadline) throw new Error("Tool animation did not settle")
    await Bun.sleep(10)
  }
}

describe("BasicTool body lifecycle", () => {
  test("closed panels create no body and each manual opening mounts exactly one", () => {
    const tool = mountTool()
    try {
      expect(tool.counts).toEqual({ created: 0, disposed: 0 })
      expect(tool.bodies()).toBe(0)
      for (let opened = 1; opened <= 3; opened++) {
        tool.toggle()
        expect(tool.counts).toEqual({ created: opened, disposed: opened - 1 })
        expect(tool.bodies()).toBe(1)
        tool.toggle()
        expect(tool.counts).toEqual({ created: opened, disposed: opened })
        expect(tool.bodies()).toBe(0)
      }
    } finally {
      tool.dispose()
    }
    expect(tool.counts.created).toBe(tool.counts.disposed)
  })

  test("default-open bodies mount once and deferred bodies cancel a pending mount when closed", async () => {
    const immediate = mountTool({ defaultOpen: true })
    const deferred = mountTool({ defaultOpen: true, defer: true })
    try {
      expect(immediate.counts).toEqual({ created: 1, disposed: 0 })
      expect(immediate.bodies()).toBe(1)
      expect(deferred.counts).toEqual({ created: 0, disposed: 0 })
      deferred.toggle()
      await nextFrame()
      await nextFrame()
      expect(deferred.counts).toEqual({ created: 0, disposed: 0 })
      deferred.toggle()
      expect(deferred.counts.created).toBe(0)
      await nextFrame()
      expect(deferred.counts).toEqual({ created: 1, disposed: 0 })
      expect(deferred.bodies()).toBe(1)
    } finally {
      immediate.dispose()
      deferred.dispose()
    }
    expect(immediate.counts).toEqual({ created: 1, disposed: 1 })
    expect(deferred.counts).toEqual({ created: 1, disposed: 1 })
  })

  test("animated panels retain one body during closing and release it when closing finishes", async () => {
    const tool = mountTool({ animated: true })
    try {
      expect(tool.counts.created).toBe(0)
      tool.toggle()
      expect(tool.counts).toEqual({ created: 1, disposed: 0 })
      expect(tool.bodies()).toBe(1)
      await until(() => tool.host.querySelector<HTMLDivElement>("[data-animated]")?.style.overflow === "visible")
      tool.toggle()
      expect(tool.counts.disposed).toBe(0)
      tool.toggle()
      expect(tool.counts).toEqual({ created: 1, disposed: 0 })
      await until(() => tool.host.querySelector<HTMLDivElement>("[data-animated]")?.style.overflow === "visible")
      expect(tool.bodies()).toBe(1)
      tool.toggle()
      await until(() => tool.counts.disposed === 1)
      expect(tool.bodies()).toBe(0)
      tool.toggle()
      expect(tool.counts).toEqual({ created: 2, disposed: 1 })
      expect(tool.bodies()).toBe(1)
    } finally {
      tool.dispose()
    }
    expect(tool.counts).toEqual({ created: 2, disposed: 2 })
  })

  test("generic tools advertise details only when their output or view has content", () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const [state, setState] = createStore<{ output: string; metadata?: Record<string, unknown> }>({ output: "  " })
    const dispose = render(() => <GenericTool tool="example" output={state.output} metadata={state.metadata} />, host)
    const arrow = () => host.querySelector('[data-slot="collapsible-arrow"]')
    try {
      expect(arrow()).toBeNull()
      setState("output", "Details")
      expect(arrow()).not.toBeNull()
      expect(host.querySelector('[data-component="markdown"]')).toBeNull()
      setState("output", "")
      expect(arrow()).toBeNull()
      setState("metadata", { view: { sections: [{ type: "items", items: ["Result"] }] } })
      expect(arrow()).not.toBeNull()
      expect(host.querySelector('[data-component="tool-output"]')).toBeNull()
    } finally {
      dispose()
      host.remove()
    }
  })
})
