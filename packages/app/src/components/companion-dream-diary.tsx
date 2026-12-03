import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on } from "solid-js"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import type { CompanionInfo } from "@redcode-ai/sdk/v2/client"
import { Button } from "@redcode-ai/ui/button"
import { Dialog } from "@redcode-ai/ui/dialog"
import { Markdown } from "@redcode-ai/ui/markdown"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { errorMessage } from "@/utils/session-helpers"
import { parseDreamDiary, type DreamEntry } from "@/utils/dream-diary"

// 261203 Red 梦境日记阅读器：一次读取整份受控大小的 DREAMS.md，按条目分页阅读。
// 默认展示最新一篇，「最早」一键到底，避免旧实现整份纯文本一路滚到底才能读到最早梦境。
// 解析交给 utils/dream-diary（兼容旧 OpenClaw 时间戳和新的 ## 2026-12-03 21:40 标题）。
// 做梦模型独立选择：开启时快照当时的会话模型，之后不跟随聊天换模型；这里可直接改。
// 决策：docs/notes/implemented/feature/2026-12-03-companion-dream-clock.md

export type DreamModel = { providerID: string; modelID: string }

type DreamPhase = "off" | "awake" | "resting" | "dreaming"
type DreamResult = "written" | "interrupted" | "unavailable" | "empty" | "failed"
type DreamStatus = {
  phase: DreamPhase
  model?: DreamModel
  lastResult?: DreamResult
  lastDreamAt?: number
}
// 端点与 SDK 类型在本检出尚未生成；调用点用窄本地类型，端点落地后可直接收敛。
type DreamDiaryResponse = { path?: string; content: string }
type DreamDetails = { dream?: DreamStatus }
type DreamClient = {
  companion: {
    dreams: (
      input: { id: string },
      options: { throwOnError: true; signal?: AbortSignal },
    ) => Promise<{ data: DreamDiaryResponse }>
    get: (input: { id: string }, options: { throwOnError: true; signal?: AbortSignal }) => Promise<{ data: DreamDetails }>
    update: (
      input: { id: string; companionUpdateInput: { dreamModel: DreamModel | null } },
      options: { throwOnError: true },
    ) => Promise<{ data: DreamDetails }>
  }
}

const PHASE_KEY = {
  off: "chat.dreams.phase.off",
  awake: "chat.dreams.phase.awake",
  resting: "chat.dreams.phase.resting",
  dreaming: "chat.dreams.phase.dreaming",
} as const

const RESULT_KEY = {
  written: "chat.dreams.result.written",
  interrupted: "chat.dreams.result.interrupted",
  unavailable: "chat.dreams.result.unavailable",
  empty: "chat.dreams.result.empty",
  failed: "chat.dreams.result.failed",
} as const

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const DREAM_TITLE = /^ {0,3}#{1,6}[ \t]+dream[ \t]+diary[ \t]*#*[ \t]*$/i

// SDK 生成 companion.dreams 之前，走底层请求读同一路由；生成后自动用类型化方法。
function dreamReader(client: unknown) {
  const companion = (client as { companion?: Partial<DreamClient["companion"]> }).companion
  if (typeof companion?.dreams === "function") return companion.dreams.bind(companion)
  const raw = (client as { client?: { get: (options: Record<string, unknown>) => Promise<{ data: unknown }> } }).client
  if (!raw) throw new Error("companion.dreams is unavailable")
  return async (input: { id: string }, options: { throwOnError: true; signal?: AbortSignal }) => {
    const { data } = await raw.get({
      url: "/companion/{id}/dreams",
      path: { id: input.id },
      throwOnError: true,
      signal: options.signal,
    })
    return { data: data as DreamDiaryResponse }
  }
}

function dateParts(date: string | undefined) {
  const match = date?.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

// 私有日记里的远程图片一旦渲染就向外部地址发请求（beacon）。统一降级为链接，正文不进代码围栏。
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

export function CompanionDreamDiary(props: { profile: CompanionInfo; model?: DreamModel }) {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const platform = usePlatform()
  const queryClient = useQueryClient()
  const client = () => sdk.client as unknown as DreamClient
  const desktop = () => platform.platform === "desktop"

  const detailKey = () => ["companion", sdk.url, "detail", props.profile.id] as const
  // 状态行只读详情查询；失败不挡住正文阅读。
  const detail = useQuery(() => ({
    queryKey: detailKey(),
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const { data } = await client().companion.get({ id: props.profile.id }, { throwOnError: true, signal })
      return data
    },
  }))

  const diary = useQuery(() => ({
    queryKey: ["companion", sdk.url, props.profile.id, "dreams"] as const,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const { data } = await client().companion.dreams({ id: props.profile.id }, { throwOnError: true, signal })
      return parseDreamDiary(data.content)
    },
  }))

  // 只在新的梦境落笔后重取；打开弹窗不会轮询整份文件。
  createEffect(
    on(
      () => detail.data?.dream?.lastDreamAt,
      (value, previous) => {
        if (previous === undefined || value === undefined || value === previous) return
        void diary.refetch()
      },
      { defer: true },
    ),
  )

  // 模型目录只用于设置下拉；读取正文不依赖它。失败时仍保留当前会话模型与已选模型两项。
  const catalog = useQuery(() => ({
    queryKey: ["config", "providers", sdk.url, props.profile.directory] as const,
    enabled: desktop(),
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const { data } = await sdk.client.config.providers(
        { directory: props.profile.directory },
        { throwOnError: true, signal },
      )
      return data.providers
    },
  }))

  const modelKey = (model: DreamModel) => `${model.providerID}:${model.modelID}`
  const parseModel = (key: string): DreamModel | undefined => {
    const at = key.indexOf(":")
    if (at <= 0 || at === key.length - 1) return
    return { providerID: key.slice(0, at), modelID: key.slice(at + 1) }
  }

  const [choice, setChoice] = createSignal("")
  const dreamModel = () => detail.data?.dream?.model
  createEffect(
    on(
      () => dreamModel(),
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
    for (const provider of catalog.data ?? []) {
      for (const model of Object.values(provider.models)) {
        map.set(`${provider.id}:${model.id}`, `${provider.name} · ${model.name}`)
      }
    }
    for (const model of [dreamModel(), props.model]) {
      if (!model) continue
      const key = modelKey(model)
      if (!map.has(key)) map.set(key, `${model.providerID} / ${model.modelID}`)
    }
    return [...map.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((left, right) => left.label.localeCompare(right.label))
  })

  const entries = () => diary.data ?? []
  const [selected, setSelected] = createSignal(0)
  const current = createMemo(() => entries()[selected()])
  createEffect(
    on(
      () => diary.data,
      (data) => {
        if (data) setSelected(0)
      },
    ),
  )

  let article: HTMLElement | undefined
  // 切换条目后从正文顶部开始读；只对齐正文容器，不做整页平滑滚动。
  createEffect(() => {
    current()
    const element = article
    if (!element) return
    element.scrollTop = 0
    element.scrollIntoView?.({ block: "nearest" })
  })

  const monthFormat = createMemo(() => new Intl.DateTimeFormat(language.intl(), { year: "numeric", month: "long" }))
  const dateFormat = createMemo(() =>
    new Intl.DateTimeFormat(language.intl(), { year: "numeric", month: "long", day: "numeric" }),
  )

  type Group = { key: string; year?: number; month?: number; count: number; index: number }
  const groups = createMemo(() => {
    const map = new Map<string, Group>()
    entries().forEach((entry, index) => {
      const parts = dateParts(entry.date)
      const key = parts ? `${parts.year}-${String(parts.month).padStart(2, "0")}` : "undated"
      const existing = map.get(key)
      if (existing) {
        existing.count++
        return
      }
      map.set(key, { key, year: parts?.year, month: parts?.month, count: 1, index })
    })
    return [...map.values()]
  })

  const groupLabel = (group: Group) =>
    group.year && group.month
      ? monthFormat().format(new Date(group.year, group.month - 1, 1))
      : language.t("chat.dreams.undated")

  const currentGroup = () => {
    const parts = dateParts(current()?.date)
    return parts ? `${parts.year}-${String(parts.month).padStart(2, "0")}` : "undated"
  }

  const stamp = (entry: DreamEntry | undefined) => {
    if (!entry) return ""
    const parts = dateParts(entry.date)
    const date = parts
      ? dateFormat().format(new Date(parts.year, parts.month - 1, parts.day))
      : language.t("chat.dreams.undated")
    return entry.time ? `${date} ${entry.time}` : date
  }

  const older = () => selected() < entries().length - 1
  const newer = () => selected() > 0
  const position = () => language.t("chat.dreams.position", { index: selected() + 1, total: entries().length })

  const [busy, setBusy] = createSignal(false)
  const [toggleError, setToggleError] = createSignal("")
  // 服务端详情若尚未带 dream 字段，至少让本次开关在界面上成立。
  const [fallbackEnabled, setFallbackEnabled] = createSignal<boolean | undefined>()
  createEffect(
    on(
      () => detail.data?.dream,
      (dream) => {
        if (dream) setFallbackEnabled(undefined)
      },
    ),
  )
  const enabled = () => fallbackEnabled() ?? (detail.data?.dream?.phase ?? "off") !== "off"
  const phase = () => {
    const override = fallbackEnabled()
    if (override !== undefined) return override ? "awake" : "off"
    return detail.data?.dream?.phase ?? "off"
  }

  const status = createMemo(() => {
    const dream = detail.data?.dream
    if (!dream) return ""
    const parts = [language.t(PHASE_KEY[phase()])]
    if (dream.lastResult) parts.push(language.t(RESULT_KEY[dream.lastResult]))
    if (dream.model)
      parts.push(language.t("chat.dreams.model", { model: `${dream.model.providerID}/${dream.model.modelID}` }))
    return parts.join(" · ")
  })

  const save = async (model: DreamModel | null) => {
    if (busy()) return
    setBusy(true)
    setToggleError("")
    try {
      const { data } = await client().companion.update(
        { id: props.profile.id, companionUpdateInput: { dreamModel: model } },
        { throwOnError: true },
      )
      queryClient.setQueryData(detailKey(), data)
      setFallbackEnabled(data.dream ? undefined : model !== null)
      void queryClient.invalidateQueries({ queryKey: ["companion", sdk.url, "list"] })
    } catch (error) {
      setToggleError(errorMessage(error, language.t("chat.dreams.toggleFailed")))
      // 保存没落盘就不要让下拉假装成功；回到服务端当前模型，避免重建弹窗时又被会话模型兜底。
      const current = dreamModel()
      setChoice(current ? modelKey(current) : "")
    } finally {
      setBusy(false)
    }
  }

  const toggle = async () => {
    if (busy()) return
    const next = !enabled()
    const model = parseModel(choice()) ?? props.model
    if (next && !model) {
      setToggleError(language.t("chat.dreams.modelMissing"))
      return
    }
    await save(next ? model! : null)
  }

  // 选中即保存：后端没有「有模型但关闭」的状态，关闭时只改本地下拉会在弹窗重建时被
  // 会话模型顶掉，看起来像选择被强制刷新。换模型会重置她的清醒计时。
  const pick = async (key: string) => {
    setChoice(key)
    const model = parseModel(key)
    if (model) await save(model)
  }

  return (
    <Dialog title={language.t("chat.dreams.title")} description={props.profile.name}>
      <div class="flex flex-col gap-3 px-5 pb-5 text-14-regular text-text-strong">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <Show when={status()}>
            <p data-testid="dream-status" class="text-12-regular text-text-weak">
              {status()}
            </p>
          </Show>
          <Show when={desktop()}>
            <details data-testid="dream-settings" class="text-12-regular text-text-weak">
              <summary class="cursor-pointer select-none">{language.t("chat.dreams.settings")}</summary>
              <div class="mt-2 flex max-w-sm flex-wrap items-center gap-2">
                <label class="flex min-w-0 items-center gap-1">
                  <span>{language.t("chat.dreams.modelLabel")}</span>
                  <select
                    aria-label={language.t("chat.dreams.modelLabel")}
                    class="min-w-0 max-w-[18rem] rounded border border-border-weak-base bg-background-base px-2 py-1 text-12-regular"
                    disabled={busy()}
                    onChange={(event) => void pick(event.currentTarget.value)}
                  >
                    <Show when={!choice()}>
                      <option value="" selected={!choice()}>
                        {language.t("chat.dreams.modelPlaceholder")}
                      </option>
                    </Show>
                    <For each={options()}>
                      {(option) => (
                        <option value={option.key} selected={option.key === choice()}>
                          {option.label}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <Button size="small" variant="secondary" disabled={busy()} onClick={() => void toggle()}>
                  {enabled()
                    ? language.t("chat.dreams.disable")
                    : language.t("chat.dreams.enable", { name: props.profile.name })}
                </Button>
                <Show when={!enabled() && !choice()}>
                  <span>{language.t("chat.dreams.modelMissing")}</span>
                </Show>
                <Show when={toggleError()}>
                  <span role="alert" class="text-text-danger-base">
                    {toggleError()}
                  </span>
                </Show>
              </div>
            </details>
          </Show>
        </div>
        <Switch>
          <Match when={diary.isPending}>
            <p role="status" class="text-13-regular text-text-weak">
              {language.t("common.loading")}
            </p>
          </Match>
          <Match when={diary.isError}>
            <div class="flex flex-col items-start gap-2">
              <p role="alert" class="text-13-regular text-text-danger-base">
                {errorMessage(diary.error, language.t("common.requestFailed"))}
              </p>
              <Button size="small" variant="secondary" onClick={() => void diary.refetch()}>
                {language.t("common.retry")}
              </Button>
            </div>
          </Match>
          <Match when={entries().length === 0}>
            <p class="text-13-regular text-text-weak">{language.t("chat.dreams.empty")}</p>
          </Match>
          <Match when={entries().length > 0}>
            <div class="flex flex-col gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <select
                  aria-label={language.t("chat.dreams.month")}
                  class="min-w-0 rounded border border-border-weak-base bg-background-base px-2 py-1 text-13-regular"
                  value={currentGroup()}
                  onChange={(event) => {
                    const group = groups().find((item) => item.key === event.currentTarget.value)
                    if (group) setSelected(group.index)
                  }}
                >
                  <For each={groups()}>
                    {(group) => (
                      <option value={group.key}>
                        {language.t("chat.dreams.monthOption", { month: groupLabel(group), count: group.count })}
                      </option>
                    )}
                  </For>
                </select>
                <div class="ml-auto flex flex-wrap items-center gap-1">
                  <Button size="small" variant="ghost" disabled={!older()} onClick={() => setSelected(entries().length - 1)}>
                    {language.t("chat.dreams.oldest")}
                  </Button>
                  <Button size="small" variant="ghost" disabled={!older()} onClick={() => setSelected((index) => index + 1)}>
                    {language.t("chat.dreams.previous")}
                  </Button>
                  <Button size="small" variant="ghost" disabled={!newer()} onClick={() => setSelected((index) => index - 1)}>
                    {language.t("chat.dreams.next")}
                  </Button>
                  <Button size="small" variant="ghost" disabled={!newer()} onClick={() => setSelected(0)}>
                    {language.t("chat.dreams.newest")}
                  </Button>
                </div>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span data-testid="dream-entry-date" class="text-13-medium text-text-strong">
                  {stamp(current())}
                </span>
                <span data-testid="dream-position" class="text-12-regular text-text-weak">
                  {position()}
                </span>
              </div>
              <article
                ref={(element) => (article = element)}
                data-testid="dream-entry"
                class="max-h-[60vh] overflow-y-auto rounded-lg border border-border-weak-base bg-background-base px-4 py-3"
              >
                <div class="max-w-[68ch] break-words">
                  <Markdown text={prepare(current()!.markdown)} cacheKey={current()!.key} />
                </div>
              </article>
            </div>
          </Match>
        </Switch>
      </div>
    </Dialog>
  )
}
