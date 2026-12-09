// 梦境日记阅读器：一次读完受控大小的 DREAMS.md，再按条目分页，默认最新一篇。
// 生成由桌面 sidecar 的 dream owner 按条件自动进行，这里没有手动生成入口。
// 做梦模型独立保存：选中立即启用，关闭传 null；首次开启退回当前会话模型。
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import type { CompanionDetails, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import { Markdown } from "@redcode-ai/ui/markdown"
import { parseDreamDiary, type DreamEntry } from "@/utils/dream-diary"
import { guiV2Locale } from "./strings"
import { chatToolsT as t, type ChatToolsKey } from "./chat-companion-tools.strings"
import "./chat-companion-tools.css"

export type DreamModel = { providerID: string; modelID: string }

type DreamPhase = "off" | "awake" | "resting" | "dreaming"
type DreamResult = "written" | "interrupted" | "unavailable" | "empty" | "failed"

// 生成的 SDK 类型只声明了对象，服务端用 null 关闭做梦；调用点保留窄本地契约。
type DreamCompanionClient = {
  companion: {
    get(
      input: { id: string },
      options: { throwOnError: true; signal?: AbortSignal },
    ): Promise<{ data: CompanionDetails }>
    dreams(
      input: { id: string },
      options: { throwOnError: true; signal?: AbortSignal },
    ): Promise<{ data: { content: string } }>
    update(
      input: { id: string; companionUpdateInput: { dreamModel: DreamModel | null } },
      options: { throwOnError: true },
    ): Promise<{ data: CompanionDetails }>
  }
}

const PHASE_KEY: Record<DreamPhase, ChatToolsKey> = {
  off: "dreams.phase.off",
  awake: "dreams.phase.awake",
  resting: "dreams.phase.resting",
  dreaming: "dreams.phase.dreaming",
}

const RESULT_KEY: Record<DreamResult, ChatToolsKey> = {
  written: "dreams.result.written",
  interrupted: "dreams.result.interrupted",
  unavailable: "dreams.result.unavailable",
  empty: "dreams.result.empty",
  failed: "dreams.result.failed",
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const DREAM_TITLE = /^ {0,3}#{1,6}[ \t]+dream[ \t]+diary[ \t]*#*[ \t]*$/i

// 私有日记里的远程图片一旦渲染就会向外部地址发请求；统一降级为链接，正文里的围栏保持原样。
// V1 弹窗里的同一段清洗没有导出，这里保留同口径实现；修改时两边要一起核对。
function prepare(markdown: string) {
  let fence: string | undefined
  return markdown
    .split("\n")
    .map((line) => {
      const marker = FENCE.exec(line)?.[1]
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
        return line
      }
      if (marker) {
        fence = marker
        return line
      }
      return line
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(DREAM_TITLE, "")
        .replace(/<img\b[^>]*>/gi, (tag) => {
          const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
          const url = src?.[1] ?? src?.[2] ?? src?.[3]
          if (!url) return ""
          const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
          return `[${alt?.[1] ?? alt?.[2] ?? url}](${url})`
        })
        .replace(
          /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g,
          (_match, alt: string, url: string) => `[${alt || url}](${url})`,
        )
    })
    .join("\n")
}

function dateParts(date: string | undefined) {
  const match = date?.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

const modelKey = (model: DreamModel) => `${model.providerID}:${model.modelID}`

function parseModel(key: string): DreamModel | undefined {
  const at = key.indexOf(":")
  if (at <= 0 || at === key.length - 1) return
  return { providerID: key.slice(0, at), modelID: key.slice(at + 1) }
}

type DiaryState = { status: "loading" | "ready" | "error"; entries: DreamEntry[] }
type Group = { key: string; year?: number; month?: number; count: number; index: number }

export function DreamDiary(props: {
  client: OpencodeClient
  directory: string
  companionID: string
  companionName?: string
  model?: DreamModel
  onClose: () => void
}) {
  let dialog!: HTMLDialogElement
  let article: HTMLElement | undefined
  let disposed = false
  const controller = new AbortController()

  const [detail, setDetail] = createSignal<CompanionDetails>()
  const [diary, setDiary] = createSignal<DiaryState>({ status: "loading", entries: [] })
  const [catalog, setCatalog] = createSignal<Array<{ key: string; label: string }>>([])
  const [choice, setChoice] = createSignal("")
  const [selected, setSelected] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const [saveError, setSaveError] = createSignal<ChatToolsKey>()

  const companion = () => props.client as unknown as DreamCompanionClient

  async function loadDetail() {
    try {
      const { data } = await companion().companion.get(
        { id: props.companionID },
        { throwOnError: true, signal: controller.signal },
      )
      if (!disposed) setDetail(data)
    } catch {
      // 状态行读不到不挡住正文阅读。
    }
  }

  async function loadDiary() {
    setDiary({ status: "loading", entries: [] })
    try {
      const { data } = await companion().companion.dreams(
        { id: props.companionID },
        { throwOnError: true, signal: controller.signal },
      )
      if (!disposed) setDiary({ status: "ready", entries: parseDreamDiary(data.content) })
    } catch {
      if (!disposed) setDiary({ status: "error", entries: [] })
    }
  }

  async function loadCatalog() {
    try {
      const { data } = await props.client.config.providers(
        { directory: props.directory },
        { throwOnError: true, signal: controller.signal },
      )
      if (disposed) return
      const options: Array<{ key: string; label: string }> = []
      for (const provider of data.providers) {
        for (const model of Object.values(provider.models)) {
          options.push({ key: `${provider.id}:${model.id}`, label: `${provider.name} · ${model.name}` })
        }
      }
      setCatalog(options.sort((left, right) => left.label.localeCompare(right.label)))
    } catch {
      // 目录失败时仍保留下拉里的已选模型与会话模型两项。
    }
  }

  onMount(() => {
    if (!dialog.open) dialog.showModal()
    void loadDetail()
    void loadDiary()
    void loadCatalog()
  })
  onCleanup(() => {
    disposed = true
    controller.abort()
    if (dialog?.open) dialog.close()
  })

  // 只在新的梦境落笔后重取；打开弹窗本身不轮询整份文件。
  createEffect(
    on(
      () => detail()?.dream?.lastDreamAt,
      (value, previous) => {
        if (previous === undefined || value === undefined || value === previous) return
        void loadDiary()
      },
      { defer: true },
    ),
  )

  const dreamModel = () => detail()?.dream?.model
  createEffect(
    on(
      dreamModel,
      (model) => {
        if (model) setChoice(modelKey(model))
      },
      { defer: true },
    ),
  )
  createEffect(() => {
    if (!choice() && props.model) setChoice(modelKey(props.model))
  })

  const options = createMemo(() => {
    const map = new Map<string, string>()
    for (const item of catalog()) map.set(item.key, item.label)
    for (const model of [dreamModel(), props.model]) {
      if (!model) continue
      const key = modelKey(model)
      if (!map.has(key)) map.set(key, `${model.providerID} / ${model.modelID}`)
    }
    return [...map.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((left, right) => left.label.localeCompare(right.label))
  })

  const enabled = () => (detail()?.dream?.phase ?? "off") !== "off"

  const status = createMemo(() => {
    const dream = detail()?.dream
    if (!dream) return ""
    const parts = [t(PHASE_KEY[dream.phase])]
    if (dream.lastResult) parts.push(t(RESULT_KEY[dream.lastResult]))
    if (dream.model)
      parts.push(t("dreams.model", { model: `${dream.model.providerID}/${dream.model.modelID}` }))
    return parts.join(" · ")
  })

  async function save(model: DreamModel | null) {
    if (busy()) return
    setBusy(true)
    setSaveError(undefined)
    try {
      const { data } = await companion().companion.update(
        { id: props.companionID, companionUpdateInput: { dreamModel: model } },
        { throwOnError: true },
      )
      if (!disposed) setDetail(data)
    } catch {
      if (disposed) return
      setSaveError("dreams.toggleFailed")
      // 保存没落盘就不让下拉假装成功；回到服务端当前模型。
      const current = dreamModel()
      setChoice(current ? modelKey(current) : "")
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  async function toggle() {
    if (busy()) return
    const next = !enabled()
    const model = parseModel(choice()) ?? props.model
    if (next && !model) {
      setSaveError("dreams.modelMissing")
      return
    }
    await save(next ? model! : null)
  }

  async function pick(key: string) {
    setChoice(key)
    const model = parseModel(key)
    if (model) await save(model)
  }

  const entries = () => diary().entries
  const index = () => Math.min(selected(), Math.max(0, entries().length - 1))
  const current = () => entries()[index()]

  createEffect(
    on(
      () => diary().entries,
      () => setSelected(0),
    ),
  )

  // 切换条目后从正文顶部开始读；只对齐正文容器，不做整页平滑滚动。
  createEffect(() => {
    current()
    const element = article
    if (!element) return
    element.scrollTop = 0
    element.scrollIntoView?.({ block: "nearest" })
  })

  const monthFormat = createMemo(() => new Intl.DateTimeFormat(guiV2Locale, { year: "numeric", month: "long" }))
  const dateFormat = createMemo(() =>
    new Intl.DateTimeFormat(guiV2Locale, { year: "numeric", month: "long", day: "numeric" }),
  )

  const groups = createMemo(() => {
    const map = new Map<string, Group>()
    entries().forEach((entry, position) => {
      const parts = dateParts(entry.date)
      const key = parts ? `${parts.year}-${String(parts.month).padStart(2, "0")}` : "undated"
      const existing = map.get(key)
      if (existing) {
        existing.count++
        return
      }
      map.set(key, { key, year: parts?.year, month: parts?.month, count: 1, index: position })
    })
    return [...map.values()]
  })

  const groupLabel = (group: Group) =>
    group.year && group.month
      ? monthFormat().format(new Date(group.year, group.month - 1, 1))
      : t("dreams.undated")

  const currentGroup = () => {
    const parts = dateParts(current()?.date)
    return parts ? `${parts.year}-${String(parts.month).padStart(2, "0")}` : "undated"
  }

  const stamp = (entry: DreamEntry | undefined) => {
    if (!entry) return ""
    const parts = dateParts(entry.date)
    const date = parts
      ? dateFormat().format(new Date(parts.year, parts.month - 1, parts.day))
      : t("dreams.undated")
    return entry.time ? `${date} ${entry.time}` : date
  }

  const older = () => index() < entries().length - 1
  const newer = () => index() > 0

  function close() {
    if (dialog.open) dialog.close()
    props.onClose()
  }

  return (
    <dialog
      ref={dialog}
      class="gui-v2-chat-tool-dialog gui-v2-dream-dialog"
      data-slot="dream-diary"
      aria-labelledby="gui-v2-dream-title"
      onClose={() => props.onClose()}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div class="gui-v2-chat-tool-card">
        <header class="gui-v2-chat-tool-head">
          <h2 id="gui-v2-dream-title">{t("dreams.title")}</h2>
          <button
            type="button"
            class="gui-v2-chat-tool-close"
            data-action="dream-diary-close"
            aria-label={t("close")}
            data-v2-tooltip={t("close")}
            onClick={close}
          >
            ×
          </button>
        </header>
        <div class="gui-v2-chat-tool-body">
          <div class="gui-v2-dream-status-row">
            <Show when={status()}>
              {(text) => (
                <p data-slot="dream-diary-status" class="gui-v2-chat-tool-note">
                  {text()}
                </p>
              )}
            </Show>
            <details data-slot="dream-diary-settings" class="gui-v2-dream-settings">
              <summary>{t("dreams.settings")}</summary>
              <div class="gui-v2-dream-settings-body">
                <label class="gui-v2-dream-field">
                  <span>{t("dreams.modelLabel")}</span>
                  <select
                    data-slot="dream-diary-model"
                    aria-label={t("dreams.modelLabel")}
                    disabled={busy()}
                    value={choice()}
                    onChange={(event) => void pick(event.currentTarget.value)}
                  >
                    <Show when={!choice()}>
                      <option value="">{t("dreams.modelPlaceholder")}</option>
                    </Show>
                    <For each={options()}>
                      {(option) => <option value={option.key}>{option.label}</option>}
                    </For>
                  </select>
                </label>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="dream-diary-toggle"
                  disabled={busy()}
                  onClick={() => void toggle()}
                >
                  {enabled()
                    ? t("dreams.disable")
                    : t("dreams.enable", { name: props.companionName ?? t("dreams.companionFallback") })}
                </button>
                <Show when={!enabled() && !choice()}>
                  <span class="gui-v2-chat-tool-note">{t("dreams.modelMissing")}</span>
                </Show>
                <Show when={saveError()}>
                  {(key) => (
                    <span role="alert" class="gui-v2-chat-tool-error">
                      {t(key())}
                    </span>
                  )}
                </Show>
              </div>
            </details>
          </div>
          <Switch>
            <Match when={diary().status === "loading"}>
              <p role="status">{t("dreams.loading")}</p>
            </Match>
            <Match when={diary().status === "error"}>
              <div class="gui-v2-chat-tool-stack">
                <p role="alert">{t("dreams.loadFailed")}</p>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="dream-diary-retry"
                  onClick={() => void loadDiary()}
                >
                  {t("dreams.retry")}
                </button>
              </div>
            </Match>
            <Match when={entries().length === 0}>
              <p class="gui-v2-chat-tool-note">{t("dreams.empty")}</p>
            </Match>
            <Match when={entries().length > 0}>
              <div class="gui-v2-dream-reader">
                <div class="gui-v2-dream-nav">
                  <select
                    data-slot="dream-diary-month"
                    aria-label={t("dreams.month")}
                    value={currentGroup()}
                    onChange={(event) => {
                      const group = groups().find((item) => item.key === event.currentTarget.value)
                      if (group) setSelected(group.index)
                    }}
                  >
                    <For each={groups()}>
                      {(group) => (
                        <option value={group.key}>
                          {t("dreams.monthOption", { month: groupLabel(group), count: group.count })}
                        </option>
                      )}
                    </For>
                  </select>
                  <div class="gui-v2-dream-nav-actions">
                    <button
                      type="button"
                      data-action="dream-diary-oldest"
                      disabled={!older()}
                      onClick={() => setSelected(entries().length - 1)}
                    >
                      {t("dreams.oldest")}
                    </button>
                    <button
                      type="button"
                      data-action="dream-diary-previous"
                      disabled={!older()}
                      onClick={() => setSelected(index() + 1)}
                    >
                      {t("dreams.previous")}
                    </button>
                    <button
                      type="button"
                      data-action="dream-diary-next"
                      disabled={!newer()}
                      onClick={() => setSelected(index() - 1)}
                    >
                      {t("dreams.next")}
                    </button>
                    <button
                      type="button"
                      data-action="dream-diary-newest"
                      disabled={!newer()}
                      onClick={() => setSelected(0)}
                    >
                      {t("dreams.newest")}
                    </button>
                  </div>
                </div>
                <div class="gui-v2-dream-stamp-row">
                  <span data-slot="dream-diary-date">{stamp(current())}</span>
                  <span data-slot="dream-diary-position">
                    {t("dreams.position", { index: index() + 1, total: entries().length })}
                  </span>
                </div>
                <article
                  ref={(element) => (article = element)}
                  data-slot="dream-diary-entry"
                  class="gui-v2-dream-entry"
                >
                  <div class="gui-v2-dream-markdown">
                    {/* 阅读器只在正文作用域内提供 Marked；弹层挂在标题栏，自己带 provider 才能离开宿主位置。 */}
                    <MarkedProvider deferMedia>
                      <Markdown text={prepare(current()!.markdown)} cacheKey={current()!.key} />
                    </MarkedProvider>
                  </div>
                </article>
              </div>
            </Match>
          </Switch>
        </div>
      </div>
    </dialog>
  )
}
