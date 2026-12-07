import { Icon } from "@redcode-ai/ui/icon"
import { onMount, createMemo, createSignal, onCleanup, For, Show } from "solid-js"
import { guiV2Locale } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { playModes, type MusicPlayer } from "./music-player"
import "./music-panel.css"

const messages = {
  zh: {
    music: "本地音乐",
    toMusic: "切换到音乐",
    toSessions: "切换到会话",
    add: "添加音乐目录",
    empty: "选一个音乐目录",
    hint: "包含子目录中的 MP3、FLAC、WAV 等音频。",
    queue: "播放队列",
    folders: "音乐目录",
    remove: "移除目录",
    unavailable: "目录不可用",
    noAudio: "目录中没有支持的音频",
    play: "播放",
    pause: "暂停",
    previous: "上一首",
    next: "下一首",
    order: "顺序播放",
    repeat: "列表循环",
    one: "单曲循环",
    shuffle: "随机播放",
    seek: "播放进度",
    volume: "音量",
    filter: "查找歌曲",
    more: "显示更多",
    noMatches: "没有匹配的歌曲",
    readError: "无法读取音乐目录",
    retry: "重试",
    playError: "无法播放这首歌，可重新选择或切到下一首",
    loading: "正在读取目录…",
  },
  en: {
    music: "Local music",
    toMusic: "Switch to music",
    toSessions: "Switch to sessions",
    add: "Add music folder",
    empty: "Choose a music folder",
    hint: "Includes MP3, FLAC, WAV and other audio in subfolders.",
    queue: "Play queue",
    folders: "Music folders",
    remove: "Remove folder",
    unavailable: "Folder unavailable",
    noAudio: "No supported audio in these folders",
    play: "Play",
    pause: "Pause",
    previous: "Previous track",
    next: "Next track",
    order: "Play in order",
    repeat: "Repeat all",
    one: "Repeat one",
    shuffle: "Shuffle",
    seek: "Seek",
    volume: "Volume",
    filter: "Find a track",
    more: "Show more",
    noMatches: "No matching tracks",
    readError: "Could not read the music folder",
    retry: "Retry",
    playError: "Cannot play this track. Retry or skip to the next one.",
    loading: "Reading folders…",
  },
  ja: {
    music: "ローカル音楽",
    toMusic: "音楽に切り替える",
    toSessions: "会話に切り替える",
    add: "音楽フォルダーを追加",
    empty: "音楽フォルダーを選択",
    hint: "サブフォルダーの MP3、FLAC、WAV なども対象です。",
    queue: "再生キュー",
    folders: "音楽フォルダー",
    remove: "フォルダーを外す",
    unavailable: "フォルダーにアクセスできません",
    noAudio: "再生できる音声ファイルがありません",
    play: "再生",
    pause: "一時停止",
    previous: "前の曲",
    next: "次の曲",
    order: "順番に再生",
    repeat: "全曲リピート",
    one: "一曲リピート",
    shuffle: "シャッフル",
    seek: "再生位置",
    volume: "音量",
    filter: "曲を検索",
    more: "さらに表示",
    noMatches: "該当する曲がありません",
    readError: "フォルダーを読み込めません",
    retry: "再試行",
    playError: "再生できません。やり直すか次の曲を選んでください。",
    loading: "フォルダーを読み込み中…",
  },
}
export const musicLabels = messages[guiV2Locale]
const paths = {
  music:
    "M9 17V5l11-2v12M9 8l11-2M9 17c0 1.7-1.6 3-3.5 3S2 18.8 2 17.5s1.6-2.8 3.5-2.8c1.3 0 2.6.4 3.5 1.1M20 15c0 1.7-1.6 3-3.5 3s-3.5-1.2-3.5-2.5 1.6-2.8 3.5-2.8c1.3 0 2.6.4 3.5 1.1",
  play: "m8 5 11 7-11 7z",
  pause: "M8 5v14M16 5v14",
  previous: "M5 5v14m14-14L8 12l11 7z",
  next: "M19 5v14M5 5l11 7-11 7z",
  order: "M3 6h14M3 12h10M3 18h7m7-5 4 4-4 4m-4-4h8",
  repeat: "m16 2 4 4-4 4M20 6H8a5 5 0 0 0-5 5m5 11-4-4 4-4m-4 4h12a5 5 0 0 0 5-5",
  shuffle: "M3 6h2c5 0 8 12 14 12h2m-3-3 3 3-3 3M3 18h2c2 0 4-2 5-4m3-5c2-2 3-3 6-3h2m-3-3 3 3-3 3",
  one: "M4 10a5 5 0 0 1 5-5h10m-3-3 3 3-3 3M20 14a5 5 0 0 1-5 5H5m3 3-3-3 3-3m3-5 2-1v6",
  volume: "M3 9h4l5-4v14l-5-4H3zm13-1a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14",
}
export function MusicIcon(props: { name: keyof typeof paths }) {
  return (
    <svg
      class="music-icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      stroke-width={props.name === "pause" ? 3 : 1.7}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[props.name]} fill={props.name === "play" ? "currentColor" : undefined} />
    </svg>
  )
}
export function MusicCaption(props: { player: MusicPlayer }) {
  const line = () => props.player.lyric() ?? props.player.current()?.title ?? musicLabels.music
  return (
    <span class="music-lyric-viewport" data-slot="music-caption">
      <Show when={line()} keyed>
        {(text) => <RollingLine text={text} playing={props.player.state.playing} />}
      </Show>
    </span>
  )
}

function RollingLine(props: { text: string; playing: boolean }) {
  let text!: HTMLSpanElement
  const [overhang, setOverhang] = createSignal(0)
  onMount(() => {
    const viewport = text.parentElement!
    const measure = () => setOverhang(Math.max(0, text.scrollWidth - viewport.clientWidth))
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(text)
    onCleanup(() => observer.disconnect())
  })
  return (
    <span
      class="music-lyric-line"
      ref={text}
      data-scroll={overhang() > 1 ? "" : undefined}
      data-playing={props.playing ? "" : undefined}
      style={{ "--lyric-travel": -overhang() + "px", "--lyric-time": Math.max(2.3, overhang() / 42) + "s" }}
    >
      {props.text}
    </span>
  )
}

function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds))
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0")
}
export function MusicPanel(props: { player: MusicPlayer }) {
  const p = props.player,
    l = musicLabels
  const [query, setQuery] = createSignal("")
  const [limit, setLimit] = createSignal(32)
  const results = createMemo(() => {
    const needle = query().trim().toLowerCase()
    return needle
      ? p.tracks().filter((track) => (track.folder.name + "/" + track.path).toLowerCase().includes(needle))
      : p.tracks()
  })
  const busy = () => p.state.loading || p.state.picking
  const paused = () => !p.state.playing && !p.state.pending
  // 原生 title 在深色面板里是浏览器灰框；统一走 V2 主题气泡。
  const titleTip = createV2Tooltip({ label: () => p.current()?.title ?? "" })
  const pathTip = createV2Tooltip({
    label: () => {
      const track = p.current()
      return track ? track.folder.name + "/" + track.path : ""
    },
  })
  const modeTip = createV2Tooltip({ label: () => l[p.state.mode] })
  const prevTip = createV2Tooltip({ label: () => l.previous })
  const playTip = createV2Tooltip({ label: () => (paused() ? l.play : l.pause) })
  const nextTip = createV2Tooltip({ label: () => l.next })
  const volumeTip = createV2Tooltip({ label: () => l.volume })
  function add() {
    void p.add()
  }
  return (
    <div class="music-panel" data-slot="music-panel" aria-label={l.music}>
      <Show
        when={p.current()}
        fallback={
          <div class="music-empty">
            <span class="music-record" aria-hidden="true" />
            <strong>{busy() ? l.loading : p.state.folders.length ? l.noAudio : l.empty}</strong>
            <small>{l.hint}</small>
            <button type="button" class="music-add" data-action="music-add" disabled={busy()} onClick={add}>
              <Icon name="folder-add-left" size="small" />
              {l.add}
            </button>
          </div>
        }
      >
        {(track) => (
          <>
            <div class="music-now">
              <span class="music-record" data-playing={p.state.playing ? "" : undefined} aria-hidden="true" />
              <div>
                <strong data-slot="music-title" {...titleTip.trigger}>
                  {track().title}
                </strong>
                <small {...pathTip.trigger}>
                  {[track().folder.name, ...track().path.split("/").slice(0, -1)].join(" / ")}
                </small>
              </div>
            </div>
            <div class="music-progress">
              <time>{clock(p.state.elapsed)}</time>
              <input
                type="range"
                aria-label={l.seek}
                min="0"
                max={p.state.duration || 1}
                step="0.1"
                disabled={!p.state.duration}
                value={p.state.elapsed}
                onInput={(e) => p.seek(Number(e.currentTarget.value))}
              />
              <time>{clock(p.state.duration)}</time>
            </div>
            <div class="music-controls">
              <button
                type="button"
                class="music-mode"
                data-action="music-mode"
                {...modeTip.trigger}
                onClick={() => p.setMode(playModes[(playModes.indexOf(p.state.mode) + 1) % playModes.length])}
              >
                <MusicIcon name={p.state.mode} />
                <span>{l[p.state.mode]}</span>
              </button>
              <div class="music-transport">
                <button
                  type="button"
                  aria-label={l.previous}
                  {...prevTip.trigger}
                  data-action="music-prev"
                  onClick={() => p.step(-1)}
                >
                  <MusicIcon name="previous" />
                </button>
                <button
                  type="button"
                  class="music-play"
                  aria-label={paused() ? l.play : l.pause}
                  {...playTip.trigger}
                  data-action="music-play"
                  onClick={p.toggle}
                >
                  <MusicIcon name={paused() ? "play" : "pause"} />
                </button>
                <button
                  type="button"
                  aria-label={l.next}
                  {...nextTip.trigger}
                  data-action="music-next"
                  onClick={() => p.step(1)}
                >
                  <MusicIcon name="next" />
                </button>
              </div>
              <label class="music-volume" {...volumeTip.trigger}>
                <MusicIcon name="volume" />
                <input
                  type="range"
                  min="0"
                  max="1"
                  step=".01"
                  value={p.state.volume}
                  aria-label={l.volume}
                  onInput={(e) => p.volume(Number(e.currentTarget.value))}
                />
              </label>
            </div>
            <div class="music-queue-head">
              <span>
                {l.queue} <b>{p.tracks().length}</b>
              </span>
              <button type="button" data-action="music-add" class="music-add" onClick={add} disabled={busy()}>
                <Icon name="folder-add-left" size="small" />
                {l.add}
              </button>
            </div>
            <Show when={p.tracks().length > 8}>
              <label class="workbench-island-search">
                <Icon name="magnifying-glass" size="small" />
                <input
                  type="search"
                  aria-label={l.filter}
                  placeholder={l.filter}
                  value={query()}
                  onInput={(e) => {
                    setQuery(e.currentTarget.value)
                    setLimit(32)
                  }}
                />
              </label>
            </Show>
            <div class="music-queue" aria-label={l.queue}>
              <For each={results().slice(0, limit())}>
                {(row, i) => {
                  const rowTip = createV2Tooltip({ label: () => row.folder.name + "/" + row.path })
                  return (
                    <button
                      type="button"
                      class="music-row"
                      data-action="music-track"
                      aria-current={track().id === row.id ? "true" : undefined}
                      {...rowTip.trigger}
                      onClick={() => p.play(row)}
                    >
                      <small>{track().id === row.id ? "♪" : String(i() + 1).padStart(2, "0")}</small>
                      <span>{row.title}</span>
                      {rowTip.tooltip()}
                    </button>
                  )
                }}
              </For>
              <Show when={!results().length}>
                <p role="status">{l.noMatches}</p>
              </Show>
              <Show when={results().length > limit()}>
                <button class="music-more" type="button" onClick={() => setLimit((n) => n + 32)}>
                  {l.more}
                </button>
              </Show>
            </div>
          </>
        )}
      </Show>
      <Show when={p.state.folders.length}>
        <details class="music-folders">
          <summary>
            {l.folders} <b>{p.state.folders.length}</b>
          </summary>
          <For each={p.state.folders}>
            {(folder) => {
              const folderTip = createV2Tooltip({ label: () => folder.name })
              const removeTip = createV2Tooltip({ label: () => l.remove })
              return (
                <div>
                  <span {...folderTip.trigger}>{folder.name}</span>
                  <small>{folder.unavailable ? l.unavailable : folder.tracks.length}</small>
                  <button
                    type="button"
                    data-action="music-remove"
                    {...removeTip.trigger}
                    aria-label={l.remove + " · " + folder.name}
                    onClick={() => void p.remove(folder.id)}
                  >
                    <Icon name="close-small" size="small" />
                  </button>
                  {folderTip.tooltip()}
                  {removeTip.tooltip()}
                </div>
              )
            }}
          </For>
        </details>
      </Show>
      <Show when={p.state.error}>
        {(err) => (
          <p role="alert">
            {l[err()]}{" "}
            <Show when={err() === "readError"}>
              <button type="button" onClick={() => void p.load(true)}>
                {l.retry}
              </button>
            </Show>
          </p>
        )}
      </Show>
      {titleTip.tooltip()}
      {pathTip.tooltip()}
      {modeTip.tooltip()}
      {prevTip.tooltip()}
      {playTip.tooltip()}
      {nextTip.tooltip()}
      {volumeTip.tooltip()}
    </div>
  )
}
