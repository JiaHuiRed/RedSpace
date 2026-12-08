import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { cacheHitRate } from "@redcode-ai/core/util/cache-rate"
import { createSessionContextFormatter } from "@/components/session/session-context-format"
import {
  calendarDays,
  heatLevel,
  SERIES_DARK,
  SERIES_LIGHT,
  SERIES_OTHER_DARK,
  SERIES_OTHER_LIGHT,
  stackByDay,
  topModels,
  type ModelSlice,
  type Usage,
} from "@/pages/home-usage.data"
import { StatsRing } from "@/pages/home-stats"
import { responseStatus } from "./workspace-sessions"
import type { GuiV2Locale } from "./strings"
import {
  HOME_USAGE_RANGES,
  intlLocale,
  loadCurrencyDirectory,
  loadHomeUsage,
  readHomeUsageCollapsed,
  sumCostCNY,
  todayCostCNY,
  workbenchLabels,
  writeHomeUsageCollapsed,
  type HomeUsageRange,
} from "./workbench-home-data"
import "./workbench-home-usage.css"

type UsageState = "loading" | "ready" | "error"
type CurrencyState = "loading" | "ready" | "error"

// V1 的区间口径：all / 30d / 7d；文案键沿用各自已有的 all / month / week。
const RANGE_LABEL: Record<HomeUsageRange, "all" | "month" | "week"> = {
  all: "all",
  "30d": "month",
  "7d": "week",
}

function isDark() {
  if (typeof document === "undefined") return false
  const scheme = document.documentElement.dataset.colorScheme
  if (scheme === "dark") return true
  if (scheme === "light") return false
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
}

function tokensOf(usage: Usage) {
  return {
    input: usage.tokens?.input ?? 0,
    output: usage.tokens?.output ?? 0,
    reasoning: usage.tokens?.reasoning ?? 0,
    cacheRead: usage.tokens?.cacheRead ?? 0,
    cacheWrite: usage.tokens?.cacheWrite ?? 0,
  }
}

// 服务端聚合是 SDK 契约，但旧服务或半截响应可能缺字段；展示层按空结构归一，
// 缺读数不崩，也不编造会话/模型记录。
function normalizeUsage(usage: Usage): Usage {
  return {
    ...usage,
    sessions: usage.sessions ?? 0,
    messages: usage.messages ?? 0,
    activeDays: usage.activeDays ?? 0,
    currentStreak: usage.currentStreak ?? 0,
    longestStreak: usage.longestStreak ?? 0,
    tokens: tokensOf(usage),
    daily: Array.isArray(usage.daily) ? usage.daily : [],
    models: Array.isArray(usage.models) ? usage.models : [],
    dailyByModel: Array.isArray(usage.dailyByModel) ? usage.dailyByModel : [],
  }
}

// V1 首页用量面板的同类图表：服务端聚合、分位数热力图、按模型堆叠。
// 这里只接 V2 的取数边界，展示层与 V1 同一套数据函数，不挂 V1 Provider。
export function WorkbenchUsage(props: {
  client: OpencodeClient
  directory: string
  locale: GuiV2Locale
  onUnauthorized?: () => void
}) {
  const labels = createMemo(() => workbenchLabels(props.locale))
  const formatter = createMemo(() => createSessionContextFormatter(intlLocale(props.locale)))
  const [tab, setTab] = createSignal<"overview" | "models">("overview")
  const [range, setRange] = createSignal<HomeUsageRange>("all")
  const [collapsed, setCollapsed] = createSignal(readHomeUsageCollapsed())
  const [usage, setUsage] = createSignal<Usage>()
  const [state, setState] = createSignal<UsageState>("loading")
  const [currencyState, setCurrencyState] = createSignal<CurrencyState>("loading")
  const [currencies, setCurrencies] = createSignal<Awaited<ReturnType<typeof loadCurrencyDirectory>>>(new Map())
  const [attempt, setAttempt] = createSignal(0)
  const [dark, setDark] = createSignal(isDark())
  let loadedDirectory: string | undefined

  onMount(() => {
    const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined
    const update = () => setDark(isDark())
    media?.addEventListener("change", update)
    const observer =
      typeof MutationObserver === "function" ? new MutationObserver(update) : undefined
    if (typeof document !== "undefined") {
      observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] })
    }
    onCleanup(() => {
      media?.removeEventListener("change", update)
      observer?.disconnect()
    })
  })

  createEffect(
    on(
      [() => props.directory, range, collapsed, attempt, () => props.client],
      ([directory]) => {
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        if (!directory) return
        if (loadedDirectory !== directory) {
          loadedDirectory = directory
          setUsage(undefined)
        }
        setState("loading")
        // 收起时只展示概览指标条，与 V1 的折叠摘要同口径取全量。
        const query = collapsed() ? "all" : range()
        void loadHomeUsage(props.client, directory, query, controller.signal).then(
          (data) => {
            if (controller.signal.aborted) return
            setUsage(data)
            setState("ready")
          },
          (error: unknown) => {
            if (controller.signal.aborted) return
            if (responseStatus(error) === 401) return props.onUnauthorized?.()
            setState("error")
          },
        )
      },
      { defer: false },
    ),
  )

  createEffect(
    on(
      [() => props.directory, () => props.client, attempt],
      ([directory]) => {
        if (!directory) return
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        setCurrencyState("loading")
        void loadCurrencyDirectory(props.client, directory, controller.signal).then(
          (next) => {
            if (controller.signal.aborted) return
            setCurrencies(next)
            setCurrencyState("ready")
          },
          (error: unknown) => {
            if (controller.signal.aborted) return
            if (responseStatus(error) === 401) return props.onUnauthorized?.()
            // 币种目录失败时不折算金额：未知币种直接乘人民币汇率会把 CNY 计价的模型翻错。
            setCurrencyState("error")
          },
        )
      },
      { defer: false },
    ),
  )

  const view = createMemo(() => {
    const data = usage()
    return data ? normalizeUsage(data) : undefined
  })
  // 币种目录就绪前不给金额；没有用量时同样返回 undefined，展示成「—」而不是伪造 ¥0。
  const cost = createMemo(() => {
    const data = view()
    if (!data || currencyState() !== "ready") return undefined
    return sumCostCNY(data, currencies())
  })
  const todayCost = createMemo(() => {
    const data = usage()
    return data && currencyState() === "ready" ? todayCostCNY(data, currencies()) : undefined
  })
  const costText = () => {
    const value = cost()
    return value === undefined ? "—" : formatter().cost(value, "CNY")
  }
  const ring = createMemo(() => {
    const tokens = view() ? tokensOf(view()!) : { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    const rate = cacheHitRate({ read: tokens.cacheRead, miss: tokens.input, write: tokens.cacheWrite })
    return {
      costCNY: cost() ?? 0,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      cacheMiss: tokens.input,
      output: tokens.output + tokens.reasoning,
      cacheHitPct: rate === undefined ? null : rate * 100,
    }
  })
  const slices = createMemo(() => (view() ? topModels(view()!.models, 5) : []))
  const color = (slice: ModelSlice) => {
    if (slice.isOther) return dark() ? SERIES_OTHER_DARK : SERIES_OTHER_LIGHT
    const palette = dark() ? SERIES_DARK : SERIES_LIGHT
    const index = slices()
      .filter((item) => !item.isOther)
      .findIndex((item) => item.key === slice.key)
    return palette[Math.max(0, index) % palette.length]!
  }

  const collapse = (next: boolean) => {
    setCollapsed(next)
    writeHomeUsageCollapsed(next)
  }

  const number = (value: number | undefined) => formatter().number(value ?? 0)
  const compact = (value: number | undefined) => formatter().compact(value ?? 0)

  const heat = createMemo(() => {
    const data = view()
    if (!data) return []
    const days = calendarDays(data, Date.now())
    const byDay = new Map(data.daily.map((day) => [day.day, day]))
    const sorted = data.daily
      .map((day) => day.output)
      .filter((value) => value > 0)
      .sort((a, b) => a - b)
    const weeks: { day: string; level: number; output: number; messages: number }[][] = []
    for (let index = 0; index < days.length; index += 7) {
      weeks.push(
        days.slice(index, index + 7).map((day) => {
          const entry = byDay.get(day)
          return {
            day,
            level: heatLevel(entry?.output ?? 0, sorted, 5),
            output: entry?.output ?? 0,
            messages: entry?.messages ?? 0,
          }
        }),
      )
    }
    return weeks
  })

  const bars = createMemo(() => {
    const data = view()
    return data ? stackByDay(data, slices()) : []
  })
  const barMax = createMemo(() => Math.max(1, ...bars().map((bar) => bar.total)))

  return (
    <div
      class="workbench-home-usage-panel"
      data-state={state()}
      data-collapsed={collapsed() ? "" : undefined}
      aria-busy={state() === "loading"}
    >
      <Show
        when={collapsed()}
        fallback={
          <>
            <div class="workbench-home-usage-head">
              <h2>{labels().usage}</h2>
              <div class="workbench-home-segments" role="tablist" aria-label={labels().usage}>
                <For each={["overview", "models"] as const}>
                  {(option) => (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab() === option}
                      data-usage-tab={option}
                      onClick={() => setTab(option)}
                    >
                      {labels()[option]}
                    </button>
                  )}
                </For>
              </div>
              <div class="workbench-home-usage-range">
                <div class="workbench-home-segments" aria-label={labels().usage}>
                  <For each={HOME_USAGE_RANGES}>
                    {(option) => (
                      <button
                        type="button"
                        aria-pressed={range() === option}
                        data-usage-range={option}
                        onClick={() => setRange(option)}
                      >
                        {labels()[RANGE_LABEL[option]]}
                      </button>
                    )}
                  </For>
                </div>
                <button
                  type="button"
                  class="workbench-home-icon-button"
                  data-action="home-usage-collapse"
                  aria-label={labels().collapseUsage}
                  data-v2-tooltip={labels().collapseUsage}
                  onClick={() => collapse(true)}
                >
                  −
                </button>
              </div>
            </div>
            <Show
              when={state() !== "error"}
              fallback={
                <div class="workbench-home-usage-error" role="alert">
                  <span>{labels().usageError}</span>
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="home-usage-retry"
                    onClick={() => setAttempt((n) => n + 1)}
                  >
                    {labels().retry}
                  </button>
                </div>
              }
            >
              <Show
                when={view()}
                fallback={
                  <div class="workbench-home-usage-skeleton" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                }
              >
                {(data) => (
                  <>
                    <Show when={tab() === "overview"}>
                      <div class="workbench-home-usage-ring-line">
                        <div class="workbench-home-usage-metric workbench-home-today-cost">
                          <span>{todayCost() === undefined ? labels().cost : labels().todayCost}</span>
                          <strong data-slot="home-primary-cost">
                            {todayCost() === undefined ? costText() : formatter().cost(todayCost()!, "CNY")}
                          </strong>
                        </div>
                        <div class="workbench-home-usage-secondary">
                          <div class="workbench-home-usage-metric">
                            <span>{labels().cacheHit}</span>
                            <div class="workbench-home-usage-rate">
                              <strong>{ring().cacheHitPct !== null ? `${ring().cacheHitPct!.toFixed(1)}%` : "—"}</strong>
                              <span class="workbench-home-usage-ring" aria-hidden="true"><StatsRing stats={ring()} /></span>
                            </div>
                          </div>
                          <div class="workbench-home-usage-cost workbench-home-usage-metric" hidden={todayCost() === undefined}>
                            <span>{labels().cost}</span>
                            <strong>{costText()}</strong>
                          </div>
                        </div>
                      </div>
                      <div class="workbench-home-heat" aria-label={labels().usage}>
                        <For each={heat()}>
                          {(week) => (
                            <div class="workbench-home-heat-week">
                              <For each={week}>
                                {(day) => (
                                  <i
                                    data-v2-tooltip={`${day.day} · ${number(day.output)} ${labels().tokensOut} · ${day.messages}`}
                                    data-level={day.level}
                                  />
                                )}
                              </For>
                            </div>
                          )}
                        </For>
                      </div>
                      <div class="workbench-home-usage-tiles">
                        <div class="workbench-home-tile">
                          <span>{labels().sessions}</span>
                          <b>{number(data().sessions)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().messages}</span>
                          <b>{number(data().messages)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().output}</span>
                          <b>{compact((data().tokens.output ?? 0) + (data().tokens.reasoning ?? 0))}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().cacheRead}</span>
                          <b>{compact(data().tokens.cacheRead)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().activeDays}</span>
                          <b>{number(data().activeDays)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().currentStreak}</span>
                          <b>{labels().days(data().currentStreak ?? 0)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().longestStreak}</span>
                          <b>{labels().days(data().longestStreak ?? 0)}</b>
                        </div>
                        <div class="workbench-home-tile">
                          <span>{labels().peakHour}</span>
                          <b>
                            {data().peakHour === undefined ? "—" : `${String(data().peakHour).padStart(2, "0")}:00`}
                          </b>
                        </div>
                      </div>
                    </Show>
                    <Show when={tab() === "models"}>
                      <div class="workbench-home-bars">
                        <For each={bars()}>
                          {(bar) => (
                            <div
                              class="workbench-home-bar"
                              data-v2-tooltip={`${bar.day} · ${compact(bar.total)} ${labels().tokensOut}`}
                            >
                              <For each={bar.segments.filter((segment) => segment.output > 0)}>
                                {(segment, index) => {
                                  const slice = () => slices().find((item) => item.key === segment.key)!
                                  return (
                                    <i
                                      style={{
                                        height: `${Math.max((segment.output / barMax()) * 100, 1.5)}%`,
                                        background: color(slice()),
                                        "border-radius": index() === 0 ? "3px 3px 0 0" : "0",
                                      }}
                                    />
                                  )
                                }}
                              </For>
                            </div>
                          )}
                        </For>
                      </div>
                      <div class="workbench-home-model-legend">
                        <For each={slices()}>
                          {(slice) => (
                            <div class="workbench-home-model-row">
                              <i style={{ background: color(slice) }} />
                              <span>{slice.isOther ? labels().other : slice.label}</span>
                              <small>
                                {compact(slice.input)} {labels().tokensIn} · {compact(slice.output)}{" "}
                                {labels().tokensOut}
                              </small>
                              <b>{(slice.share * 100).toFixed(1)}%</b>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </>
                )}
              </Show>
            </Show>
          </>
        }
      >
        <button
          type="button"
          class="workbench-home-usage-compact"
          data-action="home-usage-expand"
          aria-label={labels().expandUsage}
          onClick={() => collapse(false)}
        >
          <span>
            {labels().cost} <b>{costText()}</b>
          </span>
          <span>
            {labels().sessions} <b>{view() ? number(view()!.sessions) : "—"}</b>
          </span>
          <span aria-hidden="true">+</span>
        </button>
      </Show>
    </div>
  )
}

export type { Usage }
