/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { DialogModel } from "@tui/component/dialog-model"
import { context as LocalContext } from "@tui/context/local"
import { mountBackgroundDialog } from "../../fixture/background-dialog"

test("model sections respect the catalog and search selects a favorite only once", async () => {
  const ref = (modelID: string) => ({ providerID: "redcode", modelID })
  const selected: unknown[] = []
  const model = {
    favorite: () => ["Zulu", "Alpha", "Gone", "OldFav", "Hidden-nano"].map(ref),
    recent: () => ["OldRecent", "Recent", "Zulu"].map(ref),
    current: () => ref("Recent"),
    set: (...args: unknown[]) => selected.push(args),
    variant: { list: () => [], selected: () => undefined },
  }
  const ids = ["Alpha", "Zulu", "Recent", "OldFav", "OldRecent", "Hidden-nano", "Bonus", "Basic"]
  const models = Object.fromEntries(
    ids.map((id) => {
      const status = id.startsWith("Old") ? "deprecated" : "active"
      return [id, { id, name: id, providerID: "redcode", status, cost: { input: id === "Bonus" ? 0 : 1 } }]
    }),
  )
  const provider = [
    { id: "redcode", name: "Red", models },
    { id: "opencode", name: "Zen", models: { First: { id: "First", name: "First", providerID: "opencode" } } },
  ]
  const modal = await mountBackgroundDialog(
    () => (
      <LocalContext.Provider value={{ model } as never}>
        <DialogModel />
      </LocalContext.Provider>
    ),
    {},
    { data: { provider, provider_next: { all: [] } }, ensureProviderList() {} },
  )
  try {
    const frame = await modal.paint()
    expect(frame.match(/Zulu|Alpha|Recent|Old|Hidden|Gone|First|Bonus|Basic|Free/g)?.join(" ")).toBe(
      "Zulu Alpha Recent First Bonus Free Basic",
    )
    await modal.app.mockInput.typeText("zul")
    const result = await modal.until(() => modal.app.captureCharFrame().includes("(收藏)"))
    expect(result.match(/Zulu|Alpha|Recent/g)).toEqual(["Zulu"])
    modal.app.mockInput.pressEnter()
    expect(selected).toEqual([[ref("Zulu"), { recent: true }]])
  } finally {
    modal.app.renderer.destroy()
  }
})
