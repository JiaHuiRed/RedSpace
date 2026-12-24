import { createMemo, createSignal, For, Show } from "solid-js"
import { wishes, type Activity, type Baby, type Postcard, type Wish } from "@redcode-ai/ui/token-baby"
import type { BabyController } from "./baby-controller"
import { DuoSprite } from "./baby-sprite"
import type { Pose } from "./duo"
import "./night-mail.css"

const notes = { lamp: "留一盏灯", quilt: "盖好小毯子", sea: "一起去看海" }
const routes = { home: "小屋直送", coding: "途经键盘", searching: "途经书架", chat: "途经茶桌" }
type Scene = [title: string, pose: Pose, chi: string, bean: string]
const welcome: Scene = ["晚安，明天见", "hug", "睡前想跟我们说点什么？", "挑一张纸条吧。等你回来，我和赤给你寄明信片！"]
const stories: Record<Wish, Record<Activity | "home" | "night", Scene>> = {
  lamp: {
    night: ["最小的那盏灯", "sleep", "窗边那盏，亮度调到刚好能看见家门。", "再往左一点点……嗯，枕头上也有一颗星星了。"],
    home: ["一颗小太阳", "star", "昨晚留的灯，早上怎么也关不掉。", "我爬到窗台一看，原来太阳来接班啦。"],
    coding: ["会眨眼的灯", "keys", "赤豆守着光标，跟着它一眨一眨的。", "它也在给你留灯！我眨了三十下就睡着了。"],
    searching: ["借光的书签", "book", "找来找去，灯下那本书里夹着一条小尾巴。", "我在替你记住这一页。好啦，现在可以翻了。"],
    chat: ["两扇窗", "cup", "隔壁的窗灯闪了一下，赤豆就跑去打招呼。", "后来才发现是玻璃里的我。她也跟我说晚安了！"],
  },
  quilt: {
    night: ["一人一角", "sleep", "赤豆占了一角，我占了一角。", "最软的那个角，折起来给你当枕头。"],
    home: ["多出来的一角", "hug", "昨晚说好一人一角，怎么还有一角空着？", "那是给尾巴的。它睡觉也怕冷呀。"],
    coding: ["空格键的被子", "keys", "键盘底下怎么露出了一截红毛线？", "空格是最长的，脚丫总露在外面。我给它接了一小截。"],
    searching: ["藏起来的山", "book", "我在地图上找了半天，也没找到昨晚那座小山。", "我从毯子里钻出来，山就不见啦。再给你变一次？"],
    chat: ["悄悄话口袋", "hug", "赤豆听完悄悄话，把毯子对折了两次。", "这样翻身的时候，好听的话就不会掉出去了。"],
  },
  sea: {
    night: ["明早的船票", "ribbon", "我折了一只纸船，搁在窗台上。", "票我画好啦。两张手印，一张爪印，不许少一个。"],
    home: ["床边的潮水", "cup", "听见海浪了吗？有一阵，没一阵的。", "是我在摇小水壶。海还没到，浪先来接你啦。"],
    coding: ["第一行海浪", "keys", "这艘纸船怎么从屏幕右边跑回左边了？", "按一下回车，就有下一排浪来接它呀。"],
    searching: ["地图的蓝边", "book", "地图翻到最后一页，蓝色就到头了。", "我把第二张地图拼上了。这回可以一直开到你那边。"],
    chat: ["装得下海的杯子", "cup", "赤豆把空杯子扣在耳朵上，说能听见海。", "你也听听。刚才那声“回来啦”，是岸上的我。"],
  },
}

function reply(card: Postcard) {
  return stories[card.wish][card.via ?? "home"]
}

function Sticker(props: { wish: Wish }) {
  return (
    <svg viewBox="0 0 36 32" width="36" height="32" aria-hidden="true" stroke="#754339" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round">
      <Show when={props.wish === "lamp"}>
        <path fill="#ffd66c" d="M12 4h12l5 14H7z" />
        <path fill="#ffad72" d="M18 18v7m-5 3q0-4 5-4t5 4zM25 19v4" />
        <path stroke="#dc9051" d="m5 7 2 2m24-2-2 2M3 17h1m28 0h1" />
      </Show>
      <Show when={props.wish === "quilt"}>
        <path fill="#e47868" d="M5 7q0-3 4-3h18q4 0 4 4v19H8q-3 0-3-4z" />
        <path stroke="#ffe7b6" fill="none" d="M6 14h24M6 20h24M12 10v16m6-16v16m6-16v16" />
        <path fill="#fff0cc" d="M5 8q0-4 4-4h18q4 0 4 4v2H5z" />
      </Show>
      <Show when={props.wish === "sea"}>
        <path fill="#ffe0a6" d="M18 3 6 17h12z" />
        <path fill="#fa8a68" d="M21 7v10h8zM4 20h28l-6 7H10z" />
        <path fill="none" stroke="#338993" d="M3 28q4-4 8 0t8 0t8 0q3 3 6 0" />
      </Show>
    </svg>
  )
}

export function NightMail(props: { b: Baby; controller: BabyController }) {
  const waiting = () => props.b.night?.waiting
  const album = () => props.b.night?.album ?? []
  const [selected, select] = createSignal<Postcard>()
  const card = createMemo(() => {
    const pick = selected()
    return (pick && album().find((item) => item.wish === pick.wish && item.via === pick.via)) ??
      (waiting() ? undefined : album()[0])
  })
  const scene = createMemo(() => {
    const opened = card()
    const folded = waiting()
    return opened ? reply(opened) : folded ? stories[folded.wish].night : welcome
  })
  const locked = () => props.b.paused || props.controller.view.busy
  function send(command: Wish | "morning") {
    select(undefined)
    void props.controller.change(command)
  }
  return (
    <>
      <article class="night-card" data-day={!!card()} aria-live="polite">
        <div class="night-picture">
          <div>
            <span>{card() ? routes[card()!.via ?? "home"] : waiting() ? "今晚的纸条" : "赤豆邮局 · 夜间投递"}</span>
            <h3>{scene()[0]}</h3>
          </div>
          <DuoSprite pose={scene()[1]} />
        </div>
        <div class="night-lines">
          <Show when={card() ?? waiting()}>{(note) => <div><b>你</b>{notes[note().wish]}</div>}</Show>
          <div><b>赤</b>{scene()[2]}</div>
          <div><b>赤豆</b>{scene()[3]}</div>
        </div>
      </article>
      <Show when={waiting()} fallback={
        <>
          <div class="night-notes" role="group" aria-label="寄出晚安纸条">
            <For each={wishes}>{(wish) => (
              <button type="button" disabled={locked()} onClick={() => send(wish)}>
                <Sticker wish={wish} />{notes[wish]}
              </button>
            )}</For>
          </div>
          <small>点一张就寄出。随时回来拆信，无需发消息或等到天亮。</small>
        </>
      }>{(note) => (
        <>
          <button type="button" class="post-unseal" disabled={locked()} onClick={() => send("morning")}>
            <Sticker wish={note().wish} />
            <span>{note().via ? "回信到了" : "我回来啦"}</span>
            <b>拆开回信 ›</b>
          </button>
          <small>{note().via ? "这张明信片已经封好，什么时候拆都行。" : "现在就能拆。要是先收了工，回信会换成工作时的小故事。"}</small>
        </>
      )}</Show>
      <Show when={album().length > 0}>
        <details class="night-album">
          <summary>明信片夹 · {album().length} 张</summary>
          <div class="post-album">
            <Show when={waiting()}>
              <button type="button" aria-pressed={!selected()} onClick={() => select(undefined)}>今晚的纸条</button>
            </Show>
            <For each={album()}>{(item) => (
              <button type="button" aria-pressed={card() === item} onClick={() => select(item)}>{reply(item)[0]}</button>
            )}</For>
          </div>
        </details>
      </Show>
    </>
  )
}
