import { createSignal, onCleanup, Show } from "solid-js"
import { DuoSprite } from "@/pet/baby-sprite"
import { guiV2Locale, t } from "./strings"

const poses = {
  working: "keys",
  music: "ribbon",
  clipboard: "book",
  resting: "sleep",
  sleeping: "sleep",
  postcard: "book",
  approval: "book",
  complete: "star",
  cuddle: "hug",
} as const
export type IslandActivity = Exclude<keyof typeof poses, "cuddle">

const copy = {
  zh: {
    working: "一起忙着呢",
    music: "陪你听歌",
    clipboard: "帮你记着",
    resting: "打个小盹",
    sleeping: "回小屋拆信",
    postcard: "拆开晚安回信",
    approval: "等你看看",
    pat: "摸摸赤和赤豆",
    chi: "赤",
    bean: "赤豆",
    first: "今天辛苦啦。",
    second: "毯子分你一半。",
    egg: "陪赤等蛋孵化",
    warm: "暖乎乎的。",
  },
  en: {
    working: "Working together",
    music: "Music time",
    clipboard: "Keeping notes",
    resting: "Napping",
    sleeping: "Come home",
    postcard: "Read postcard",
    approval: "Needs attention",
    pat: "Pet Chi and Bean",
    chi: "Chi",
    bean: "Bean",
    first: "Nice work today.",
    second: "Cuddle up!",
    egg: "Wait with Chi",
    warm: "So warm!",
  },
}[guiV2Locale]

export function IslandPortrait(props: { activity: keyof typeof poses; egg?: string }) {
  return (
    <Show when={props.egg} fallback={<DuoSprite pose={poses[props.activity]} />}>
      {(src) => <img class="island-egg" src={src()} draggable={false} alt="" />}
    </Show>
  )
}

export function IslandCompanions(props: { activity: IslandActivity; egg?: string; onMail: () => void }) {
  const [speaker, setSpeaker] = createSignal<"chi" | "bean">()
  let timer: ReturnType<typeof setTimeout>
  onCleanup(() => clearTimeout(timer))

  function pat() {
    clearTimeout(timer)
    setSpeaker("chi")
    timer = setTimeout(() => {
      if (props.egg) return setSpeaker(undefined)
      setSpeaker("bean")
      timer = setTimeout(() => setSpeaker(undefined), 2100)
    }, 1800)
  }

  const caption = () => {
    if (props.activity === "complete") return t("desktop.notify.complete")
    if (props.egg) return copy.egg
    return copy[props.activity]
  }
  const mail = () => props.activity === "sleeping" || props.activity === "postcard"
  const label = () => mail() ? caption() : props.egg ? copy.egg : copy.pat
  return (
    <button
      type="button"
      class="island-companions"
      data-action={mail() ? "island-mail" : "island-pat"}
      data-speaker={speaker()}
      aria-label={label()}
      aria-haspopup={mail() ? "dialog" : undefined}
      data-v2-tooltip={label()}
      onPointerDown={(event) => { if (!mail()) event.preventDefault() }}
      onClick={() => mail() ? props.onMail() : pat()}
    >
      <span class="island-portrait">
        <IslandPortrait activity={speaker() ? "cuddle" : props.activity} egg={props.egg} />
      </span>
      <span class="island-companion-caption" aria-live="polite">
        <Show when={speaker()} fallback={caption()}>
          {(who) => (
            <>
              <b>{copy[props.egg ? "chi" : who()]}</b>
              {props.egg ? copy.warm : who() === "chi" ? copy.first : copy.second}
            </>
          )}
        </Show>
      </span>
    </button>
  )
}
