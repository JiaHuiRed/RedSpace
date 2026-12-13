import { afterEach, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createMusicPlayer, type PlayMode } from "./music-player"

let dispose: () => void
afterEach(() => {
  dispose()
  localStorage.removeItem("RedSpace.gui-v2.music.v1")
})

async function playlist(mode: PlayMode) {
  const player = createRoot((stop) => {
    dispose = stop
    return createMusicPlayer({
      list: async () => [{ id: "disc", name: "Music", tracks: ["A", "B", "C"].map((url) => ({ path: url, url })) }],
      choose: async () => undefined,
      remove: async () => {},
      lyrics: async () => undefined,
    })
  })
  await player.load()
  player.setMode(mode)
  const attempts: string[] = []
  let pending: PromiseWithResolvers<void>
  const audio = {
    src: "",
    paused: true,
    ended: false,
    error: undefined as { code: number } | undefined,
    onended() {},
    onerror() {},
    onplaying() {},
    hasAttribute: () => !!audio.src,
    removeAttribute: () => {
      audio.src = ""
    },
    load() {
      audio.error = undefined
    },
    pause() {
      audio.paused = true
    },
    play() {
      attempts.push(audio.src)
      audio.paused = audio.ended = false
      pending = Promise.withResolvers<void>()
      return pending.promise
    },
  }
  player.attach(audio as unknown as HTMLAudioElement)
  player.play(player.tracks()[0]!)
  audio.onplaying()
  pending!.resolve()
  await Promise.resolve()
  function end() {
    audio.ended = audio.paused = true
    audio.onended()
  }
  async function fail(event = false, name = "NotSupportedError") {
    const attempt = pending
    if (event) {
      audio.error = { code: 4 }
      audio.onerror()
    }
    attempt.reject(new DOMException("failed", name))
    await Promise.resolve()
    await Promise.resolve()
  }
  return { player, audio, attempts, end, fail }
}

test("autoplay skips a broken track once when error and play rejection both arrive", async () => {
  const { player, audio, attempts, end, fail } = await playlist("order")
  end()
  await fail(true)
  expect(attempts).toEqual(["A", "B", "C"])
  audio.onplaying()
  expect(player.state.playing).toBe(true)
  expect(player.state.error).toBeUndefined()
})

const attemptsByMode = { one: ["A"], order: ["B", "C"], repeat: ["A", "B", "C"], shuffle: ["A", "B", "C"] }
for (const mode of ["repeat", "shuffle", "order", "one"] as const) {
  test(`autoplay stops on an unavailable queue in ${mode} mode`, async () => {
    const { player, attempts, end, fail } = await playlist(mode)
    end()
    const expected = attemptsByMode[mode]
    for (let i = 0; i < expected.length && player.state.pending; i++) await fail()
    expect(attempts.slice(1).sort()).toEqual(expected)
    expect(player.state.pending).toBe(false)
    expect(player.state.error).toBe("playError")
  })
}

test("shuffle history skips broken songs when going back", async () => {
  const { player, audio, attempts, end, fail } = await playlist("shuffle")
  end()
  await fail()
  audio.onplaying()
  expect(new Set(attempts).size).toBe(3)
  player.step(-1)
  expect(attempts[3]).toBe("A")
})

test("a manual skip or a blocked play never searches the queue", async () => {
  const { player, attempts, end, fail } = await playlist("repeat")
  player.step(1)
  await fail(true)
  expect(attempts).toEqual(["A", "B"])
  expect(player.state.error).toBe("playError")
  player.play(player.tracks()[0]!)
  end()
  await fail(false, "NotAllowedError")
  expect(attempts).toEqual(["A", "B", "A", "B"])
  expect(player.state.error).toBe("playError")
})

test("pause cancels autoplay even if playing, error and ended arrive late", async () => {
  const { player, audio, attempts, end, fail } = await playlist("repeat")
  end()
  player.toggle()
  audio.paused = false
  audio.onplaying()
  expect(audio.paused).toBe(true)
  await fail(true)
  end()
  expect(attempts).toEqual(["A", "B"])
  expect(player.state.playing || player.state.pending).toBe(false)
  expect(player.state.error).toBeUndefined()
})
