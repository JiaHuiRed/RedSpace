import { createEffect, createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import {
  HATCH,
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

export function BabyBook(props: { controller: BabyController; petEnabled: boolean }) {
  const [panel, set] = createStore({ open: false, confirm: false })
  const c = () => props.controller
  const b = () => c().view.record
  const act = (command: "adopt" | "release" | "pause" | "resume") => {
    set("confirm", false)
    void c().change(command)
  }
  return (
    <section class="bean-book" aria-label="赤豆的小本子">
      <button
        type="button"
        class="bean-entry"
        aria-expanded={panel.open}
        onClick={() => {
          set({ open: !panel.open, confirm: false })
          if (panel.open) void c().refresh()
        }}
      >
        <span>
          赤豆的小本子 <small>Token Baby v0.3</small>
        </span>
        <span>
          {b() ? (b()!.paused ? "已暂停" : babyStage(b()!)) : "领养赤豆"}　{panel.open ? "⌃" : "⌄"}
        </span>
      </button>
      <Show when={panel.open}>
        <div class="bean-inner">
          <Show when={c().view.error}>
            <p role="alert">
              {c().view.error}{" "}
              <button type="button" onClick={c().refresh}>
                刷新
              </button>
            </p>
          </Show>
          <Show
            when={b()}
            fallback={
              <Show when={c().view.ready && !c().view.error}>
                <div class="bean-adopt">
                  <img src="/pet/bean-egg-0.svg" alt="系着红围巾的蛋" />
                  <div>
                    <strong>赤在键盘旁捡到了一颗蛋。</strong>
                    <p>
                      领养后，主会话每轮最多计入 4,000 个实报输出 Token，攒够 12,000 就破壳。
                      养成记录、任务数值报告和信件只留在本机，不保存对话，不额外调用模型。
                      关掉桌宠只会隐藏她，想停记可以在这里暂停养成。
                    </p>
                    <button type="button" class="bean-primary" disabled={c().view.busy} onClick={() => act("adopt")}>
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
                      {babyStage(record())} ·{" "}
                      {record().born ? "羁绊 " + record().bond : record().warmth.toLocaleString() + " / 12,000"}
                    </strong>
                    <Show
                      when={record().born}
                      fallback={
                        <>
                          <progress aria-label="孵化进度" max={HATCH} value={record().warmth} />
                          <p>敲敲蛋壳，听听她的动静。每轮最多计 4,000，离开多久都不会降温。</p>
                        </>
                      }
                    >
                      <p>
                        每完成一个有效回合，羁绊加一。桌宠空闲时，点赤或按 R 看最近收工，按 B 或点赤豆看小剧场。
                      </p>
                    </Show>
                  </div>
                </div>
                <Show when={record().last}>
                  {(stamp) => <WorkReceipt stamp={stamp()} tone={favorite(record())} />}
                </Show>
                <Show when={!props.petEnabled}>
                  <p>开启上方的赤桌宠后，就能在桌面看见她们。</p>
                </Show>
                <Show when={record().born}>
                  <PostOffice controller={props.controller} />
                  <Memories b={record()} controller={c()} />
                  <DuoTheater baby={babyDisplay({ ...record(), paused: false })!} />
                </Show>
                <div class="bean-buttons">
                  <Show
                    when={!panel.confirm}
                    fallback={
                      <>
                        <span>永久清空养成记录、羁绊、收工报告、信件、明信片和纪念品？</span>
                        <button type="button" onClick={() => set("confirm", false)}>
                          取消
                        </button>
                        <button type="button" disabled={c().view.busy} onClick={() => act("release")}>
                          确认清空
                        </button>
                      </>
                    }
                  >
                    <button
                      type="button"
                      disabled={c().view.busy}
                      onClick={() => act(record().paused ? "resume" : "pause")}
                    >
                      {record().paused ? "继续陪伴" : "暂停养成"}
                    </button>
                    <button type="button" disabled={c().view.busy} onClick={() => set("confirm", true)}>
                      清空记录
                    </button>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </div>
      </Show>
    </section>
  )
}
