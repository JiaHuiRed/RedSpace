import { expect, test } from "bun:test"
import { imageSaveMenu } from "./image-save-menu"

function menu(srcURL: string) {
  const commands: string[] = []
  const downloads: string[] = []
  const frame = { send: (name: string) => commands.push(name) }
  const contents = {
    mainFrame: frame,
    isDestroyed: () => false,
    downloadURL: (url: string) => downloads.push(url),
  }
  const args = [
    {},
    { mediaType: "image", hasImageContents: true, srcURL, frame },
    { webContents: contents },
    {},
  ] as unknown as Parameters<typeof imageSaveMenu>
  const [item] = imageSaveMenu(...args)
  expect(item?.enabled).toBe(true)
  return { commands, downloads, contents, click: item!.click as () => void }
}

test("an omitted image URL uses the source frame instead of starting an empty download", () => {
  for (const url of ["", "data:image/png;base64,AA==", "blob:oc://renderer/sample"]) {
    const save = menu(url)
    save.click()
    expect(save.commands).toEqual(["save-context-image"])
    expect(save.downloads).toEqual([])
  }
})

test("a replaced frame or closed window cannot save a different image", () => {
  const inline = menu("")
  inline.contents.mainFrame = { ...inline.contents.mainFrame }
  inline.click()
  expect(inline.commands).toEqual([])
  const url = "https://media.example/picture.png"
  const remote = menu(url)
  remote.click()
  remote.contents.isDestroyed = () => true
  remote.click()
  expect(remote.downloads).toEqual([url])
  expect(remote.commands).toEqual([])
})
