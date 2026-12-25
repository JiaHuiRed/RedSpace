import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import {
  HATCH,
  TOKEN_BABY_VERSION,
  TURN_CAP,
  babyDisplay,
  babyStage,
  favorite,
  firstWords,
  lessons,
  replies,
  type Baby,
  type BabyDisplay,
  type Lesson,
} from "@redcode-ai/ui/token-baby"
import { beanImage, DuoSprite } from "./baby-sprite"
import { beatMs, chapters, episodes, episodeTitle, lines, unlocked, type Episode } from "./duo"
import type { BabyController } from "./baby-controller"
import { PostOffice, WorkReceipt } from "./post-office"
import "./baby-book.css"

export function DuoTheater(props: { baby: BabyDisplay; preview?: boolean }) {
  const [state, set] = createStore({ index: 0, frame: 0, playing: false, chapter: chapters[0] as string })
  const open = (e: Episode) => props.preview || unlocked(e, props.baby, Date.now())
  const current = createMemo(() => episodes[state.index])
  const beats = createMemo(() => lines(current(), props.baby))
  const frame = () => beats()[state.frame]!
  const homecoming = () => current().id === "home" && state.frame === beats().length - 1
  function play(e: Episode) {
    if (!open(e)) return
    set({ index: episodes.indexOf(e), frame: 0, playing: true, chapter: e.chapter })
  }
  function next() {
    if (state.frame + 1 >= beats().length) {
      set("playing", false)
      return
    }
    set("frame", (v) => v + 1)
  }
  createEffect(() => {
    if (!state.playing) return
    const beat = frame()
    const timer = setTimeout(next, beat.line ? beatMs : 2400)
    onCleanup(() => clearTimeout(timer))
  })
  function toggle() {
    if (state.playing) {
      set("playing", false)
      return
    }
    if (state.frame === beats().length - 1) set("frame", 0)
    set("playing", true)
  }
  const hint = (e: Episode) => {
    if (e.id === "year") return "羁绊 16 · 领养一周年"
    if (e.id === "retry" || e.id === "share") return "收下第一颗星"
    return "羁绊 " + e.bond
  }
  return (
    <section class="bean-theater" aria-label="双人小剧场">
      <div class="bean-screen" data-night={homecoming() || current().id === "blanket" || frame().pose === "sleep"}>
        <div class="bean-cast" classList={{ "bean-homecoming": homecoming() }}>
          <Show when={homecoming()}>
            <img
              class="bean-doorbell"
              src="/companion/bell.svg"
              alt="夜色里，小屋的门铃亮了，赤和赤豆一起转过身来"
            />
          </Show>
          <DuoSprite pose={frame().pose} />
        </div>
        <div class="bean-script">
          <span class="bean-number">
            第 {String(state.index + 1).padStart(2, "0")} 幕　/　{episodes.length}
          </span>
          <strong>{episodeTitle(current(), props.baby)}</strong>
          <div class="bean-lines" role="status" aria-live="polite">
            <Show
              when={frame().line}
              fallback={
                <span class="bean-silent" aria-label="无台词">
                  ✦　·　✧
                </span>
              }
            >
              <b>{frame().who}</b>
              {frame().line}
            </Show>
          </div>
          <div class="bean-controls">
            <button type="button" data-play onClick={toggle}>
              {state.playing ? "暂停" : state.frame === beats().length - 1 ? "重播" : "播放"}
            </button>
            <button
              type="button"
              aria-label="上一拍"
              disabled={!state.frame}
              onClick={() => set({ playing: false, frame: state.frame - 1 })}
            >
              ‹
            </button>
            <span>
              {state.frame + 1} / {beats().length}
            </span>
            <button
              type="button"
              aria-label="下一拍"
              disabled={state.frame === beats().length - 1}
              onClick={() => set({ playing: false, frame: state.frame + 1 })}
            >
              ›
            </button>
          </div>
        </div>
      </div>
      <div class="bean-pills" aria-label="情节分类">
        <For each={chapters}>
          {(chapter) => (
            <button type="button" aria-pressed={state.chapter === chapter} onClick={() => set("chapter", chapter)}>
              {chapter}
            </button>
          )}
        </For>
      </div>
      <div class="bean-playlist">
        <For each={episodes.filter((e) => e.chapter === state.chapter)}>
          {(e) => (
            <button
              type="button"
              disabled={!open(e)}
              data-scene={e.id}
              aria-pressed={e === current()}
              onClick={() => play(e)}
            >
              {episodeTitle(e, props.baby)}
              <small>{open(e) ? (e === current() ? "当前" : "▶") : hint(e)}</small>
            </button>
          )}
        </For>
      </div>
    </section>
  )
}

function Memories(props: { b: Baby; controller: BabyController }) {
  const [local, set] = createStore({ reverse: false })
  const b = () => props.b
  const lesson = () => b().firstLesson
  const habits = () => favorite(b())
  return (
    <>
      <div class="bean-memories">
        <div>
          <small>第一声</small>
          <b>{firstWords[b().word]}</b>
        </div>
        <div>
          <small>第一颗星</small>
          <Show when={b().star} fallback={<span>编辑重试成功，或顺利收工三轮</span>}>
            <button type="button" onClick={() => set("reverse", (v) => !v)} aria-label="翻看第一颗星">
              {local.reverse ? (b().star === "cross" ? "✕ 红叉" : "。句号") : "✦ 翻一面"}
            </button>
          </Show>
        </div>
        <div>
          <small>学你说话</small>
          <Show when={lesson()} fallback={<span>等你教她</span>}>
            {(choice) => (
              <span>{b().bond > b().taughtAt || b().recent.length > 1 ? replies[choice()] : "下次收工见"}</span>
            )}
          </Show>
        </div>
      </div>
      <Show when={b().star}>
        <div class="bean-teach">
          <p>
            {habits() ? "最近最喜欢「" + lessons[habits()!] + "」" : "陪她把星星翻过来"} ·
            {b().taughtAt === b().bond ? "下一轮再教吧" : "每轮可教一次"}
          </p>
          <div class="bean-buttons">
            <For each={Object.keys(lessons) as Lesson[]}>
              {(l) => (
                <button
                  type="button"
                  disabled={b().paused || props.controller.view.busy || b().taughtAt === b().bond}
                  onClick={() => props.controller.change(l)}
                >
                  {lessons[l]}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
    </>
  )
}

export const bookTitle = "赤豆的小本子"

function BookTitle() {
  return (
    <span>
      {bookTitle} <small>Token Baby v{TOKEN_BABY_VERSION}</small>
    </span>
  )
}

export function bookStatus(view: BabyController["view"]) {
  if (view.error) return "读取失败"
  if (!view.ready) return "读取中"
  if (!view.record) return "领养赤豆"
  return view.record.paused ? "已暂停" : view.record.detached ? "独立陪伴" : babyStage(view.record)
}

export function bookProgress(b: Baby) {
  return b.born ? "羁绊 " + b.bond : b.warmth.toLocaleString() + " / " + HATCH.toLocaleString()
}

export function BabyBook(props: { controller: BabyController; petEnabled: boolean }) {
  const [open, setOpen] = createSignal(false)
  return (
    <section class="bean-book" aria-label={bookTitle}>
      <button type="button" class="bean-entry" aria-expanded={open()} onClick={() => setOpen((value) => !value)}>
        <BookTitle />
        <span>
          {bookStatus(props.controller.view)}　{open() ? "⌃" : "⌄"}
        </span>
      </button>
      <Show when={open()}>
        <BookPages controller={props.controller} petEnabled={props.petEnabled} />
      </Show>
    </section>
  )
}

export function BabyBookDialog(props: { controller: BabyController; onClose: () => void }) {
  let dialog!: HTMLDialogElement
  let pressedBackdrop = false
  onMount(() => {
    dialog.showModal()
    onCleanup(() => dialog.close())
  })
  return (
    <dialog
      ref={dialog}
      class="bean-book-dialog"
      aria-label={bookTitle}
      lang="zh"
      onClose={props.onClose}
      on:keydown={(event) => {
        if (event.key === "Escape") event.stopPropagation()
      }}
      onPointerDown={(event) => { pressedBackdrop = event.target === dialog }}
      onClick={(event) => {
        if (pressedBackdrop && event.target === dialog) dialog.close()
        pressedBackdrop = false
      }}
    >
      <div class="bean-book">
        <header class="bean-book-heading">
          <h2><BookTitle /></h2>
          <button type="button" aria-label="关闭小本子" onClick={() => dialog.close()}>
            <Icon name="close" />
          </button>
        </header>
        <BookPages controller={props.controller} />
      </div>
    </dialog>
  )
}

function BookPages(props: { controller: BabyController; petEnabled?: boolean }) {
  const [confirming, setConfirming] = createSignal(false)
  const c = props.controller
  const b = () => c.view.record
  onMount(() => void c.refresh())
  const act = (command: "adopt" | "release" | "pause" | "resume" | "detach" | "attach") => {
    setConfirming(false)
    void c.change(command)
  }
  return (
    <div class="bean-inner">
      <Show when={c.view.error}>
        <p role="alert">
          {c.view.error}{" "}
          <button type="button" onClick={c.refresh}>
            刷新
          </button>
        </p>
      </Show>
      <Show
        when={b()}
        fallback={
          <Show when={c.view.ready && !c.view.error}>
            <div class="bean-adopt">
              <img src="/pet/bean-egg-0.svg" alt="系着红围巾的蛋" />
              <div>
                <strong>赤在键盘旁捡到了一颗蛋。</strong>
                <p>
                  领养后，主会话每轮最多计入 {TURN_CAP.toLocaleString()} 个实报输出 Token，攒够 {HATCH.toLocaleString()} 就破壳。
                  养成记录、任务数值报告和信件只留在本机，不保存对话，不额外调用模型。
                  关掉桌宠只会隐藏她，想停记可以在这里暂停养成。
                </p>
                <button type="button" class="bean-primary" disabled={c.view.busy} onClick={() => act("adopt")}>
                  一起养吧
                </button>
              </div>
            </div>
          </Show>
        }
      >
        {(record) => (
          <>
            <div class="bean-profile">
              <img src={beanImage(record().warmth, record().born)} alt="赤豆" />
              <div>
                <strong>
                  {babyStage(record())} · {bookProgress(record())}
                </strong>
                <Show
                  when={record().born}
                  fallback={
                    <>
                      <progress aria-label="孵化进度" max={HATCH} value={record().warmth} />
                      <p>敲敲蛋壳，听听她的动静。每轮最多计 {TURN_CAP.toLocaleString()}，离开多久都不会降温。</p>
                    </>
                  }
                >
                  <p>
                    每完成一个有效回合，羁绊加一。
                    {record().detached ? "收工、教学和拆信仍在这本小本子里。" : "桌宠空闲时，点赤或按 R 看最近收工，按 B 或点赤豆看小剧场。"}
                  </p>
                </Show>
              </div>
            </div>
            <section class="bean-routing">
              <div>
                <strong>{record().detached ? "独立陪伴" : "在 RedSpace 陪伴"}</strong>
                <p>
                  {record().detached
                    ? "内置赤豆已收起。请单独打开赤豆桌面版，选中本档。随时可以接她回来。"
                    : "已经在用赤豆桌面版？可收起桌角、灵动岛和小屋里的赤豆，保留赤的工作提示和养成记录。"}
                </p>
              </div>
              <button
                type="button"
                disabled={c.view.busy}
                onClick={() => act(record().detached ? "attach" : "detach")}
              >
                {record().detached ? "接回内置" : "切换到独立陪伴"}
              </button>
            </section>
            <Show when={record().last}>
              {(stamp) => <WorkReceipt stamp={stamp()} tone={favorite(record())} />}
            </Show>
            <Show when={props.petEnabled === false && !record().detached}>
              <p>开启上方的赤桌宠后，就能在桌面看见她们。</p>
            </Show>
            <Show when={record().born}>
              <PostOffice controller={c} />
              <Memories b={record()} controller={c} />
              <Show when={!record().detached}>
                <DuoTheater baby={babyDisplay({ ...record(), paused: false, detached: false })!} />
              </Show>
            </Show>
            <div class="bean-buttons">
              <Show
                when={!confirming()}
                fallback={
                  <>
                    <span>永久清空养成记录、羁绊、收工报告、信件、明信片和纪念品？</span>
                    <button type="button" onClick={() => setConfirming(false)}>
                      取消
                    </button>
                    <button type="button" disabled={c.view.busy} onClick={() => act("release")}>
                      确认清空
                    </button>
                  </>
                }
              >
                <button
                  type="button"
                  disabled={c.view.busy}
                  onClick={() => act(record().paused ? "resume" : "pause")}
                >
                  {record().paused ? "继续陪伴" : "暂停养成"}
                </button>
                <button type="button" disabled={c.view.busy} onClick={() => setConfirming(true)}>
                  清空记录
                </button>
              </Show>
            </div>
          </>
        )}
      </Show>
    </div>
  )
}
