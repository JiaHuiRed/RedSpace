import { createEffect, createMemo, createSignal, For, Index, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { center, chooseMove, size, stones, undoRound, winningLine } from "./office-gomoku"
import {
  actionLimit,
  openingPage,
  readChapter,
  shortPrompts,
  shortStory,
  storyPrompt,
  type Chapter,
  type Choice,
} from "./office-story"
import "./office-lounge.css"

type Game = { first: boolean; moves: number[] }
type Book = { path: Choice[]; shortDraft: string; chapters: Chapter[]; draft: string; custom: boolean }
export type Play = { book: Book; game: Game }
type Generate = (prompt: string, signal: AbortSignal) => Promise<string | undefined>

export function newPlay(): Play {
  return {
    book: { path: [], shortDraft: "", chapters: [], draft: "", custom: false },
    game: { first: false, moves: [] },
  }
}

type Treat = "chicken" | "coffee"

// Same pixel scale as the room illustration, including the cat on the windowsill.
function TreatIcon(props: { kind: Treat }) {
  return props.kind === "coffee" ? (
    <g>
      <path fill="#ffcb8e" d="M2 8h14v1h4v6h-2v1h-3v2H4v-2H2zm14 3v3h2v-3z" fill-rule="evenodd" />
      <path fill="#fff1ca" d="M2 8h13v8h-2v2H5v-2H3v-3H2zM1 19h17v1H1z" />
      <path fill="#753951" d="M4 9h10v2H4z" />
      <path fill="#dc5959" d="M7 12h2v1h1v-1h2v2h-1v1h-1v1H9v-1H8v-1H7z" />
      <path class="studio-steam" fill="#ffeadc" d="M6 1h2v2H7v2h1v2H6V5H5V3h1zm6 1h2v2h-1v3h-2V4h1z" />
    </g>
  ) : (
    <g>
      <path fill="#ffebc1" d="M11 9h2V7h2V5h1V2h3v2h2v3h-4v1h-2v2h-2v2h-2z" />
      <path fill="#bd552e" d="M2 11h2V9h3V8h6v2h2v6h-2v2h-2v2H4v-1H2z" />
      <path fill="#f59432" d="M2 11h2V9h3V8h5v2h2v3h-2v2h-2v2H4v-1H2z" />
      <path fill="#ffdb75" d="M4 12h1v-1h3v2H6v2H4zm6-3h2v2h-2z" />
    </g>
  )
}

function Tray(props: { coffee: number; chicken: number }) {
  return (
    <svg class="studio-tray" aria-hidden="true" viewBox="0 0 384 156" shape-rendering="crispEdges">
      <Show when={props.coffee}>
        <g transform="translate(150 128)" data-treat="coffee">
          <ellipse cx="10" cy="20" rx="12" ry="2" fill="#472439" />
          <TreatIcon kind="coffee" />
        </g>
      </Show>
      <Show when={props.chicken}>
        <g transform="translate(40 125)" data-treat="chicken">
          <ellipse cx="10" cy="21" rx="17" ry="5" fill="#50223e" />
          <ellipse cx="10" cy="19" rx="17" ry="5" fill="#efb486" />
          <ellipse cx="10" cy="18" rx="16" ry="4" fill="#fff1cb" />
          <TreatIcon kind="chicken" />
        </g>
        <path fill="#492638" d="M174 100h5v4h-5zM184 100h5v4h-5z" />
        <path fill="#fff" d="M175 100h2v2h-2zM185 100h2v2h-2z" />
        <path fill="#fff0aa" d="M173 76h2v6h-2zm0 7h2v2h-2z" />
      </Show>
    </svg>
  )
}

export function OfficeLounge(props: { play: Play; name: string; onClose: () => void; generate?: Generate }) {
  let dialog!: HTMLDialogElement
  const [place, setPlace] = createSignal<"home" | "book" | "game">("home")
  const story = () => props.play.book
  const steps = () => props.play.game.moves.length
  const custom = () => story().custom && (story().chapters.length > 0 || !!story().draft)

  const [tray, setTray] = createStore({ chicken: 0, coffee: 0, line: "" })
  function offer(kind: Treat) {
    const lines =
      kind === "coffee"
        ? [
            tray.chicken ? "咖啡配鸡腿？好吧，今天听你的。" : "咖啡一人一杯。你那杯没加糖，自己来。",
            "你再给我续杯，今晚就得陪我下到天亮啦。",
            "这杯留给你。我负责看着你别把棋子放进去。",
          ]
        : [
            tray.coffee ? "咖啡没叫醒猫，鸡腿一来，它眼睛就睁开了。" : "你看猫的眼睛！刚才果然是在装睡。",
            "这只咱俩分。来，最脆的那一口给你。",
            "嘘，小声一点，猫以为还有它一份呢。",
          ]
    setTray("line", lines[tray[kind] % lines.length])
    setTray(kind, (count) => count + 1)
  }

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
        <Show when={place() === "home"}>
          <For each={["coffee", "chicken"] as const}>
            {(kind) => (
              <button class="studio-treat" onClick={() => offer(kind)}>
                <svg aria-hidden="true" viewBox="0 0 22 22" width="22" height="22" shape-rendering="crispEdges">
                  <TreatIcon kind={kind} />
                </svg>
                {kind === "coffee" ? "咖啡" : "鸡腿"}
              </button>
            )}
          </For>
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
                : story().path.length === shortPrompts.length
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
          <Tray coffee={tray.coffee} chicken={tray.chicken} />
        </div>
        <p class="studio-talk" role="status">
          <b>{props.name}</b>
          <span>
            {tray.line || (steps() ? "棋子都没动过，连猫都替你看着呢。" : "我把书翻好了。要是想下棋，黑子也给你留着。")}
          </span>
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
  const [ui, setUI] = createStore({ pending: false, error: "", discard: false, page: undefined as number | undefined, updated: false })
  // A saved index stays on the same chapter when a response appends another page.
  const page = () => ui.page ?? book.chapters.length - 1
  const reading = () => ui.page !== undefined
  function turnTo(index: number) {
    const earlier = index < book.chapters.length - 1
    setUI({ page: earlier ? index : undefined, updated: earlier && ui.updated })
    top()
  }
  const current = createMemo(() =>
    book.custom ? (book.chapters[page()] ?? openingPage) : shortStory(book.path),
  )
  const draftKey = () => (book.custom ? "draft" : "shortDraft")
  const draft = () => book[draftKey()]
  const prompt = () =>
    book.custom ? (book.chapters.length ? "或者，我想这样做……" : "写下你自己的开场……") : shortPrompts[book.path.length]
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
    article.closest("dialog")?.scrollTo({ top: 0 })
  }

  async function advance(value: Choice) {
    if (ui.pending || reading() || ui.discard || !current().choices.length) return
    const choice = typeof value === "string" ? value.trim() : value
    if (choice === "") return
    if (!book.custom) {
      setBook({ path: [...book.path, choice], shortDraft: "" })
      top()
      return
    }
    const action = typeof choice === "number" ? current().choices[choice] : choice
    if (!action || !props.generate) return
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
      if (reading()) setUI("updated", true)
      else top()
    } catch {
      if (!turn.signal.aborted) setUI("error", "没能写出这一页。请检查默认模型或连接，上一页还在。")
    } finally {
      if (!turn.signal.aborted) setUI("pending", false)
    }
  }

  function back() {
    if (book.custom) setBook({ draft: book.chapters.at(-1)?.action ?? "", chapters: book.chapters.slice(0, -1) })
    else {
      const last = book.path.at(-1)
      setBook({ path: book.path.slice(0, -1), shortDraft: typeof last === "string" ? last : "" })
    }
    setUI({ error: "", discard: false })
    top()
  }

  return (
    <div class="studio-reader">
      <div class="studio-tools">
        <strong>{book.custom ? "即兴故事" : "开门以前"}</strong>
        <span>第 {book.custom ? page() + 1 || 1 : book.path.length + 1} 页</span>
        <Show when={props.generate}>
          <button
            disabled={ui.pending}
            onClick={() => {
              setUI({ error: "", discard: false, page: undefined, updated: false })
              setBook("custom", !book.custom)
              top()
            }}
          >
            {book.custom ? "本地短篇" : book.chapters.length ? "继续即兴" : "自由开篇"}
          </button>
        </Show>
      </div>
      <article ref={article} tabIndex={-1}>
        {current().body}
      </article>
      <Show when={book.custom && book.chapters.length > 1}>
        <div class="studio-tools">
          <button disabled={ui.discard || page() === 0} onClick={() => turnTo(page() - 1)}>
            上一页
          </button>
          <Show when={reading()}>
            <button onClick={() => turnTo(page() + 1)}>下一页</button>
            <Show when={page() < book.chapters.length - 2}>
              <button onClick={() => turnTo(book.chapters.length - 1)}>回到最新</button>
            </Show>
            <Show when={ui.pending}>
              <span role="status">正在续写…</span>
              <button type="button" onClick={stop}>停止</button>
            </Show>
            <Show when={ui.updated}><span role="status">新一页已写好</span></Show>
          </Show>
        </div>
      </Show>
      <Show when={ui.error}><span role="alert">{ui.error}</span></Show>
      <Show when={!reading()}>
        <Show when={current().choices.length}>
          <div class="studio-choices">
            <For each={current().choices}>
              {(choice, index) => (
                <button class="studio-choice" disabled={ui.pending || ui.discard} onClick={() => void advance(index())}>
                  <b>{index() + 1}</b>
                  <span>{choice}</span>
                </button>
              )}
            </For>
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void advance(draft())
            }}
          >
            <textarea
              maxLength={actionLimit}
              rows={2}
              aria-label={book.custom ? "故事内容" : "自由输入"}
              placeholder={prompt()}
              value={draft()}
              disabled={ui.pending || ui.discard}
              onInput={(e) => setBook(draftKey(), e.currentTarget.value)}
            />
            <Show
              when={ui.pending}
              fallback={
                <button type="submit" disabled={!draft().trim() || ui.discard}>
                  {book.custom ? (book.chapters.length ? "续写" : "开篇") : "写入"}
                </button>
              }
            >
              <button type="button" onClick={stop}>
                停止
              </button>
            </Show>
          </form>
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
                <Show when={!book.custom && !current().choices.length}>
                  <button
                    onClick={() => {
                      setBook({ path: [], shortDraft: "" })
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
          ? "点选或提交会将本书内容发给默认模型。故事只留在本次连接，不写入日常会话或伙伴记忆。"
          : current().choices.length
            ? "本地短篇 · 自写的台词会出现在下一页，不调用模型。"
            : "本地短篇 · 完。退回一页可以换个结尾。"}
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
