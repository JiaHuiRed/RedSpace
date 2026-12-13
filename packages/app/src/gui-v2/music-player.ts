import { createEffect, createSignal, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { musicMime, type MusicFolder, type MusicLibrary } from "./music-files"
import { musicURL, resolveMusicLink } from "./music-link"
import { decodeLyrics, lyricAt, lyricKey, lyricLimit, parseLyrics, type LyricLine } from "./music-lyrics"

export const playModes = ["order", "repeat", "one", "shuffle"] as const
export type PlayMode = (typeof playModes)[number]
type TrackFile = { path: string; url?: string; file?: File; lyrics?: string; lyricFile?: File }
type Folder = Omit<MusicFolder, "tracks"> & { tracks: TrackFile[] }
type Track = TrackFile & { id: string; title: string; source: string; folderID?: string }
const prefsKey = "RedSpace.gui-v2.music.v1"
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
function savedPrefs() {
  try {
    return JSON.parse(localStorage.getItem(prefsKey) ?? "{}") ?? {}
  } catch {
    return {}
  }
}

export function createMusicPlayer(library?: MusicLibrary) {
  const prefs = savedPrefs()
  const [state, set] = createStore({
    folders: [] as Folder[],
    links: [] as Track[],
    view: undefined as "sessions" | "music" | undefined,
    id: typeof prefs.id === "string" ? prefs.id : "",
    mode: (playModes.includes(prefs.mode) ? prefs.mode : "repeat") as PlayMode,
    volume: typeof prefs.volume === "number" && prefs.volume >= 0 && prefs.volume <= 1 ? prefs.volume : 0.65,
    elapsed: 0,
    duration: 0,
    playing: false,
    pending: false,
    loading: false,
    picking: false,
    linking: false,
    error: undefined as "readError" | "playError" | "invalidLink" | "linkError" | undefined,
  })
  const localTracks = createMemo<Track[]>(() =>
    state.folders.flatMap((folder) =>
      folder.tracks
        .map((file) => ({
          ...file,
          id: folder.id + "/" + file.path,
          title: (file.path.split("/").pop() ?? file.path).replace(/\.[^.]+$/, ""),
          source: folder.name,
          folderID: folder.id,
        }))
        .sort((a, b) => collator.compare(a.path, b.path)),
    ),
  )
  const tracks = createMemo(() => localTracks().concat(state.links))
  const current = createMemo(() => tracks().find((track) => track.id === state.id) ?? tracks()[0])
  const [lines, setLines] = createSignal<LyricLine[]>([])
  const lyric = createMemo(() => lyricAt(lines(), state.elapsed))
  createEffect(() => {
    const track = current()
    let live = true
    onCleanup(() => {
      live = false
    })
    setLines([])
    const file = track?.lyricFile
    const content =
      file && file.size <= lyricLimit
        ? file.arrayBuffer().then((buf) => new Uint8Array(buf))
        : track?.lyrics && library
          ? library.lyrics(track.lyrics)
          : undefined
    if (content)
      void content
        .then((bytes) => {
          if (live && bytes && bytes.byteLength <= lyricLimit) setLines(parseLyrics(decodeLyrics(bytes)))
        })
        .catch(() => {})
  })
  let media: HTMLAudioElement | undefined
  let picker: HTMLInputElement | undefined
  let loadedID: string | undefined
  let objectURL: string | undefined
  let generation = 0
  let disposed = false
  let loaded = false
  let initialRead: Promise<void> | undefined
  let linkRequest: AbortController | undefined
  let linkID = 0
  let bag: string[] = []
  let history: string[] = []
  let resumeAt = Number.isFinite(prefs.elapsed) && prefs.elapsed > 0 ? (prefs.elapsed as number) : 0

  function save() {
    try {
      // Signed URLs are temporary. Neither the link nor its playback position
      // belongs to the next window's local library.
      const remote = state.links.some((track) => track.id === state.id)
      localStorage.setItem(
        prefsKey,
        JSON.stringify({
          id: remote ? "" : state.id,
          mode: state.mode,
          volume: state.volume,
          elapsed: remote ? 0 : loadedID ? media?.currentTime || 0 : resumeAt,
        }),
      )
    } catch {
      /* storage can be disabled */
    }
  }
  function release() {
    cancelLink()
    ++generation
    loadedID = undefined
    if (media?.hasAttribute("src")) {
      media.onended = media.onerror = null
      media.pause()
      media.removeAttribute("src")
      media.load()
    }
    if (objectURL) URL.revokeObjectURL(objectURL)
    objectURL = undefined
    set({ playing: false, pending: false, elapsed: 0, duration: 0 })
  }
  function load(refresh = false) {
    if (!library || (loaded && !refresh)) return Promise.resolve()
    if (initialRead) return initialRead
    set({ loading: true, error: undefined })
    initialRead = library
      .list()
      .then((folders) => {
        if (disposed) return
        set("folders", folders)
        loaded = true
      })
      .catch(() => {
        if (!disposed) set("error", "readError")
      })
      .finally(() => {
        initialRead = undefined
        if (!disposed) set("loading", false)
      })
    return initialRead
  }
  function replaceFolder(folder: Folder) {
    const existing = state.folders.findIndex((item) => item.id === folder.id)
    if (existing < 0) set("folders", (rows) => [...rows, folder])
    else set("folders", existing, folder)
    bag = []
    if (loadedID && !tracks().some((track) => track.id === loadedID)) release()
  }
  async function add() {
    if (state.picking) return
    set("error", undefined)
    if (!library) {
      picker?.click()
      return
    }
    set("picking", true)
    try {
      await load()
      const folder = await library.choose()
      if (folder && !disposed) replaceFolder(folder)
    } catch {
      if (!disposed) set("error", "readError")
    } finally {
      if (!disposed) set("picking", false)
    }
  }
  function importFiles(files: FileList | readonly File[]) {
    const items = Array.from(files)
    if (!items.length) return
    const root = items[0].webkitRelativePath?.split("/")[0] || items[0].name
    const lyrics = new Map(
      items
        .filter((file) => /\.lrc$/i.test(file.name))
        .map((file) => [lyricKey(file.webkitRelativePath || file.name), file]),
    )
    const audio = items
      .filter((file) => musicMime(file.name))
      .map((file) => ({
        path: file.webkitRelativePath?.split("/").slice(1).join("/") || file.name,
        file,
        lyricFile: lyrics.get(lyricKey(file.webkitRelativePath || file.name)),
      }))
    // A browser does not expose absolute paths. Match a reselected folder by its files,
    // so two unrelated folders with the same display name can coexist.
    const candidates = new Map(audio.map((item) => [item.path, item.file]))
    const same = state.folders.find(
      (folder) =>
        folder.name === root &&
        ((!folder.tracks.length && !audio.length) ||
          folder.tracks.some((item) => {
            const file = candidates.get(item.path)
            return !!file && file.size === item.file?.size && file.lastModified === item.file.lastModified
          })),
    )
    replaceFolder({
      id: same?.id ?? "web-" + crypto.getRandomValues(new Uint32Array(3)).join("-"),
      name: root,
      tracks: audio,
    })
  }
  function cancelLink() {
    linkRequest?.abort()
    linkRequest = undefined
    set("linking", false)
    if (state.error === "invalidLink" || state.error === "linkError") set("error", undefined)
  }
  async function addLink(value: string) {
    cancelLink()
    const input = musicURL(value)
    if (!input) {
      set("error", "invalidLink")
      return false
    }
    const request = new AbortController()
    linkRequest = request
    set({ linking: true, error: undefined })
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
    const url = await resolveMusicLink(input, signal).catch(() => undefined)
    if (request.signal.aborted) return false
    linkRequest = undefined
    set("linking", false)
    if (!url) {
      set("error", "linkError")
      return false
    }
    let track = state.links.find((item) => item.url === url.href)
    if (!track) {
      const name = url.pathname.split("/").pop() || url.hostname
      let path = name
      try {
        path = decodeURIComponent(name)
      } catch {
        // A usable URL may contain a literal percent sign.
      }
      track = {
        id: `link-${++linkID}`,
        url: url.href,
        source: url.host,
        path,
        title: musicMime(path) ? path.replace(/\.[^.]+$/, "") : path,
      }
      set("links", state.links.length, track)
    }
    bag = []
    history = []
    void play(track)
    return true
  }
  async function remove(id: string) {
    try {
      const link = state.links.some((track) => track.id === id)
      if (library && !link) await library.remove(id)
      if (disposed) return
      const track = current()
      if ((track?.folderID ?? track?.id) === id) {
        release()
        set("id", "")
        resumeAt = 0
        save()
      }
      if (link) set("links", (rows) => rows.filter((item) => item.id !== id))
      else set("folders", (rows) => rows.filter((folder) => folder.id !== id))
      bag = []
      set("error", undefined)
    } catch {
      if (!disposed) set("error", "readError")
    }
  }

  function playError() {
    set({ playing: false, pending: false, error: "playError" })
  }
  async function play(track = current(), restart = false, skipped?: Set<string>) {
    if (!track || !media) return
    cancelLink()
    if (loadedID !== track.id) {
      const resume = state.id === track.id ? resumeAt : 0
      release()
      resumeAt = resume
      loadedID = track.id
      set("id", track.id)
      media.src = track.file ? (objectURL = URL.createObjectURL(track.file)) : track.url!
    }
    if (restart || media.ended) media.currentTime = 0
    const run = ++generation
    // A media error can also reject play(). Only the first failure owns the next step.
    function fail(unavailable: boolean) {
      if (run !== generation) return
      const failed = ++generation
      if (!unavailable || !skipped || state.mode === "one") return playError()
      skipped.add(track.id)
      set({ playing: false, pending: true })
      queueMicrotask(() => {
        if (failed === generation) step(1, true, skipped)
      })
    }
    media.onended = () => {
      if (run === generation && media?.ended) step(1, true)
    }
    media.onerror = () => {
      if (media?.error) fail(media.error.code !== media.error.MEDIA_ERR_ABORTED)
    }
    set({ pending: true, error: undefined })
    try {
      await media.play()
    } catch (error) {
      const name = error instanceof Error ? error.name : undefined
      fail(name !== "AbortError" && name !== "NotAllowedError" && name !== "SecurityError")
    } finally {
      if (run === generation && !disposed) set("pending", false)
    }
  }
  function toggle() {
    cancelLink()
    if (state.playing || state.pending) {
      ++generation
      media?.pause()
      set({ playing: false, pending: false })
      save()
    } else void play()
  }
  function step(direction: number, ended = false, skipped?: Set<string>) {
    const queue = tracks()
    const active = current()
    if (!active || !queue.length) return
    if (ended && state.mode === "one") return void play(active, true)
    const index = queue.findIndex((track) => track.id === active.id)
    if (ended && state.mode === "order" && index === queue.length - 1) {
      if (skipped) return playError()
      set({ playing: false, pending: false })
      resumeAt = 0
      if (media) media.currentTime = 0
      save()
      return
    }
    let next = queue[(index + direction + queue.length) % queue.length]
    if (state.mode === "shuffle" && queue.length > 1) {
      if (direction < 0) {
        const last = history.pop()
        const previous = queue.find((track) => track.id === last)
        if (previous) next = previous
        bag = bag.filter((id) => id !== next.id && id !== active.id)
        bag.push(active.id)
      } else {
        if (!bag.length) {
          bag = queue.filter((track) => track.id !== active.id && !skipped?.has(track.id)).map((track) => track.id)
          for (let i = bag.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            ;[bag[i], bag[j]] = [bag[j], bag[i]]
          }
        }
        const id = bag.pop()
        next = queue.find((track) => track.id === id) ?? next
        if (!skipped) history = [...history.slice(1 - queue.length), active.id]
      }
    }
    if (skipped?.has(next.id)) return playError()
    void play(next, true, ended ? skipped ?? new Set() : undefined)
  }
  function select(track: Track) {
    if (track.id === loadedID) return toggle()
    bag = []
    history = []
    void play(track)
  }
  function setMode(mode: PlayMode) {
    set("mode", mode)
    bag = []
    history = []
    save()
  }
  function volume(value: number) {
    if (media) media.volume = value
    set("volume", value)
    save()
  }
  function seek(value: number) {
    if (!media || !state.duration || !Number.isFinite(value)) return
    media.currentTime = Math.max(0, Math.min(state.duration, value))
    set("elapsed", media.currentTime)
    save()
  }
  function attach(node: HTMLAudioElement) {
    media = node
    media.volume = state.volume
    node.onloadedmetadata = () => {
      if (!loadedID) return
      set("duration", Number.isFinite(node.duration) ? node.duration : 0)
      if (resumeAt > 0 && state.duration > resumeAt) node.currentTime = resumeAt
      resumeAt = 0
    }
    node.ontimeupdate = () => {
      if (loadedID) set("elapsed", node.currentTime)
    }
    node.onplaying = () => {
      if (!loadedID || node.paused) return
      if (!state.playing && !state.pending) return node.pause()
      set({ playing: true, pending: false })
    }
    node.onpause = () => {
      if (node.paused) {
        set("playing", false)
        if (loadedID) save()
      }
    }
  }
  onMount(() => {
    window.addEventListener("pagehide", save)
  })
  onCleanup(() => {
    disposed = true
    window.removeEventListener("pagehide", save)
    save()
    release()
  })
  return {
    state,
    tracks,
    current,
    lyric,
    setView: (value: "sessions" | "music") => set("view", value),
    load,
    add,
    addLink,
    cancelLink,
    importFiles,
    remove,
    play: select,
    toggle,
    step,
    setMode,
    volume,
    seek,
    attach,
    bindPicker: (node: HTMLInputElement) => {
      picker = node
    },
  }
}
export type MusicPlayer = ReturnType<typeof createMusicPlayer>
