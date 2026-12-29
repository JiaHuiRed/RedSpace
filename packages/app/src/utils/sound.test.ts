import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { SOUND_OPTIONS, soundSrc } from "./sound"

test("sound IDs correspond exactly to the available AAC files", async () => {
  const files = await readdir(new URL("../../../ui/src/assets/audio/", import.meta.url))
  expect(SOUND_OPTIONS.map(({ id }) => `${id}.aac`).sort()).toEqual(
    files.filter((file) => file.endsWith(".aac")).sort(),
  )
})

test("unknown sound IDs do not trigger asset loading", async () => {
  for (const id of [undefined, "", "none", "constructor", "__proto__", "../audio/alert-01", "alert-01.aac"]) {
    expect(await soundSrc(id)).toBeUndefined()
  }
  // @ts-expect-error Invalid persisted values must not coerce to a valid filename.
  expect(await soundSrc(["alert-01"])).toBeUndefined()
})
