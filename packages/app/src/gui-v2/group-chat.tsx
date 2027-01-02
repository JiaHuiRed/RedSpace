import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { classifyClipboard, normalizePaste } from "@/components/prompt-input/paste"
import { createEffect, createMemo, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { CompanionPortrait, createCompanionAvatar } from "./companion-actions"
import { GROUP_IMAGE_TYPES } from "./group-chat-images"
import { GROUP_LIMIT, GROUP_PINS, groupMessageText, type GroupChat, type GroupMemory, type GroupMessage } from "./group-chat-store"
import { ImageDialog } from "./image-dialog"
import { SessionModelPicker } from "./session-model"
import { sideChatT as side } from "./side-chat.strings"
import { guiV2Locale } from "./strings"
import { bindShortcut, findTextKey, matchesSendShortcut } from "./workspace-shortcuts"
import "./group-chat.css"

const zh = guiV2Locale === "zh"
export const groupTitle = zh ? "我们仨" : "Us three"
export const quoteGroup = zh ? "引用到群聊" : "Quote to group"
const locate = zh ? "消息定位" : "Find a message"
const memory = zh ? "群记忆" : "Group memory"
const settings = zh ? "伙伴模型" : "Companion models"
const mention = zh ? "提及伙伴" : "Mention a companion"
const addImage = zh ? "添加图片" : "Add images"
const previewImage = zh ? "查看图片" : "View image"
const imageLimit = zh ? "每条最多 4 张图片，合计不超过 8 MB。" : "Up to 4 images per message, 8 MB in total."
const tooLong = zh ? "草稿放不下这段引用，请选短一些。" : "Select a shorter passage to fit the draft."
const seats = [0, 1] as const
const diaryLabels = {
  saved: zh ? "已写进日记" : "Saved in diary",
  saving: zh ? "正在写日记…" : "Saving…",
  failed: zh ? "日记未确认 · 重试" : "Diary not confirmed · Retry",
  available: zh ? "也写进这位伙伴的日记" : "Save in this speaker’s diary",
}

export function GroupChatPanel(props: {
  room: GroupChat
  client: OpencodeClient
  notice: (message: string) => void
}) {
  const { room } = props
  const { state } = room
  const [view, set] = createStore({
    menu: "" as "" | "history" | "pins" | "mention",
    bookmarks: false,
    settings: !room.ready() || !state.lines.length,
    filter: undefined as GroupMessage["from"] | undefined,
    query: "", target: "", bottom: !room.position, preview: "",
  })
  let panel!: HTMLElement
  let list!: HTMLDivElement
  let input!: HTMLTextAreaElement
  let picker!: HTMLInputElement
  let search!: HTMLInputElement
  let find!: HTMLButtonElement
  let trigger: HTMLButtonElement | undefined
  let frame = 0
  let mounted = true
  const busy = () => state.running !== undefined
  const who = (seat: 0 | 1 | undefined) => seat === undefined ? "" : room.name(seat)
  const matches = createMemo<Array<GroupMessage & Pick<GroupMemory, "diary">>>(() => {
    if (view.menu !== "pins" && view.menu !== "history") return []
    const source = view.menu === "history" ? state.lines : view.bookmarks ? state.pins : state.memories
    const q = view.query.toLowerCase().trim()
    return source.filter(line => (view.filter === undefined || line.from === view.filter) &&
      (!q || groupMessageText(line).toLowerCase().includes(q))).reverse()
  })
  function close() {
    set({ menu: "", query: "", filter: undefined })
  }
  function menu(kind: typeof view.menu, button: HTMLButtonElement) {
    const same = view.menu === kind
    close()
    if (same) return
    trigger = button
    if (kind === "pins") set("bookmarks", !state.memories.length && !!state.pins.length)
    set("menu", kind)
    if (kind === "history") search.focus()
    else panel.querySelector<HTMLButtonElement>(".group-menu button")?.focus()
  }
  function latest() {
    room.position = undefined
    list.scrollTop = list.scrollHeight
    set({ bottom: true, target: "" })
  }
  // Track just one visible message across tab switches, even if the next view is narrower.
  function scrolled() {
    if (!list.clientHeight) return
    const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30
    set("bottom", bottom)
    if (bottom) {
      room.position = undefined
      return
    }
    const top = list.getBoundingClientRect().top
    const rows = list.getElementsByTagName("article")
    let lo = 0, hi = rows.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid].getBoundingClientRect().bottom < top) lo = mid + 1
      else hi = mid
    }
    const first = rows[lo]
    if (first) room.position = { id: first.dataset.groupId!, offset: first.getBoundingClientRect().top - top }
  }
  function reveal(id: string, offset: number) {
    const row = Array.from(list.querySelectorAll<HTMLElement>("[data-group-id]")).find(n => n.dataset.groupId === id)
    if (!row) return false
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - offset
    scrolled()
    return true
  }
  async function earlier() {
    if (!await room.older() || !mounted) return false
    const saved = room.position
    if (saved) reveal(saved.id, saved.offset)
    else latest()
    return true
  }
  function loadMore() {
    return <Show when={state.before !== undefined}>
      <button class="group-earlier" type="button" disabled={state.paging} onClick={() => void earlier()}>
        {state.paging ? (zh ? "正在加载…" : "Loading…") : state.pageFailed ? (zh ? "加载失败，重试" : "Retry loading")
          : (zh ? "加载更早的消息" : "Load earlier messages")}
      </button>
    </Show>
  }
  async function jump(line: GroupMessage) {
    while (!reveal(line.id, 14)) {
      if (state.before === undefined) return props.notice(zh ? "未找到原消息，群记忆仍在。" : "Only the saved bookmark remains.")
      if (!await earlier() || !view.menu) return
    }
    close()
    set("target", line.id)
    trigger?.focus({ preventScroll: true })
  }
  bindShortcut(findTextKey, () => {
    if (!panel.contains(document.activeElement)) return false
    if (view.menu === "history") search.select()
    else menu("history", find)
  })
  const pinned = (line: GroupMessage) => state.pins.some(item => item.id === line.id)
  function pin(line: GroupMessage) {
    if (!room.pin(line)) props.notice(zh ? `最多钉住 ${GROUP_PINS} 条，请先移除一条。` : `Remove a bookmark first (limit ${GROUP_PINS}).`)
  }
  function address(seat: 0 | 1) {
    const tag = "@" + room.name(seat) + " "
    const previous = room.pair.find(p => state.draft.startsWith("@" + p.title + " "))
    if (!room.draft(tag + (previous ? state.draft.slice(previous.title.length + 2) : state.draft))) return props.notice(tooLong)
    close()
    input.focus()
    input.setSelectionRange(tag.length, tag.length)
  }
  function answer(line: GroupMessage) {
    const tagged = line.from === -1 ? "" : "@" + room.name(line.from) + " "
    const quote = groupMessageText(line).replace(/^/gm, "> ") + "\n\n"
    if (!room.draft(tagged + quote + state.draft)) return props.notice(tooLong)
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }
  function start(auto = false) {
    if (auto ? !room.ready() : !room.canSend()) return
    close()
    set("settings", false)
    latest()
    if (auto) void room.chat()
    else {
      void room.send()
      input.focus()
    }
  }
  function attach(files: File[]) {
    if (!files.length) return
    if (state.reading) return props.notice(zh ? "图片还在读取，请稍后再添加。" : "Wait for the images to finish loading.")
    close()
    input.focus()
    void room.attach(files)
  }
  function picture(id: string, history = false) {
    const [photo, update] = createStore({ blob: undefined as Blob | undefined, failed: false })
    let replacement!: HTMLInputElement
    const content = <Show when={history ? photo.blob : room.images[id]} keyed fallback={
      <Show when={history && photo.failed && room.pendingPhoto(id)} fallback={
        <span class="group-missing">{(history ? !photo.failed : state.reading) ? "…" : zh ? "图片不可用" : "Image unavailable"}</span>
      }>
        <input ref={replacement} hidden type="file" accept={GROUP_IMAGE_TYPES} onChange={async event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (!file) return
          const blob = await room.restorePhoto(id, file)
          if (!mounted) return
          if (blob) update({ blob, failed: false })
          else props.notice(zh ? "未能补回图片，请检查原图和可用空间。" : "Could not restore the image. Check the file and available space.")
        }} />
        <button class="group-missing" type="button" onClick={() => replacement.click()}>
          <Icon name="photo" size="small" />
          {zh ? "补回原图" : "Restore original"}
        </button>
      </Show>
    }>{blob => {
      const src = URL.createObjectURL(blob)
      onCleanup(() => URL.revokeObjectURL(src))
      return <button type="button" class="group-photo" aria-label={previewImage} onClick={() => set("preview", src)}>
        <img src={src} alt="" loading="lazy" draggable={false} onLoad={() => {
          if (view.bottom) list.scrollTop = list.scrollHeight
        }} />
      </button>
    }}</Show>
    if (!history) return content
    let slot!: HTMLDivElement
    onMount(() => {
      let reading: AbortController | undefined
      const observer = new IntersectionObserver(([entry]) => {
        if (!mounted || !slot.isConnected) return
        if (!entry.isIntersecting) {
          reading?.abort()
          reading = undefined
          update({ blob: undefined, failed: false })
          return
        }
        if (reading) return
        reading = new AbortController()
        const { signal } = reading
        void room.picture(id, signal).then(blob => {
          if (!signal.aborted) update({ blob, failed: !blob })
        })
      }, { root: list, rootMargin: "200px" })
      observer.observe(slot)
      onCleanup(() => {
        observer.disconnect()
        reading?.abort()
      })
    })
    return <div class="group-thumbnail" ref={slot}>{content}</div>
  }
  createEffect(on(() => state.loading, loading => {
    if (!loading) set("settings", !room.ready() || !state.lines.length)
  }, { defer: true }))
  createEffect(on(() => state.lines.at(-1)?.id, () => {
    if (!view.bottom) return
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(latest)
  }))
  onMount(() => {
    room.viewing(true)
    const resize = new ResizeObserver(() => {
      if (view.bottom) list.scrollTop = list.scrollHeight
    })
    resize.observe(list)
    if (room.position) frame = requestAnimationFrame(() => {
      const saved = room.position
      if (saved && !reveal(saved.id, saved.offset)) latest()
    })
    const outside = (event: PointerEvent) => {
      if (view.menu && event.target instanceof Element && !event.target.closest(".group-menu,[data-group-menu]")) close()
    }
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => {
      mounted = false
      room.viewing(false)
      resize.disconnect()
      cancelAnimationFrame(frame)
      document.removeEventListener("pointerdown", outside, true)
    })
  })
  const portraits = room.pair.map(person => createCompanionAvatar(() => ({
    client: props.client, companionID: person.id, soulID: person.detail,
  })))
  const avatar = (seat: 0 | 1) => <CompanionPortrait name={room.name(seat)} src={portraits[seat]()} />
  return (
    <section ref={panel} class="side-chat group-chat" aria-label={groupTitle} data-slot="group-chat"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !view.menu || isImeKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        close()
        trigger?.focus()
      }}>
      <header class="side-chat-header group-head">
        <span>{groupTitle}<small>{zh ? "3 人" : "3 members"}</small></span>
        <button type="button" aria-label={memory} data-group-menu="pins" aria-expanded={view.menu === "pins"}
          data-v2-tooltip={memory} onClick={e => menu("pins", e.currentTarget)}>
          <Icon name="pin" size="small" /><Show when={state.pins.length + state.memories.length}>{state.pins.length + state.memories.length}</Show>
          <Show when={state.memories.some(m => m.diary === "failed")}><span class="group-alert">!</span></Show>
        </button>
        <button ref={find} type="button" aria-label={locate} data-group-menu="history" aria-expanded={view.menu === "history"}
          data-v2-tooltip={locate} onClick={e => menu("history", e.currentTarget)}><Icon name="bullet-list" size="small" /></button>
        <button type="button" aria-label={settings} data-action="group-settings" aria-expanded={view.settings}
          data-v2-tooltip={settings} onClick={() => set("settings", !view.settings)}><Icon name="sliders" size="small" /></button>
      </header>
      <div class="side-chat-choices group-models" hidden={!view.settings}>
        <Show when={!state.loading}><For each={seats}>{seat => <div>
          <span>{room.name(seat)}</span>
          <SessionModelPicker client={props.client} directory={room.pair[seat].directory}
            recentCompanionID={room.pair[seat].id} restoreRecent initialModel={state.models[seat]}
            initialVariant={state.models[seat]?.variant}
            sideChat={{ get locked() { return busy() }, placeholder: side("choose"), search: side("search") }}
            onSelect={(model, variant) => model && room.model(seat, { ...model, variant })} />
        </div>}</For></Show>
        <div class="group-options">
          <button type="button" aria-pressed={state.direct} disabled={busy() || state.loading} onClick={() => room.toggle("direct")}
            data-v2-tooltip={zh ? "发言时将自己的近期私聊和相关回忆带给所选模型" : "Use the speaker’s recent chats and related memories with their model"}>
            <Icon name={state.direct ? "check" : "plus"} size="small" />{zh ? "带上各自的私聊" : "Personal context"}
          </button>
          <button type="button" aria-pressed={state.diary} disabled={busy() || state.loading} onClick={() => room.toggle("diary")}
            data-v2-tooltip={zh ? "伙伴可以把自己喜欢的群记忆写进自己的日记" : "Let each speaker keep their favorite moments in their own diary"}>
            <Icon name={state.diary ? "check" : "plus"} size="small" />{zh ? "伙伴可写日记" : "Personal diaries"}
          </button>
        </div>
      </div>
      <div class="group-stage">
        <div class="group-feed" ref={list} role="log" aria-label={groupTitle} onScroll={() => {
          scrolled()
          if (!view.bottom && list.scrollTop <= 24 && state.before !== undefined && !state.paging && !state.pageFailed)
            void earlier()
        }}>
          {loadMore()}
          <Show when={!state.lines.length}>
            <div class="group-empty">
              <div class="group-portraits">{avatar(0)}{avatar(1)}</div>
              <strong>{room.name(0)}{zh ? "、" : ", "}{room.name(1)}{zh ? "，还有你" : " and you"}</strong>
              <span>{zh ? "说句话，或者听她们自己聊。" : "Say something or let them start."}</span>
              <small>{zh ? "伙伴会把群消息和群记忆带给所选模型。开启「带上各自的私聊」后，也能聊起你们单独说过的事。每次接话消耗模型额度。" :
                "Each reply uses the selected model, group messages and memories. Personal context lets each speaker bring up your one-on-one chats."}</small>
            </div>
          </Show>
          <For each={state.lines}>{(line, index) => {
            const person = line.from
            const before = () => state.lines[index() - 1]
            const time = () => !before() || line.time - before().time > 300_000
            const grouped = () => !time() && before().from === person
            const save = () => pinned(line) ? (zh ? "移出群记忆" : "Remove bookmark") : (zh ? "记在群里" : "Bookmark")
            const reply = zh ? "引用回复" : "Quote reply"
            return <>
              <Show when={time()}><time>{new Date(line.time).toLocaleString(zh ? "zh-CN" : "en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time></Show>
              <article data-group-id={line.id} data-seat={person} data-highlight={line.id === view.target || undefined}>
                <div class="group-author"><Show when={person !== -1 && !grouped()}>
                  <button type="button" aria-label={"@" + room.name(person)} onClick={() => person !== -1 && address(person)}>
                    {person !== -1 && avatar(person)}
                  </button>
                </Show></div>
                <div class="group-content">
                  <Show when={person !== -1 && !grouped()}><span>{room.name(person)}</span></Show>
                  <div class="group-bubble">
                    <Show when={line.images?.length}>
                      <div class="group-photos"><For each={line.images}>{id => picture(id, true)}</For></div>
                    </Show>
                    <Show when={line.text}><span>{line.text}</span></Show>
                  </div>
                </div>
                <div class="group-actions">
                  <button type="button" aria-label={reply} data-v2-tooltip={reply} onClick={() => answer(line)}><Icon name="arrow-undo-down" size="small" /></button>
                  <button type="button" aria-label={save()} data-v2-tooltip={save()} aria-pressed={pinned(line)}
                    onClick={() => pin(line)}><Icon name="pin" size="small" /></button>
                </div>
              </article>
            </>
          }}</For>
        </div>
        <Show when={!view.bottom}><button type="button" class="group-latest" onClick={latest}>{zh ? "回到最新" : "Latest"} ↓</button></Show>
        <Show when={view.menu}>
          <div class="group-menu" data-kind={view.menu}>
            <Show when={view.menu === "pins"}>
              <div class="group-filters">
                <button type="button" aria-pressed={!view.bookmarks} onClick={() => set({ bookmarks: false, query: "" })}>
                  {zh ? "伙伴记下的" : "Memories"} · {state.memories.length}
                </button>
                <button type="button" aria-pressed={view.bookmarks} onClick={() => set({ bookmarks: true, query: "" })}>
                  {zh ? "我钉住的" : "Bookmarks"} · {state.pins.length}
                </button>
              </div>
              <Show when={(state.memories.length > 6 || view.query) && !view.bookmarks}>
                <input type="search" aria-label={memory} placeholder={zh ? "找一件趣事…" : "Find a memory…"}
                  value={view.query} onInput={e => set("query", e.currentTarget.value)} />
              </Show>
            </Show>
            <Show when={view.menu === "history"}>
              <input ref={search} type="search" aria-label={locate} placeholder={zh ? "找一句话…" : "Find a message…"}
                value={view.query} onInput={e => set("query", e.currentTarget.value)} />
              <div class="group-filters">
                <For each={[undefined, ...seats, -1] as const}>{from =>
                  <button type="button" aria-pressed={view.filter === from} onClick={() => set("filter", from)}>
                    {from === undefined ? (zh ? "全部" : "All") : room.name(from)}
                  </button>}
                </For>
              </div>
            </Show>
            <Show when={view.menu === "mention"} fallback={
              <div class="group-matches">
                <For each={matches()} fallback={<p>{view.menu === "pins" && !view.query
                  ? view.bookmarks ? (zh ? "点消息旁的图钉，留下想一起记住的话。" : "Pin a message to remember it together.")
                    : (zh ? "伙伴们记下的趣事会留在这里。" : "Moments your companions remember will appear here.")
                  : (zh ? "没有找到消息" : "No matches")}</p>}>{line =>
                  <div>
                    <div class="group-item">
                      <button type="button" class="group-match" onClick={() => jump(line)}>
                        <small>{room.name(line.from)}<Show when={view.menu === "pins"}> · {new Date(line.time).toLocaleDateString(zh ? "zh-CN" : "en")}</Show></small>
                        <span>{groupMessageText(line)}</span>
                      </button>
                      <Show when={view.menu === "pins" && !view.bookmarks}>
                        <button type="button" class="group-diary" data-diary={line.diary || "available"}
                          disabled={line.diary === "saving" || line.diary === "saved"}
                          onClick={() => void room.remember(line.id)}>
                          {diaryLabels[line.diary ?? "available"]}
                        </button>
                      </Show>
                    </div>
                    <Show when={view.menu === "pins" && view.bookmarks}>
                      <button type="button" aria-label={zh ? "移出群记忆" : "Remove bookmark"} onClick={() => pin(line)}><Icon name="close" size="small" /></button>
                    </Show>
                    <Show when={view.menu === "pins" && !view.bookmarks}>
                      <button type="button" aria-label={zh ? "移出群记忆，保留个人日记" : "Remove group memory, keep personal diary"}
                        data-v2-tooltip={zh ? "只移出群记忆" : "Remove from group only"}
                        disabled={line.diary === "saving"}
                        onClick={() => room.forget(line.id)}><Icon name="close" size="small" /></button>
                    </Show>
                  </div>}
                </For>
                <Show when={view.menu === "history"}>{loadMore()}</Show>
              </div>
            }>
              <For each={seats}>{seat =>
                <button type="button" onClick={() => address(seat)}>{avatar(seat)}{room.name(seat)}</button>}
              </For>
            </Show>
          </div>
        </Show>
      </div>
      <div class="group-status" role="status">
        <Show when={state.loading}>{zh ? "正在读取群聊…" : "Loading group history…"}</Show>
        <Show when={state.syncFailed || state.conflict}>
          <button type="button" onClick={() => void room.retrySync()}>
            {state.conflict ? (zh ? "群设置有冲突 · 用本窗口设置覆盖" : "Settings conflict · Replace with this window’s settings")
              : (zh ? "群聊未同步 · 重试" : "Group history not synced · Retry")}
          </button>
        </Show>
        <Show when={state.pendingPhotos && !state.syncFailed && !state.conflict}>
          {zh ? "缺图消息暂存本机，不影响其他消息同步。" : "Messages missing images are kept locally. Other messages still sync."}
          <button type="button" onClick={() => void room.retrySync()}>{side("retry")}</button>
        </Show>
        <Show when={!state.loading && !room.ready() && !view.settings}>
          <button type="button" onClick={() => set("settings", true)}>{zh ? "给两位伙伴选模型" : "Choose both models"}</button>
        </Show>
        <Show when={busy()}>{who(state.running)}{zh ? "正在输入…" : " is typing…"}</Show>
        <Show when={state.failed !== undefined}>
          <Show when={state.needsVision} fallback={side("error.failed")}>
            <button type="button" onClick={() => set("settings", true)}>
              {who(state.failed)}{zh ? "的模型不支持看图，点此更换" : " needs a vision model. Change model"}
            </button>
          </Show>
          <button type="button" onClick={() => void room.retry()}>{side("retry")}</button>
        </Show>
        <Show when={state.passed}>{zh ? "这次没接话" : "Passed this turn"}</Show>
        <Show when={!state.saved || !state.draftSaved || !state.imagesSaved}>{side("unsaved")}</Show>
        <Show when={state.reading}>{zh ? "正在读取图片…" : "Loading images…"}</Show>
        <Show when={state.imageError === "limit"}>{imageLimit}</Show>
        <Show when={state.imageError === "storage"}>{zh ? "原图暂存失败，图片未添加。请检查可用空间后重新添加。" : "Image not added. Check available storage and try again."}</Show>
        <Show when={state.imageError === "read"}>{zh ? "无法读取，请选用 3200 万像素以内的 PNG、JPEG 或 WebP 图片。" : "Use a valid PNG, JPEG or WebP image up to 32 MP."}</Show>
      </div>
      <div class="group-composer"
        onDragOver={e => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault() }}
        onDrop={e => {
          if (!e.dataTransfer?.files.length) return
          e.preventDefault()
          e.stopPropagation()
          attach(Array.from(e.dataTransfer.files))
        }}>
        <Show when={state.draftImages.length}>
          <div data-slot="group-images" class="group-images">
            <For each={state.draftImages}>{id => <div>
              {picture(id)}
              <button type="button" data-action="group-remove-image" aria-label={zh ? "移除图片" : "Remove image"}
                onClick={() => { room.removeImage(id); input.focus() }}><Icon name="close" size="small" /></button>
            </div>}</For>
          </div>
        </Show>
        <textarea ref={input} rows="2" data-slot="side-chat-input" aria-label={groupTitle} maxlength={GROUP_LIMIT}
          placeholder={busy() ? (zh ? "我插一句…" : "Jump in…") : (zh ? "发消息，或 @ 一位伙伴…" : "Message or @ someone…")}
          value={state.draft} onInput={e => room.draft(e.currentTarget.value)}
          onPaste={e => {
            if (!e.clipboardData) return
            const { files, text } = classifyClipboard(e.clipboardData)
            if (!files.length) return
            e.preventDefault()
            if (text) {
              const value = normalizePaste(text)
              if (input.value.length + value.length - (input.selectionEnd - input.selectionStart) > GROUP_LIMIT)
                return props.notice(tooLong)
              if (!document.execCommand?.("insertText", false, value)) {
                input.setRangeText(value, input.selectionStart, input.selectionEnd, "end")
                room.draft(input.value)
              }
            }
            attach(files)
          }}
          onKeyDown={event => {
            if (!isImeKey(event) && matchesSendShortcut(event)) {
              event.preventDefault()
              event.stopPropagation()
              start()
            }
          }} />
        <div class="group-controls">
          <button type="button" data-group-menu="mention" aria-label={mention} aria-expanded={view.menu === "mention"}
            onClick={e => menu("mention", e.currentTarget)}>@</button>
          <input ref={picker} type="file" accept={GROUP_IMAGE_TYPES} multiple hidden onChange={e => {
            const files = Array.from(e.currentTarget.files ?? [])
            e.currentTarget.value = ""
            attach(files)
          }} />
          <button type="button" data-action="group-attach-image" aria-label={addImage} disabled={state.reading}
            data-v2-tooltip={`${addImage} · ${imageLimit}`} onClick={() => picker.click()}><Icon name="photo" /></button>
          <button type="button" data-action="group-auto" disabled={!busy() && !room.ready()}
            data-v2-tooltip={zh ? "每次最多 6 条，随时可以插话" : "Up to 6 replies. Jump in anytime."}
            onClick={() => busy() ? room.stop() : start(true)}>
            <Icon name={busy() ? "stop" : "speech-bubble"} size="small" />
            {busy() ? (zh ? "先停一下" : "Stop") : (zh ? "你俩聊" : "Let them chat")}
          </button>
          <button type="button" aria-label={zh ? "发送到群聊" : "Send to group"} data-action="group-send"
            disabled={!room.canSend()} onClick={() => start()}><Icon name="arrow-up" /></button>
        </div>
      </div>
      <Show when={view.preview} keyed>{src =>
        <ImageDialog src={src} filename={previewImage} onClose={() => set("preview", "")} />
      }</Show>
    </section>
  )
}
