import { expect, test } from "bun:test"
import { adoptBaby, type Baby } from "@redcode-ai/ui/token-baby"
import { render } from "solid-js/web"
import { CompanionCottage } from "./companion-cottage"
import { createWorkspacePet, WorkspacePetContext } from "./workspace-pet"

test("the cottage follows the local egg, hatch and pause without writing to the baby or activating the pet", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  let record: Baby | null = adoptBaby(10)
  let writes = 0
  let activations = 0
  let refresh!: () => Promise<void>
  const dispose = render(() => {
    const pet = createWorkspacePet(
      {
        baby: {
          read: async () => record,
          change: async () => {
            writes++
            return record
          },
          onChange: () => () => {},
        },
        update: async () => false,
        activate: () => {
          activations++
        },
        onClosed: () => () => {},
      },
      () => undefined,
      () => undefined,
    )
    refresh = pet.baby!.refresh
    return (
      <WorkspacePetContext.Provider value={pet}>
        <CompanionCottage residents={1} />
      </WorkspacePetContext.Provider>
    )
  }, root)
  try {
    await refresh()
    expect(root.querySelector(".cottage-egg")?.getAttribute("src")).toBe("/pet/bean-egg-0.svg")
    record = { ...record, warmth: 9000 }
    await refresh()
    expect(root.querySelector(".cottage-egg")?.getAttribute("src")).toBe("/pet/bean-egg-2.svg")
    record = { ...record, warmth: 12000, born: 42 }
    await refresh()
    root.querySelector<HTMLButtonElement>(".cottage-time button")!.click()
    const guests = root.querySelector<HTMLButtonElement>("button.cottage-guests")!
    for (let i = 0; i < 4; i++) guests.click()
    expect(guests.textContent).toContain("我也要上班")
    record = { ...record, detached: true }
    await refresh()
    expect(root.querySelector(".bean-duo, .cottage-egg, button.cottage-guests")).toBeNull()
    expect(root.querySelector(".cottage-chi")).not.toBeNull()
    record = { ...record, detached: false, paused: true }
    await refresh()
    expect(root.querySelector(".bean-duo, .cottage-egg")).toBeNull()
    expect(root.querySelector(".cottage-chi")).not.toBeNull()
    record = { ...record, paused: false }
    await refresh()
    expect(root.querySelector(".cottage-speech")).toBeNull()
    expect(root.querySelectorAll(".gui-v2-house-window[data-lit]")).toHaveLength(1)
    expect(writes).toBe(0)
    expect(activations).toBe(0)
  } finally {
    dispose()
    root.remove()
  }
})
