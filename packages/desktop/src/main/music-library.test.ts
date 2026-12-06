import { expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMusicLibrary, type MusicRoot } from "./music-library"

test("selected music folders survive reopening, stream ranges and expose only matching local lyrics", async () => {
  const work = await mkdtemp(join(tmpdir(), "redspace-music-"))
  try {
    const folder = join(work, "Album"),
      disc = join(folder, "Disc 1")
    await mkdir(disc, { recursive: true })
    await writeFile(join(disc, "赤 #1.MP3"), "0123456789")
    await writeFile(join(disc, "赤 #1.LRC"), "[00:00.00]第一句")
    await writeFile(join(folder, "notes.constructor"), "notes")
    const outside = join(work, "outside.mp3")
    await writeFile(outside, "outside")
    let roots: MusicRoot[] = []
    const reopen = () =>
      createMusicLibrary(
        () => roots,
        (next) => {
          roots = next
        },
      )
    const library = reopen()
    const chosen = await library.add(folder)
    expect((await library.add(folder)).id).toBe(chosen.id)
    const [restored] = await reopen().list()
    expect(restored.tracks.map((row) => row.path)).toEqual(["Disc 1/赤 #1.MP3"])
    const { url, lyrics } = restored.tracks[0]
    const get = (range?: string) => library.serve(new Request(url, { headers: range ? { range } : {} }))
    expect(await (await get()).text()).toBe("0123456789")
    const middle = await get("bytes=2-5")
    expect(middle.status).toBe(206)
    expect(middle.headers.get("content-range")).toBe("bytes 2-5/10")
    expect(await middle.text()).toBe("2345")
    expect(await (await get("bytes=-2")).text()).toBe("89")
    expect((await get("bytes=20-")).status).toBe(416)
    expect((await library.serve(new Request(url, { method: "HEAD" }))).headers.get("content-length")).toBe("10")
    expect(new TextDecoder().decode(await library.lyrics(lyrics!))).toBe("[00:00.00]第一句")
    expect(await library.lyrics(url)).toBeUndefined()
    expect((await library.serve(new Request(lyrics!))).status).toBe(404)
    if (process.platform !== "win32") {
      await symlink(outside, join(disc, "escape.mp3"))
      expect((await library.serve(new Request(new URL("escape.mp3", url)))).status).toBe(404)
    }
    library.remove(restored.id)
    expect((await get()).status).toBe(404)
    expect(await readFile(join(disc, "赤 #1.MP3"), "utf8")).toBe("0123456789")
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
