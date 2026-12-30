import { createEffect, createMemo, createSignal, For, Index, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { center, chooseMove, size, stones, undoRound, winningLine } from "./office-gomoku"
import { actionLimit, readChapter, shortStory, storyPrompt, type Chapter } from "./office-story"
import "./office-lounge.css"

type Game = { first: boolean; moves: number[] }
type Book = { path: number[]; chapters: Chapter[]; draft: string; custom: boolean }
export type Play = { book: Book; game: Game }
type Generate = (prompt: string, signal: AbortSignal) => Promise<string | undefined>

export function newPlay(): Play {
  return { book: { path: [], chapters: [], draft: "", custom: false }, game: { first: false, moves: [] } }
}

export function OfficeLounge(props: {
  play: Play
  name: string
  onClose: () => void
  onDesks?: () => void
  generate?: Generate
}) {
  let dialog!: HTMLDialogElement
  const [place, setPlace] = createSignal<"home" | "book" | "game">("home")
  const story = () => props.play.book
  const steps = () => props.play.game.moves.length
  const custom = () => story().custom && (story().chapters.length > 0 || !!story().draft)

  onMount(() => dialog.showModal())
  onCleanup(() => dialog.close())

  function visit(next: ReturnType<typeof place>) {
    const previous = place()
    setPlace(next)
    dialog.scrollTop = 0
    const target = next === "home" ? `[data-play="${previous}"]` : next === "book" ? ".studio-back" : '[tabindex="0"]'
    dialog.querySelector<HTMLElement>(target)?.focus({ preventScroll: true })
  }

  return (
    <dialog
      ref={dialog}
      class="studio"
      aria-labelledby="studio-title"
      data-place={place()}
      onCancel={(event) => {
        event.preventDefault()
        props.onClose()
      }}
    >
      <header>
        <Show when={place() !== "home"}>
          <button class="studio-back" aria-label="返回休息室" onClick={() => visit("home")}>
            ←
          </button>
        </Show>
        <div>
          <small>{place() === "home" ? "REDSPACE  /  02" : place() === "book" ? "RED STUDIO" : "15 × 15"}</small>
          <h2 id="studio-title">{place() === "home" ? "办公室" : place() === "book" ? "互动小说" : "五子棋"}</h2>
        </div>
        <Show when={place() === "home" && props.onDesks}>
          <button onClick={props.onDesks}>工位总览</button>
        </Show>
        <button class="studio-close" aria-label="关闭办公室" autofocus onClick={props.onClose}>
          ×
        </button>
      </header>
      <Show when={place() === "home"}>
        <div class="studio-room">
          <button data-play="book" onClick={() => visit("book")}>
            <strong>互动小说</strong>
            <span>
              {custom()
                ? "继续即兴故事"
                : story().path.length === 3
                  ? "回看结局"
                  : story().path.length
                    ? "从书签继续"
                    : props.generate
                      ? "读短篇 · 自由开篇"
                      : "开门以前 · 短篇"}
            </span>
          </button>
          <button data-play="game" onClick={() => visit("game")}>
            <strong>五子棋</strong>
            <span>{steps() ? `回到第 ${steps()} 手` : `和${props.name}下一局`}</span>
          </button>
        </div>
        <p class="studio-talk">
          <b>{props.name}</b>
          <span>{steps() ? "棋子都没动过，连猫都替你看着呢。" : "我把书翻好了。要是想下棋，黑子也给你留着。"}</span>
        </p>
      </Show>
      <Show when={place() === "book"}>
        <Reader book={story()} generate={props.generate} />
      </Show>
      <Show when={place() === "game"}>
        <Gomoku game={props.play.game} name={props.name} />
      </Show>
    </dialog>
  )
}

function Reader(props: { book: Book; generate?: Generate }) {
  const [book, setBook] = createStore(props.book)
  const [ui, setUI] = createStore({ pending: false, error: "", discard: false, previous: 0 })
  const current = createMemo(() => (book.custom ? book.chapters.at(-1 - ui.previous) : shortStory(book.path)))
  let request: AbortController | undefined
  let article!: HTMLElement
  onCleanup(() => request?.abort())

  function stop() {
    request?.abort()
    setUI({ pending: false, error: "" })
  }

  function top() {
    article.scrollTop = 0
    article.focus({ preventScroll: true })
    article.scrollIntoView({ block: "nearest" })
  }

  async function advance(value: string) {
    const action = value.trim()
    if (!action || ui.pending || ui.previous || !props.generate) return
    const turn = new AbortController()
    request = turn
    setUI({ pending: true, error: "", discard: false })
    try {
      const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(90_000)])
      const text = await props.generate(storyPrompt(book.chapters, action), signal)
      if (turn.signal.aborted) return
      const chapter = text && !signal.aborted && readChapter(action, text)
      if (!chapter) throw new Error()
      setBook({ chapters: [...book.chapters, chapter], draft: "" })
      top()
    } catch {
      if (!turn.signal.aborted) setUI("error", "没能写出这一页。请检查默认模型或连接，上一页还在。")
    } finally {
      if (!turn.signal.aborted) setUI("pending", false)
    }
  }

  function back() {
    if (book.custom) setBook({ draft: book.chapters.at(-1)?.action ?? "", chapters: book.chapters.slice(0, -1) })
    else setBook("path", book.path.slice(0, -1))
    setUI({ error: "", discard: false })
    top()
  }

  return (
    <div class="studio-reader">
      <div class="studio-tools">
        <strong>{book.custom ? "即兴故事" : "开门以前"}</strong>
        <span>第 {book.custom ? book.chapters.length - ui.previous || 1 : book.path.length + 1} 页</span>
        <Show when={props.generate}>
          <button
            disabled={ui.pending}
            onClick={() => {
              setUI({ error: "", discard: false, previous: 0 })
              setBook("custom", !book.custom)
              top()
            }}
          >
            {book.custom ? "本地短篇" : book.chapters.length ? "继续即兴" : "自由开篇"}
          </button>
        </Show>
      </div>
      <article ref={article} tabIndex={-1}>
        {current()?.body ??
          "如果今晚可以去任何地方，你想在哪里醒来？\n\n写下主角、地点，或者一句没说完的话。接下来，你可以选一个行动，也可以自己写。"}
      </article>
      <Show when={book.custom && book.chapters.length > 1}>
        <div class="studio-tools">
          <button
            disabled={ui.discard || ui.pending || ui.previous === book.chapters.length - 1}
            onClick={() => {
              setUI("previous", ui.previous + 1)
              top()
            }}
          >
            上一页
          </button>
          <Show when={ui.previous}>
            <button
              onClick={() => {
                setUI("previous", ui.previous - 1)
                top()
              }}
            >
              下一页
            </button>
            <Show when={ui.previous > 1}>
              <button
                onClick={() => {
                  setUI("previous", 0)
                  top()
                }}
              >
                回到最新
              </button>
            </Show>
          </Show>
        </div>
      </Show>
      <Show when={!ui.previous}>
        <For each={current()?.choices}>
          {(choice, index) => (
            <button
              class="studio-choice"
              disabled={ui.pending || ui.discard}
              onClick={() => {
                if (book.custom) return void advance(choice)
                setBook("path", [...book.path, index()])
                top()
              }}
            >
              <b>{index() + 1}</b>
              {choice}
            </button>
          )}
        </For>
        <Show when={book.custom}>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void advance(book.draft)
            }}
          >
            <textarea
              maxLength={actionLimit}
              aria-label="故事内容"
              placeholder={book.chapters.length ? "或者，我想这样做……" : "例如，末班地铁在一座已经拆掉的站台停了。"}
              value={book.draft}
              disabled={ui.pending || ui.discard}
              onInput={(e) => setBook("draft", e.currentTarget.value)}
            />
            <Show
              when={ui.pending}
              fallback={
                <button type="submit" disabled={!book.draft.trim() || ui.discard}>
                  {book.chapters.length ? "续写" : "开篇"}
                </button>
              }
            >
              <button type="button" onClick={stop}>
                停止
              </button>
            </Show>
          </form>
          <Show when={ui.error}>
            <span role="alert">{ui.error}</span>
          </Show>
        </Show>
        <div class="studio-tools">
          <Show
            when={ui.discard}
            fallback={
              <>
                <Show when={!book.custom || (book.chapters.length && !book.draft)}>
                  <button
                    disabled={ui.pending || !(book.custom ? book.chapters.length : book.path.length)}
                    onClick={back}
                  >
                    {book.custom ? "撤回本页" : "退回一页"}
                  </button>
                </Show>
                <Show when={book.custom && (book.chapters.length || book.draft)}>
                  <button disabled={ui.pending} onClick={() => setUI("discard", true)}>
                    清空故事
                  </button>
                </Show>
                <Show when={!book.custom && book.path.length === 3}>
                  <button
                    onClick={() => {
                      setBook("path", [])
                      top()
                    }}
                  >
                    从头再读
                  </button>
                </Show>
              </>
            }
          >
            <span>清空这本即兴故事和草稿？</span>
            <button onClick={() => setUI("discard", false)}>取消</button>
            <button
              onClick={() => {
                stop()
                setBook({ chapters: [], draft: "" })
                setUI("discard", false)
                top()
              }}
            >
              确认清空
            </button>
          </Show>
        </div>
      </Show>
      <p class="studio-note">
        {book.custom
          ? "开篇或续写会把本书内容发给服务端默认模型。仅在本次连接中保留，不写入日常会话或伙伴记忆。"
          : "本地短篇 · 选择留在这本书里，不调用模型。"}
      </p>
    </div>
  )
}

const coordinates = Array.from({ length: size * size }, (_, i) => i)
function label(cell: number) {
  return String.fromCharCode(65 + (cell % size)) + (Math.floor(cell / size) + 1)
}

function Gomoku(props: { game: Game; name: string }) {
  const [game, setGame] = createStore(props.game)
  const [ui, setUI] = createStore({ focus: game.moves.at(-1) ?? center, restart: false, undone: false })
  const board = createMemo(() => stones(game.moves))
  const last = () => game.moves.at(-1)
  const line = createMemo(() => winningLine(board(), last()))
  const done = () => line().length > 0 || game.moves.length === coordinates.length
  const mine = () => (game.moves.length % 2 === 0) !== game.first
  const status = () => {
    if (line().length) return mine() ? `${props.name}赢了` : "你赢了"
    if (done()) return "和棋"
    return mine() ? "轮到你了" : `${props.name}在想…`
  }

  createEffect(() => {
    if (done() || mine() || ui.restart) return
    const timer = setTimeout(() => {
      const move = chooseMove(game.moves)
      if (move >= 0) setGame("moves", [...game.moves, move])
    }, 420)
    onCleanup(() => clearTimeout(timer))
  })

  function key(event: KeyboardEvent, cell: number) {
    const delta: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -size, ArrowDown: size }
    const step = delta[event.key]
    if (!step) return
    event.preventDefault()
    const next = cell + step
    if (
      next < 0 ||
      next >= coordinates.length ||
      (Math.abs(step) === 1 && Math.floor(next / size) !== Math.floor(cell / size))
    )
      return
    const parent = (event.currentTarget as HTMLElement).parentElement!
    const target = parent.children[next] as HTMLButtonElement
    target.focus()
  }

  function reset(first: boolean) {
    setUI({ restart: false, focus: center, undone: false })
    setGame({ first, moves: [] })
  }

  return (
    <div class="studio-game">
      <div class="studio-board" role="group" aria-label="五子棋盘">
        <Index each={coordinates}>
          {(cell, i) => (
            <button
              data-stone={board()[i]}
              data-dot={[3, 7, 11].includes(i % size) && [3, 7, 11].includes(Math.floor(i / size)) ? "" : undefined}
              classList={{ winning: line().includes(i), latest: last() === i }}
              aria-label={label(i) + [" 空位", " 黑子", " 白子"][board()[i]]}
              aria-disabled={!mine() || done() || ui.restart || !!board()[i]}
              tabIndex={ui.focus === i ? 0 : -1}
              onFocus={() => setUI("focus", cell())}
              onKeyDown={(e) => key(e, i)}
              onClick={() => {
                if (!mine() || done() || ui.restart || board()[i]) return
                setUI("undone", false)
                setGame("moves", [...game.moves, i])
              }}
            />
          )}
        </Index>
      </div>
      <div class="studio-score">
        <div class="studio-portrait" aria-hidden="true" />
        <strong>{props.name}</strong>
        <p>
          {done()
            ? mine() && line().length
              ? "说好再来一盘哦。"
              : "这盘值得留个纪念。"
            : ui.undone
              ? "刚刚我在看猫，什么都没看见。"
              : !game.moves.length
                ? "先说好，悔棋的那一手不算。"
                : game.moves.length < 6
                  ? "慢慢想，我等你。"
                  : "刚才那一手，你是故意的吧？"}
        </p>
        <div role="status">
          {status()}
          <small>
            你执{game.first ? "白" : "黑"} · {game.moves.length} 手 {last() !== undefined && label(last()!)}
          </small>
        </div>
        <div class="studio-tools">
          <Show when={!ui.restart && !done()}>
            <button
              disabled={game.moves.length <= Number(game.first)}
              onClick={() => {
                setUI("undone", true)
                setGame("moves", undoRound(game.moves, game.first))
              }}
            >
              悔棋
            </button>
          </Show>
          <Show
            when={ui.restart || done() || game.moves.length <= Number(game.first)}
            fallback={<button onClick={() => setUI("restart", true)}>重新开局</button>}
          >
            <Show when={ui.restart}>
              <span>换一局？</span>
              <button onClick={() => setUI("restart", false)}>取消</button>
            </Show>
            <Show when={ui.restart || done() || game.first}>
              <button onClick={() => reset(false)}>我先手</button>
            </Show>
            <Show when={ui.restart || done() || !game.first}>
              <button onClick={() => reset(true)}>对方先手</button>
            </Show>
          </Show>
        </div>
        <p class="studio-note">
          本地对弈 · 连成五子即胜
          <br />
          也可用方向键和回车落子
        </p>
      </div>
    </div>
  )
}
