import { createSignal, For, onCleanup, onMount, Show, useContext } from "solid-js"
import { DuoSprite } from "@/pet/baby-sprite"
import { episodes } from "@/pet/duo"
import { PostOffice } from "@/pet/post-office"
import { CottageYard } from "./cottage-yard"
import { t } from "./strings"
import { useCompanionGuests, WorkspacePetContext } from "./workspace-pet"

// Window positions are offsets in the two 2172 × 724 cottage illustrations.
const windows = [0, 368]
export const cottageCapacity = windows.length
const coffee = episodes.find((episode) => episode.id === "coffee")!.beats

function nightAtHome() {
  const hour = new Date().getHours()
  return hour < 6 || hour >= 18
}

function CoffeeScene() {
  const [index, setIndex] = createSignal(-1)
  const beat = () => coffee[index()]
  let timer: ReturnType<typeof setTimeout>
  onCleanup(() => clearTimeout(timer))
  function next() {
    clearTimeout(timer)
    setIndex((i) => (i + 1) % coffee.length)
    timer = setTimeout(() => setIndex(-1), 4800)
  }
  return (
    <button type="button" class="cottage-guests" onClick={next} aria-label={t("companion.home.coffee")}>
      <DuoSprite pose={beat()?.pose ?? "cup"} />
      <span role="status" lang="zh">
        <Show when={beat()} keyed>
          {(line) => (
            <span class="cottage-speech">
              <b>{line.who}</b>
              {line.line}
            </span>
          )}
        </Show>
      </span>
    </button>
  )
}

function Visitors(props: { night: boolean }) {
  const { solo, egg, night } = useCompanionGuests()
  return (
    <Show
      when={!solo() && !egg()}
      fallback={
        <div class="cottage-guests" aria-hidden="true">
          <img class="cottage-chi" src={props.night ? "/pet/01-idle-look.png" : "/pet/02-idle-coffee.png"} alt="" />
          <Show when={egg()}>{(src) => <img class="cottage-egg" src={src()} alt="" />}</Show>
        </div>
      }
    >
      <Show when={props.night || night() === "sleeping"} fallback={<CoffeeScene />}>
        <div class="cottage-guests" role="img" aria-label={t("companion.home.sleep")}>
          <DuoSprite pose="sleep" />
          <span class="cottage-snooze" aria-hidden="true">
            z<sup>z</sup>
          </span>
        </div>
      </Show>
    </Show>
  )
}

export function CompanionCottage(props: { residents: number }) {
  const [night, setNight] = createSignal(nightAtHome())
  const controller = useContext(WorkspacePetContext)?.baby
  const guest = () => {
    const record = controller?.view.record
    return record?.born && !record.paused && !record.detached && controller?.view.ready ? record : undefined
  }
  // Only wake at dawn/dusk. A manual preview lasts until then or until leaving home.
  onMount(() => {
    let timer: ReturnType<typeof setTimeout>
    function schedule() {
      const edge = new Date()
      const hour = edge.getHours()
      edge.setHours(hour < 6 ? 6 : hour < 18 ? 18 : 30, 0, 0, 0)
      timer = setTimeout(() => {
        setNight(nightAtHome())
        schedule()
      }, edge.getTime() - Date.now())
    }
    schedule()
    onCleanup(() => clearTimeout(timer))
  })
  return (
    <>
      <header class="gui-v2-companion-home-head">
        <h1 class="gui-v2-title" data-slot="mode-title">
          {t("companion.home.title")}
        </h1>
        <span class="cottage-count">
          {t("companion.home.rooms")} {props.residents} / {cottageCapacity}
        </span>
        <div class="cottage-time" role="group" aria-label={t("companion.home.light")}>
          <For each={[false, true]}>
            {(dark) => (
              <button type="button" aria-pressed={dark === night()} onClick={() => setNight(dark)}>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <Show
                    when={dark}
                    fallback={
                      <>
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
                      </>
                    }
                  >
                    <path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" />
                  </Show>
                </svg>
                {t(dark ? "companion.home.night" : "companion.home.day")}
              </button>
            )}
          </For>
        </div>
      </header>
      <div class="gui-v2-companion-house" data-night={night()}>
        <div class="cottage-scene" data-post={guest() ? "" : undefined}>
          <img class="cottage-landscape" alt="" src="/companion/cottage-day.webp" />
          <img class="cottage-landscape" alt="" src="/companion/cottage-night.webp" />
          <svg class="cottage-windows" viewBox="0 0 2172 724" aria-hidden="true">
            <For each={windows}>
              {(offset, i) => (
                <path
                  class="gui-v2-house-window"
                  transform={"translate(" + offset + " 0)"}
                  data-lit={props.residents > i() ? "" : undefined}
                  d="M853 363h44v41h-44zM906 363h44v41h-44zM853 412h44v38h-44zM906 412h44v38h-44z"
                />
              )}
            </For>
          </svg>
          <div class="cottage-motes" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
          <Show when={guest()} fallback={<Visitors night={night()} />}>{(baby) => (
            <>
              <CottageYard baby={baby()} night={night()}>
                <Visitors night={night()} />
              </CottageYard>
              <PostOffice controller={controller!} cottage />
            </>
          )}</Show>
        </div>
      </div>
    </>
  )
}
