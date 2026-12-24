import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { favorite, isKeepsake, keepsakes, type Baby, type Keepsake, type Lesson, type WorkStamp } from "@redcode-ai/ui/token-baby"
import type { BabyController } from "./baby-controller"
import { letterText, titles } from "./letters"
import { NightMail } from "./night-mail"
import { activityName, workFacts, type Fact } from "./work-report"
import "./post-office.css"

export function WorkReceipt(props: { stamp: WorkStamp; tone?: Lesson; sealed?: boolean }) {
  const facts = createMemo(() => workFacts(props.stamp, props.tone))
  const [selected, select] = createSignal<Fact["key"]>("work")
  const active = () => facts().find((f) => f.key === selected()) ?? facts()[0]
  return (
    <section class="bean-receipt" aria-label={props.sealed ? "寄信时的收工记录" : "本机最近收工"}>
      <header>
        <strong>{props.sealed ? "寄信时" : "最近收工"} · {activityName(props.stamp)}</strong>
        <span>工具完成 {props.stamp.tools} 次</span>
      </header>
      <div class="bean-facts">
        <For each={facts()}>{(fact) => (
          <button type="button" aria-pressed={active().key === fact.key} onClick={() => select(fact.key)}>
            {fact.label}<strong>{fact.value}</strong>
          </button>
        )}</For>
      </div>
      <div class="bean-review" aria-live="polite">
        <div><b>赤</b>{active().chi}</div>
        <div><b>赤豆</b>{active().bean}</div>
      </div>
      <small>本机主会话 · 用量单位 Token，累计不含子代理。未报全的指标不显示。</small>
    </section>
  )
}

export function Envelope() {
  return (
    <svg viewBox="0 0 40 32" width="26" height="22" aria-hidden="true">
      <rect x="1" y="2" width="38" height="28" rx="4" fill="#fff4cf" stroke="#a04a32" stroke-width="2" />
      <path d="m2 28 17-14 19 14M2 5l18 14L38 5" fill="#ffdfae" stroke="#bf6845" stroke-width="1.8" stroke-linejoin="round" />
      <circle cx="20" cy="18" r="7" fill="#ba3644" />
      <path d="M17 20q3-7 6 0q0 2-3 1-3 1-3-1" fill="#ffe9be" />
      <For each={[17, 20, 23]}>{(x) => <circle fill="#ffe9be" cx={x} cy={x === 20 ? 15 : 16} r="1.2" />}</For>
    </svg>
  )
}

const voice = { hug: "黏人的赤豆", look: "好奇的赤豆", joke: "调皮的赤豆" }
const pages = ["收工", "信件", "晚安", "布置"] as const
type Page = (typeof pages)[number]

export function MailDialog(props: { b: Baby; controller: BabyController; close: () => void }) {
  const c = props.controller
  const inbox = () => props.b.post?.inbox
  const album = () => props.b.post?.album ?? []
  const [view, set] = createStore({
    page: (props.b.night?.waiting ? "晚安" : inbox() || !props.b.last ? "信件" : "收工") as Page,
    bond: 0,
  })
  const letter = () => album().find((l) => l.bond === view.bond) ?? album().at(-1)
  const placed = (id: Keepsake) => props.b.post?.placed.includes(id)
  const locked = () => props.b.paused || c.view.busy
  let dialog!: HTMLDialogElement
  onMount(() => {
    dialog.showModal()
    onCleanup(() => dialog.close())
  })
  const place = (id: Keepsake) => (
    <button type="button" class="post-place" disabled={locked()} onClick={() => c.change(id)}>
      <img alt="" src={`/companion/${id}.svg`} />
      <span>{titles[id]}</span>
      <b>{placed(id) ? "收回本子" : id === "bell" ? "装在门边" : "摆进院子"}</b>
    </button>
  )
  return (
    <dialog class="bean-post" aria-label="赤豆邮局" ref={dialog} lang="zh"
      onCancel={(e) => { e.preventDefault(); props.close() }}
      onKeyDown={(e) => { if (e.key === "Escape") e.stopPropagation() }}
      onClick={(e) => { if (e.target === dialog) props.close() }}
    >
      <div class="post-content">
        <header class="post-head">
          <Envelope /><strong>赤豆邮局</strong>
          <button type="button" aria-label="关闭邮局" onClick={props.close}>×</button>
        </header>
        <nav aria-label="邮局栏目">
          <For each={pages}>{(page) => (
            <button type="button" aria-pressed={page === view.page} onClick={() => set("page", page)}>
              {page}{page === "信件" && (inbox() ? " · 待拆" : ` ${album().length}`)}
              {page === "晚安" && props.b.night?.waiting && " · 回信"}
            </button>
          )}</For>
        </nav>
        <Show when={c.view.error}><div role="alert">{c.view.error}</div></Show>
        <Show when={props.b.paused}><small>陪伴已暂停，可以重读旧信。恢复后再收寄和布置。</small></Show>
        <Show when={view.page === "晚安"}><NightMail b={props.b} controller={c} /></Show>
        <Show when={view.page === "收工"}>
          <Show when={props.b.last} fallback={<p>下次完成本机任务，赤会把收工记录放在这里。</p>}>
            {(s) => <WorkReceipt stamp={s()} tone={favorite(props.b)} />}
          </Show>
        </Show>
        <Show when={view.page === "信件"}>
          <Show when={inbox()}>{(mail) => (
            <button type="button" class="post-unseal" disabled={locked()} onClick={() => {
              set("bond", mail().bond)
              void c.change("open")
            }}>
              <Envelope />
              <span>{mail().bond === props.b.post?.sent ? "寄给下次见面的你" : "赤豆想和你重读一封旧信"}</span>
              <b>拆开来信</b>
            </button>
          )}</Show>
          <Show when={letter()} fallback={
            <p>{props.b.bond < 8 ? "羁绊 8 时，赤豆会寄出第一封信。" : inbox() ? "信会一直等你，拆开后自动收进小本子。" : "下一次收工，来信箱看看吧。"}</p>
          }>{(item) => (
            <>
              <article class="post-paper">
                <div class="post-seal">羁绊<br />{item().bond}</div>
                <h3>{titles[item().subject]}</h3>
                <p>{letterText(item())}</p>
                <footer>—— {voice[item().tone]}</footer>
              </article>
              <Show when={item().subject} keyed>{(id) => isKeepsake(id) && place(id)}</Show>
              <Show when={item().stamp}>{(stamp) => <WorkReceipt stamp={stamp()} tone={item().tone} sealed />}</Show>
              <Show when={album().length > 1}>
                <div class="post-album" role="group" aria-label="已收来信">
                  <For each={album().slice().reverse()}>{(l) => (
                    <button type="button" aria-pressed={l.bond === item().bond} onClick={() => set("bond", l.bond)}>
                      {titles[l.subject]} <small>· {l.bond}</small>
                    </button>
                  )}</For>
                </div>
              </Show>
            </>
          )}</Show>
        </Show>
        <Show when={view.page === "布置"}>
          <p>随信寄来的纪念物收在这里。摆好后，到伙伴小屋点一点，看看她们怎么回应。</p>
          <For each={keepsakes}>{(id) => (
            <Show when={album().some((l) => l.subject === id)} fallback={
              <div class="post-waiting">{titles[id]}<span>{id === "bell" && props.b.bond < 16 ? "羁绊 16" : "等待来信"}</span></div>
            }>{place(id)}</Show>
          )}</For>
        </Show>
      </div>
    </dialog>
  )
}

export function PostOffice(props: { controller: BabyController; cottage?: boolean }) {
  const [open, setOpen] = createSignal(false)
  const b = () => props.controller.view.record
  const unread = () => !!(b()?.post?.inbox || b()?.night?.waiting)
  return (
    <>
      <button type="button" class={props.cottage ? "cottage-postbox" : "bean-post-entry"}
        aria-label={unread() ? "赤豆邮局 · 有待拆来信" : "赤豆邮局"} aria-haspopup="dialog"
        data-unread={unread()} onClick={() => setOpen(true)}>
        <Envelope />
        <Show when={!props.cottage}>赤豆邮局 <span>{unread() ? "有信等你拆" : "收工 · 信件 · 晚安 · 布置"} ›</span></Show>
      </button>
      <Show when={open() && b()}>{(record) => <MailDialog b={record()} controller={props.controller} close={() => setOpen(false)} />}</Show>
    </>
  )
}
