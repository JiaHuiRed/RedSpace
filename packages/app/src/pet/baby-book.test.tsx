import { expect, test } from "bun:test"
import { adoptBaby, teachBaby, type Baby } from "@redcode-ai/ui/token-baby"
import { render } from "solid-js/web"
import { BabyBook } from "./baby-book"
import { createBabyController } from "./baby-controller"

test("the independent mode keeps the mailbox and can bring the same companion back", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  let record: Baby | null = { ...adoptBaby(10), warmth: 12000, born: 30, bond: 12 }
  const dispose = render(() => {
    const controller = createBabyController({
      read: async () => record,
      change: async (action) => (record = teachBaby(record, action, 50)),
      onChange: () => () => {},
    })
    return <BabyBook controller={controller} petEnabled={true} />
  }, root)
  const click = async (selector: string) => {
    root.querySelector<HTMLButtonElement>(selector)!.click()
    await Promise.resolve()
    await Promise.resolve()
  }
  try {
    await click(".bean-entry")
    expect(root.querySelector(".bean-theater")).not.toBeNull()
    await click(".bean-routing button")
    expect(record?.detached).toBe(true)
    expect(root.querySelector(".bean-theater")).toBeNull()
    expect(root.querySelector(".bean-post-entry")).not.toBeNull()
    expect(root.querySelector(".bean-routing button")?.textContent).toBe("接回内置")
    await click(".bean-routing button")
    expect(root.querySelector(".bean-theater")).not.toBeNull()
    expect(record?.adopted).toBe(10)
    expect(record?.bond).toBe(12)
  } finally {
    dispose()
    root.remove()
  }
})
