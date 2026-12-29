import { firstWords, type Baby, type Keepsake } from "@redcode-ai/ui/token-baby"
import { createSignal, For, type JSX, onCleanup, Show } from "solid-js"
import { DuoSprite } from "@/pet/baby-sprite"
import { titles } from "@/pet/letters"
import { workFacts } from "@/pet/work-report"
import "./cottage-yard.css"

function reply(id: Keepsake, baby: Baby, night: boolean) {
  const last = baby.last
  const facts = last && workFacts(last)
  const fact = (key: "context" | "hit" | "tps" | "total") => facts?.find((f) => f.key === key)
  switch (id) {
    case "bell":
      return night ? "嘘，赤豆睡着啦。" : firstWords[baby.word]
    case "picnic":
      return (night ? "陪我数星星吧。" : "苹果分你一半！") + (fact("context")?.chi ?? "")
    case "pinwheel": {
      const tps = fact("tps")
      return tps ? `上次最后一条回复是 ${tps.value}，这就是咱家的风速！` : "还没记下风速，吹一口试试？"
    }
    case "lights":
      return fact("hit")?.chi ?? "这次没记下缓存命中率，先点盏灯等你。"
    case "swing":
      return (night ? "轻轻靠一会儿。" : "荡回来啦！") + (fact("total")?.chi ?? "")
    case "steps":
      return last ? `上次工具完成 ${last.tools} 次。跟着爪印回家吧！` : "猜猜这是谁的小脚印？"
  }
}

export function CottageYard(props: { baby: Baby; night: boolean; children: JSX.Element }) {
  const [active, setActive] = createSignal<Keepsake>()
  let timer: ReturnType<typeof setTimeout>
  function reset() {
    clearTimeout(timer)
    setActive(undefined)
  }
  function play(id: Keepsake) {
    clearTimeout(timer)
    setActive(id)
    timer = setTimeout(reset, 4800)
  }
  const turn = () => {
    const tps = props.baby.last?.tps
    return tps ? `${Math.max(0.45, 40 / tps)}s` : undefined
  }
  const visiting = () => active() === "swing" || active() === "picnic" || (active() === "bell" && !props.night)

  return (
    <div class="cottage-yard" data-night={props.night} data-away={visiting()}>
      <For each={props.baby.post?.placed}>
        {(id) => {
          onCleanup(() => {
            if (active() === id) reset()
          })
          return (
            <button
              type="button"
              data-keepsake={id}
              data-playing={active() === id}
              title={titles[id]}
              aria-label={titles[id]}
              onClick={() => play(id)}
            >
              <img
                src={`/companion/${id}.svg`}
                draggable={false}
                alt=""
                style={id === "pinwheel" ? { "--turn": turn() } : undefined}
              />
              <Show when={id === "swing" && active() === id}>
                <DuoSprite pose={props.night ? "sleep" : "hug"} />
              </Show>
              <Show when={id === "steps" && active() === id}>
                <For each={[0, 1, 2]}>
                  {(i) => (
                    <svg aria-hidden="true" viewBox="0 0 40 32" style={{ "animation-delay": `${i * 250}ms` }}>
                      <path d="M7 26Q7 22 15 16Q20 10 25 16Q41 32 25 30Q20 28 15 30Q7 32 7 26" />
                      <circle cx="5" cy="14" r="4" />
                      <circle cx="14" cy="6" r="5" />
                      <circle cx="26" cy="6" r="5" />
                      <circle cx="35" cy="14" r="4" />
                    </svg>
                  )}
                </For>
              </Show>
            </button>
          )
        }}
      </For>
      {props.children}
      <Show when={active() === "bell" && !props.night}>
        <img class="yard-peek" src="/pet/bean.png" alt="" />
      </Show>
      <Show when={active() === "picnic"}>
        <div class="cottage-guests yard-picnic">
          <DuoSprite pose={props.night ? "star" : "cake"} />
        </div>
      </Show>
      <span role="status" lang="zh">
        <Show when={active()} keyed>
          {(id) => (
            <span class="cottage-speech yard-reply">
              <b>{props.night && id === "bell" ? "赤" : "赤豆"}</b>
              {reply(id, props.baby, props.night)}
            </span>
          )}
        </Show>
      </span>
    </div>
  )
}
