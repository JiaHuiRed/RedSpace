import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createRecorderNumbers } from "@redcode-ai/core/util/flight-recorder-format"
import { requestGenerationRate } from "@redcode-ai/core/util/step-speed"
import type { FlightRecorderDiagnostics, FlightRecorderPage, FlightRecorderRow } from "@redcode-ai/sdk/v2"
import type { TuiPluginApi } from "@redcode-ai/plugin/tui"
import { useBindings } from "@tui/keymap"
import { DialogSelect, type DialogSelectOption } from "@tui/ui/dialog-select"
import { selectedForeground, useTheme } from "@tui/context/theme"
import { useDialog } from "@tui/ui/dialog"
import { errorMessage } from "@/util/error"
import { createEffect, createMemo, createSignal, For, mapArray, on, onMount, Show } from "solid-js"

// 261126 Red Flight Recorder V1：侧栏 Context 里按需打开的执行历史。
// 数据源有两个，口径不同不能混：steps 是旧账单步骤（缓存为归一化账单口径，
// 不是供应商原始证据），requests 是新的请求尝试记录（服务端保留策略由服务端决定，
// 客户端不硬编码保留条数）。打开前一律不发请求；分页只在用户显式触发时累积，
// 并在客户端设显示行数上限。
export type FlightRecorderSource = "steps" | "requests"

export type FlightRecorderLoad = (input: {
  sessionID: string
  source: FlightRecorderSource
  before?: string
  limit?: number
}) => Promise<{ data?: FlightRecorderPage }>

export const FLIGHT_RECORDER_PAGE_SIZE = 30
// 客户端一次对话里最多累积显示多少行——这是 UI 边界，不是服务端保留策略。
// 服务端实际保留多少请求由服务端容量策略决定；页面没有提供策略时不要声称具体生效值。
export const FLIGHT_RECORDER_MAX_ROWS: Record<FlightRecorderSource, number> = {
  steps: 150,
  requests: 150,
}

const OUTCOME_LABEL: Record<FlightRecorderRow["outcome"], string> = {
  booked: "Cost",
  estimated: "估算",
  completed: "完成",
  failed: "失败",
  cancelled: "取消",
  unknown: "未知",
}

const PREFIX_LABEL: Record<NonNullable<FlightRecorderRow["prefix"]>["system"], string> = {
  baseline: "基线",
  unchanged: "未变",
  append: "追加",
  rewind: "回退",
  rewrite: "重写",
}

export function flightRecorderSourceLabel(source: FlightRecorderSource): string {
  return source === "steps" ? "账单步骤（旧历史）" : "请求尝试（新记录）"
}

// 到达上限只能报告“更早的没加载”。服务端保留策略不在会话分页响应里，
// 因此不推断“保留上限已达/已淘汰”；容量策略以服务端提供的全局策略为准。
export type FlightRecorderCap = "client"

export function flightRecorderCap(totalRows: number, maxRows: number, next: string | undefined): FlightRecorderCap | undefined {
  // totalRows 是去重后、切片前的数量：哪怕没有 next，被客户端上限切掉的行也必须算未加载。
  if (totalRows > maxRows) return "client"
  if (next && totalRows >= maxRows) return "client"
  return undefined
}

export function flightRecorderCapLabel(source: FlightRecorderSource): string {
  return source === "steps" ? "更早记录未加载" : "更早请求未加载"
}

export function outcomeLabel(outcome: FlightRecorderRow["outcome"]): string {
  return OUTCOME_LABEL[outcome] ?? "未知"
}

export function prefixTransitionLabel(value: NonNullable<FlightRecorderRow["prefix"]>["system"]): string {
  return PREFIX_LABEL[value] ?? "未知"
}

// 未采集与 0 是两件事：缺失的字段显示「未采集」，明确的 0 就显示 0。
const recorded = createRecorderNumbers("zh-CN", "未采集", "")
export const formatRecordedNumber = recorded.number
export const formatRecordedDuration = recorded.duration

export function formatRecordedCost(cost: number | undefined, currency: string | undefined): string {
  if (currency === "CNY" || currency === "USD") return recorded.cost(cost, currency)
  return recorded.cost(cost, undefined, currency ? ` ${currency}` : "（币种未采集）")
}

export function formatRecordedTime(time: number): string {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// input 已含缓存、output 已含推理（见契约）。estimated/unknown 不是实报，不生成命中率；
// 缺分母、input<=0、cacheRead<0 或 cacheRead>input 的异常值同理。
// booked 旧账允许 0：账面 0 是归一化时可能把缺报归零，不是供应商显式报告；
// 计入它才能看旧历史，也不会因为剔掉零样本把命中率抬高。
export function cacheHitPercent(row: Pick<FlightRecorderRow, "input" | "cacheRead" | "outcome">): number | undefined {
  if (row.outcome === "estimated" || row.outcome === "unknown") return undefined
  if (row.input === undefined || row.cacheRead === undefined) return undefined
  if (!Number.isFinite(row.input) || !Number.isFinite(row.cacheRead)) return undefined
  if (row.input <= 0 || row.cacheRead < 0 || row.cacheRead > row.input) return undefined
  return (row.cacheRead / row.input) * 100
}

export function formatCacheHitPercent(percent: number): string {
  return `${percent.toFixed(2)}%`
}

// 261126 Red FR-06：步骤账的可选 requestID 由服务端投影后原样显示。缺失即未关联，
// 不按时间/模型/位置猜；服务端尚未投影时也只是未关联，不伪造对应关系。
// SDK 尚未重新生成，客户端类型里还没有 requestID；服务端 Schema 已把它投影为可选字段，
// 这里按结构读取，缺失/空串一律显示未关联，不做猜测性关联。
export function recordedRequestID(row: FlightRecorderRow): string | undefined {
  const value = (row as FlightRecorderRow & { requestID?: unknown }).requestID
  return typeof value === "string" && value.length > 0 ? value : undefined
}

// 旧账的比率叫「账面命中率」，只有新请求记录才配叫「实报命中率」。
export function cacheHitLabel(row: Pick<FlightRecorderRow, "outcome">): string {
  return row.outcome === "booked" ? "账面命中率" : "实报命中率"
}

// cacheMiss 两个来源口径不同：requests 的 miss = input - cacheRead（已含写入），
// steps 的 miss 是 adjustedInput（不含写入）。标签必须写明，避免 read+write+miss
// 被叠加后又超过总输入。
export function cacheMissLabel(source: FlightRecorderSource): string {
  return source === "requests" ? "缓存未命中（含写入）" : "缓存未命中（不含写入）"
}

export function prefixParts(prefix: NonNullable<FlightRecorderRow["prefix"]>): string[] {
  const parts = [
    `system ${prefixTransitionLabel(prefix.system)}`,
    `tools ${prefixTransitionLabel(prefix.tools)}`,
    `history ${prefixTransitionLabel(prefix.history)}`,
  ]
  if (prefix.compressed) parts.push("已压缩")
  return parts
}

// 分页合并：按 id 去重、按时间最新的在前、总行数按来源上限封顶。
// 调用方只在用户触发时追加。total 是切片前的去重总数——调用方据此判断
// 本轮是否有行被客户端上限截掉，不能只看 rows.length 与 next。
export function mergeFlightRecorderRows(
  current: readonly FlightRecorderRow[],
  incoming: readonly FlightRecorderRow[],
  maxRows: number,
): { rows: FlightRecorderRow[]; total: number } {
  const seen = new Set(current.map((row) => row.id))
  const merged = [...current]
  for (const row of incoming) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    merged.push(row)
  }
  merged.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id))
  return { rows: merged.slice(0, maxRows), total: merged.length }
}

export function SidebarFlightRecorder(props: { api: TuiPluginApi; sessionID: string; load: FlightRecorderLoad }) {
  const theme = () => props.api.theme.current
  const open = () => {
    // 261126 Red 以 Show 为弹窗根节点时，切换列表和详情会重新调用弹窗工厂并重拉首页。
    props.api.ui.dialog.replace(() => (
      <box>
        <DialogFlightRecorder sessionID={props.sessionID} load={props.load} />
      </box>
    ))
  }
  useBindings(() => ({
    commands: [
      {
        name: "sidebar.flight_recorder.open",
        title: "Open execution history (flight recorder)",
        category: "Context",
        run: open,
      },
    ],
    bindings: props.api.tuiConfig.keybinds.gather("sidebar", ["sidebar.flight_recorder.open"]),
  }))
  return (
    <box onMouseUp={open}>
      <text fg={theme()?.textMuted} selectable={false}>
        ▸ Flight Recorder
      </text>
    </box>
  )
}

export function DialogFlightRecorder(props: {
  sessionID: string
  load: FlightRecorderLoad
  pageSize?: number
  maxRows?: number
}) {
  const { theme } = useTheme()
  const dialog = useDialog()
  const [source, setSource] = createSignal<FlightRecorderSource>("steps")
  const [rows, setRows] = createSignal<FlightRecorderRow[]>([])
  const [next, setNext] = createSignal<string | undefined>()
  const [capped, setCapped] = createSignal<FlightRecorderCap | undefined>()
  const [loading, setLoading] = createSignal<"initial" | "more" | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  const [selected, setSelected] = createSignal<FlightRecorderRow | undefined>()
  const pageSize = () => props.pageSize ?? FLIGHT_RECORDER_PAGE_SIZE
  const maxRows = () => props.maxRows ?? FLIGHT_RECORDER_MAX_ROWS[source()]

  // 每次换会话/换来源都推进 generation；迟到的旧响应回来时直接丢弃，
  // 避免 A 会话（或另一来源）的数据串到当前列表。
  let generation = 0
  const key = (sessionID = props.sessionID, value = source()) => `${sessionID}:${value}`
  // 非持久缓存：只活在这个对话框组件里，关闭即释放；不写 KV、不跨会话复用。
  const cache = new Map<string, { rows: FlightRecorderRow[]; next?: string; capped?: FlightRecorderCap }>()

  async function loadFirst() {
    const current = ++generation
    const currentKey = key()
    setLoading("initial")
    setError(undefined)
    try {
      const result = await props.load({ sessionID: props.sessionID, source: source(), limit: pageSize() })
      if (current !== generation) return
      if (!result.data) throw new Error("空响应")
      const limit = maxRows()
      const merged = mergeFlightRecorderRows([], result.data.items, limit)
      const capped = flightRecorderCap(merged.total, limit, result.data.next)
      const page = { rows: merged.rows, next: capped ? undefined : result.data.next, capped }
      cache.set(currentKey, page)
      setRows(page.rows)
      setNext(page.next)
      setCapped(page.capped)
    } catch (cause) {
      if (current !== generation) return
      setRows([])
      setNext(undefined)
      setCapped(undefined)
      setError(errorMessage(cause))
    } finally {
      if (current === generation) setLoading(undefined)
    }
  }

  async function loadMore() {
    const before = next()
    if (!before || loading() || capped()) return
    const current = generation
    setLoading("more")
    setError(undefined)
    try {
      const result = await props.load({
        sessionID: props.sessionID,
        source: source(),
        before,
        limit: pageSize(),
      })
      if (current !== generation) return
      if (!result.data) throw new Error("空响应")
      const limit = maxRows()
      const seen = new Set(rows().map((item) => item.id))
      const hasFresh = result.data.items.some((item) => !seen.has(item.id))
      const merged = mergeFlightRecorderRows(rows(), result.data.items, limit)
      // 达到上限后 cursor 不再保留；total 是切片前的去重数：没有 next 但本轮有行被切掉时同样算未加载。
      const capped = flightRecorderCap(merged.total, limit, result.data.next)
      const page = {
        rows: merged.rows,
        // 服务端重复返回同一页时（fresh 为空）也要停住 cursor，避免同一页反复请求。
        next: capped || !hasFresh || !result.data.next || result.data.next === before ? undefined : result.data.next,
        capped,
      }
      cache.set(key(), page)
      setRows(page.rows)
      setNext(page.next)
      setCapped(page.capped)
    } catch (cause) {
      if (current !== generation) return
      // 已有行留着；错误行挂在列表末尾，Enter 或重试动作都用同一个 before 再试。
      setError(errorMessage(cause))
    } finally {
      if (current === generation) setLoading(undefined)
    }
  }

  // Ctrl+R 主动刷新当前来源：重拉第一页。loadFirst 推进 generation，
  // 在途的 initial/more 响应晚到都会被丢弃，不会覆盖刷新结果。
  function refresh() {
    void loadFirst()
  }

  function switchSource() {
    const target: FlightRecorderSource = source() === "steps" ? "requests" : "steps"
    generation++
    setSource(target)
    setSelected(undefined)
    setError(undefined)
    setLoading(undefined)
    setCapped(undefined)
    const cached = cache.get(key(props.sessionID, target))
    if (cached) {
      setRows(cached.rows)
      setNext(cached.next)
      setCapped(cached.capped)
      return
    }
    setRows([])
    setNext(undefined)
    void loadFirst()
  }

  function retry() {
    if (loading()) return
    if (rows().length === 0) return void loadFirst()
    return void loadMore()
  }

  onMount(() => {
    dialog.setSize("large")
    void loadFirst()
  })

  createEffect(
    on(
      () => props.sessionID,
      () => {
        generation++
        cache.clear()
        setRows([])
        setNext(undefined)
        setCapped(undefined)
        setError(undefined)
        setLoading(undefined)
        setSelected(undefined)
        void loadFirst()
      },
      { defer: true },
    ),
  )

  // Pagination preserves the row objects; keep their formatted options when older rows arrive.
  const rowOptions = mapArray(rows, (row): DialogSelectOption<string> => {
    const rate = cacheHitPercent(row)
    const hitLabel = (rate === undefined ? "—" : formatCacheHitPercent(rate)).padStart(7)
    return {
      title: `${formatRecordedTime(row.time)}   ${row.modelID}`,
      value: row.id,
      description: [row.outcome !== "booked" ? outcomeLabel(row.outcome) : undefined, row.summary ? "摘要" : undefined]
        .filter(Boolean)
        .join(" · "),
      // Reserve seven cells so dates line up even for 0.00%, 100.00% and missing samples.
      gutter: (active) => (
        <text fg={active ? selectedForeground(theme) : theme.accent}>
          {hitLabel}
        </text>
      ),
      footer: row.outcome === "booked" || row.cost !== undefined
        ? `Cost  ${(row.cost === undefined ? "—" : formatRecordedCost(row.cost, row.currency)).padStart(7)}`
        : row.durationMs !== undefined
          ? formatRecordedDuration(row.durationMs)
          : undefined,
      onSelect: () => {
        setSelected(row)
      },
    }
  })
  const options = createMemo<DialogSelectOption<string>[]>(() => {
    const list = rowOptions()
    if (list.length === 0) {
      if (loading() === "initial") {
        return [{ title: "加载中…", value: "__flight:loading", readOnly: true }]
      }
      if (error()) {
        return [
          {
            title: `加载失败：${error()}`,
            value: "__flight:retry",
            description: "Enter 重试",
            onSelect: retry,
          },
        ]
      }
      return [
        {
          title: "没有执行记录",
          value: "__flight:empty",
          description: source() === "steps" ? "此会话没有旧账单步骤" : "此会话还没有请求尝试记录",
          readOnly: true,
        },
      ]
    }
    const failure = error()
    if (!failure) return list
    return [
      ...list,
      {
        title: `加载更早失败：${failure}`,
        value: "__flight:more-retry",
        description: "Enter 重试",
        onSelect: retry,
      },
    ]
  })

  const footerHints = createMemo(() => {
    const hints: { title: string; label: string }[] = []
    if (loading() === "more") hints.push({ title: "加载中", label: "…" })
    else {
      const cap = capped()
      // 到上限必须说明更早的没进来，避免画成整个会话；会话分页响应没有服务端保留策略，
      // 所以只能报告“未加载”，不能声称“未保留”或“保留上限已达”。
      if (cap)
        hints.push({
          title: "已到上限",
          label: flightRecorderCapLabel(source()),
        })
      else if (rows().length > 0 && !next()) {
        hints.push({ title: "已到", label: source() === "requests" ? "返回范围最早" : "最早" })
        // 请求账的容量策略不在会话分页响应里；没有服务端策略时明确说未知，不冒充当前生效值。
        if (source() === "requests") hints.push({ title: "保留策略", label: "未提供（默认/未知）" })
      }
    }
    hints.push({ title: "查看", label: "Enter" })
    return hints
  })

  // 261126 Red FR-06：关联请求只在当前已缓存的请求记录里做精确 ID 匹配。没加载到就
  // 只说明“未加载/不能据此判断淘汰”，不扫描分页、不按时间或位置猜对应关系。
  function associatedRequest(row: FlightRecorderRow) {
    const requestID = recordedRequestID(row)
    if (requestID === undefined) return undefined
    const requests = cache.get(key(props.sessionID, "requests"))
    const target = requests?.rows.find((item) => item.id === requestID)
    if (target === undefined)
      return { id: requestID, note: "关联请求不在当前已加载的请求记录中；不能据此判断已淘汰" }
    return {
      id: requestID,
      open: () => {
        generation++
        setSource("requests")
        setError(undefined)
        setLoading(undefined)
        setCapped(requests?.capped)
        setRows(requests?.rows ?? [])
        setNext(requests?.next)
        setSelected(target)
      },
    }
  }

  return (
    <Show
      when={selected()}
      fallback={
        <DialogSelect
          compact
          title={`执行历史 · ${flightRecorderSourceLabel(source())}`}
          placeholder="按模型或结果过滤"
          options={options()}
          selectedKey={(option) => option.value}
          emptyContent="没有匹配记录"
          footerHints={footerHints()}
          actions={[
            {
              command: "sidebar.flight_recorder.source",
              title: "切换来源",
              withoutSelection: true,
              onTrigger: () => switchSource(),
            },
            {
              command: "sidebar.flight_recorder.more",
              title: "加载更早",
              disabled: !next() || loading() !== undefined || capped() !== undefined,
              withoutSelection: true,
              onTrigger: () => void loadMore(),
            },
            {
              command: "sidebar.flight_recorder.refresh",
              title: "刷新",
              // 刷新随时可用：loadFirst 推进 generation，在途请求会被丢弃。
              withoutSelection: true,
              onTrigger: () => refresh(),
            },
            {
              command: "sidebar.flight_recorder.retry",
              title: "重试",
              disabled: !error(),
              withoutSelection: true,
              onTrigger: () => retry(),
            },
          ]}
          bindings={[
            { key: "ctrl+s", cmd: "sidebar.flight_recorder.source", desc: "切换来源", group: "Dialog" },
            { key: "ctrl+l", cmd: "sidebar.flight_recorder.more", desc: "加载更早", group: "Dialog" },
            { key: "ctrl+r", cmd: "sidebar.flight_recorder.refresh", desc: "刷新", group: "Dialog" },
          ]}
        />
      }
    >
      {(row) => (
        <FlightRecorderDetail
          row={row()}
          previous={(() => {
            const capture = row().diagnostics?.capture
            return capture?.status === "captured" && capture.previousRequestID
              ? rows().find((item) => item.id === capture.previousRequestID)
              : undefined
          })()}
          source={source()}
          request={source() === "steps" ? associatedRequest(row()) : undefined}
          onBack={() => {
            setSelected(undefined)
          }}
        />
      )}
    </Show>
  )
}

export function FlightRecorderDetail(props: {
  row: FlightRecorderRow
  previous?: FlightRecorderRow
  source: FlightRecorderSource
  // 261126 Red FR-04：全局记录带会话归属；只有调用方给了 open 才提供跳转。
  session?: { id: string; workspaceID?: string; sub: boolean; open?: () => void }
  // 261126 Red FR-06：只有关联请求已在当前已加载的请求记录里找到时才提供跳转；
  // 找不到时用 note 说明“未加载/无法确认”，不推断已淘汰。
  request?: { id: string; open?: () => void; note?: string }
  onBack: () => void
}) {
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()
  let scroll: ScrollBoxRenderable | undefined
  const page = (direction: -1 | 1) => {
    if (scroll) scroll.scrollBy(direction * Math.max(1, scroll.height - 1))
  }
  const row = () => props.row
  const hitRate = createMemo(() => cacheHitPercent(row()))
  const cacheValues = createMemo(() =>
    [
      { label: "缓存命中", value: row().cacheRead },
      { label: cacheMissLabel(props.source), value: row().cacheMiss },
      { label: "缓存写入", value: row().cacheWrite },
    ].filter((item) => item.value !== undefined),
  )
  const openSession = props.session?.open
  const openRequest = props.request?.open
  useBindings(() => ({
    commands: [
      {
        name: "sidebar.flight_recorder.back",
        title: "Back to execution history",
        category: "Context",
        run: props.onBack,
      },
      ...(openRequest
        ? [
            {
              name: "sidebar.flight_recorder.open_request",
              title: "View associated request",
              category: "Context",
              run: openRequest,
            },
          ]
        : []),
      ...(openSession
        ? [
            {
              name: "sidebar.flight_recorder.open_session",
              title: "Open session",
              category: "Context",
              run: openSession,
            },
          ]
        : []),
    ],
    bindings: [
      { key: "left", cmd: "sidebar.flight_recorder.back", desc: "返回列表", group: "Dialog" },
      { key: "backspace", cmd: "sidebar.flight_recorder.back", desc: "返回列表", group: "Dialog" },
      { key: "pageup", cmd: () => page(-1), desc: "向上滚动详情", group: "Dialog" },
      { key: "pagedown", cmd: () => page(1), desc: "向下滚动详情", group: "Dialog" },
      ...(openRequest
        ? [{ key: "enter", cmd: "sidebar.flight_recorder.open_request", desc: "查看关联请求", group: "Dialog" }]
        : openSession
          ? [{ key: "enter", cmd: "sidebar.flight_recorder.open_session", desc: "打开会话", group: "Dialog" }]
          : []),
    ],
  }))

  return (
    <box flexDirection="column" gap={0} paddingLeft={4} paddingRight={4} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          执行记录详情
        </text>
        <text fg={theme.textMuted} onMouseUp={props.onBack}>
          ← 返回
        </text>
      </box>
      <scrollbox
        ref={(value: ScrollBoxRenderable) => (scroll = value)}
        maxHeight={Math.max(1, dimensions().height - Math.ceil(dimensions().height / 4) - 6)}
        scrollbarOptions={{ visible: false }}
      >
        <box flexDirection="column">
          <text fg={theme.textMuted}>
            {formatRecordedTime(row().time)} · {row().providerID}/{row().modelID}
          </text>
          <text fg={theme.textMuted}>
            结果 {outcomeLabel(row().outcome)}
            <Show when={row().summary}> · 摘要消息</Show>
          </text>
         <Show when={props.session}>
           {(session) => (
             <text fg={theme.textMuted}>
               会话 <span style={{ fg: theme.text }}>{session().id}</span>
               {session().sub ? "（子代理）" : "（主会话）"}
               <Show when={session().workspaceID}> · 工作区 {session().workspaceID}</Show>
             </text>
           )}
         </Show>
          <Show when={props.source === "steps"}>
            <text fg={theme.textMuted}>
              请求关联 <span style={{ fg: theme.text }}>{recordedRequestID(row()) ?? "未关联"}</span>
            </text>
            <Show when={props.request?.note}>
              <text fg={theme.textMuted}>{props.request?.note}</text>
            </Show>
          </Show>
         <Show when={row().outcome === "estimated"}>
           <text fg={theme.warning}>数值口径 估算（非实报）</text>
         </Show>
          <text fg={theme.textMuted}>
            输入（含缓存） <span style={{ fg: theme.text }}>{formatRecordedNumber(row().input)}</span>
          </text>
          <text fg={theme.textMuted}>
            输出（含推理） <span style={{ fg: theme.text }}>{formatRecordedNumber(row().output)}</span>
          </text>
          <Show when={cacheValues().length > 0} fallback={<text fg={theme.textMuted}>缓存 未采集</text>}>
            <For each={cacheValues()}>
              {(item) => (
                <text fg={theme.textMuted}>
                  {item.label} <span style={{ fg: theme.text }}>{formatRecordedNumber(item.value)}</span>
                </text>
              )}
            </For>
            <Show when={hitRate() !== undefined}>
              <text fg={theme.textMuted}>
                {cacheHitLabel(row())} <span style={{ fg: theme.text }}>{formatCacheHitPercent(hitRate()!)}</span>
              </text>
            </Show>
          </Show>
          <Show when={props.source === "steps" && row().outcome === "booked"}>
            <text fg={theme.textMuted}>记账 0 可能来自缺报归零（旧账归一化，不代表供应商显式报告）</text>
          </Show>
          <text fg={theme.textMuted}>
            Cost <span style={{ fg: theme.text }}>{formatRecordedCost(row().cost, row().currency)}</span>
          </text>
         <Show when={props.source === "steps" && row().cost !== undefined}>
           <text fg={theme.textMuted}>费用口径 步骤总费用；不拆分到单次请求，关联以服务端投影为准</text>
         </Show>
          <Show when={row().durationMs !== undefined}>
            <text fg={theme.textMuted}>
              耗时 <span style={{ fg: theme.text }}>{formatRecordedDuration(row().durationMs)}</span>
            </text>
          </Show>
          <Show when={row().firstEventMs !== undefined}>
            <text fg={theme.textMuted}>
              首事件 <span style={{ fg: theme.text }}>{formatRecordedDuration(row().firstEventMs)}</span>（适配流）
            </text>
          </Show>
          <Show when={!row().diagnostics?.capture && row().prefix}>
            {(prefix) => (
              <text fg={theme.textMuted}>
                同模型前缀 <span style={{ fg: theme.text }}>{prefixParts(prefix()).join(" · ")}</span>
              </text>
            )}
          </Show>
          <Show when={row().diagnostics}>
            {(data) => <RequestDiagnostics data={data()} speed={requestGenerationRate(row())} previous={props.previous} />}
          </Show>
        </box>
      </scrollbox>
      <text fg={theme.textMuted}>
        ← / Backspace 返回列表
        <Show when={openRequest}> · Enter 查看关联请求</Show>
        <Show when={openSession}> · Enter 打开会话</Show>
        <Show when={row().diagnostics}> · PgUp / PgDn 滚动</Show>
      </text>
   </box>
  )
}

type RequestCapture = NonNullable<FlightRecorderDiagnostics["capture"]>
type Captured = Extract<RequestCapture, { status: "captured" }>

const attemptLabel = {
  initial: "首次请求",
  "session-retry": "会话重试",
  "transport-retry": "传输重试",
  continuation: "截断续写",
  unknown: "请求来源未知",
}
const gatewayLabel = { matched: "与本会话一致", different: "与本会话不同", missing: "缺失", unknown: "未知" }
const comparisonLabel = {
  cache_hit: "命中",
  cache_miss: "未命中",
  comparison_response_not_found: "未找到对比响应",
  unavailable: "无法对比",
}

const CAPTURE_FAILURE_LABEL: Record<Extract<RequestCapture, { status: "unsupported" }>["reason"], string> = {
  "body-too-large": "请求正文超过采集上限",
  "body-unavailable": "请求正文不可用",
  "invalid-json": "请求 JSON 无法解析",
  "unsupported-shape": "请求结构不支持",
  "message-limit": "消息条数超限",
  "field-limit": "字段数超限",
}

function RequestDiagnostics(props: { data: FlightRecorderDiagnostics; speed?: number; previous?: FlightRecorderRow }) {
  const { theme } = useTheme()
  const number = formatRecordedNumber
  const amount = (value: number, delta?: number) =>
    delta === undefined ? number(value) : `${number(value)} (${delta > 0 ? "+" : ""}${number(delta)})`
  const section = (item: Captured["system"]) =>
    [
      prefixTransitionLabel(item.change),
      `${amount(item.count, item.countDelta)} 项`,
      `${amount(item.bytes, item.bytesDelta)} B`,
      item.firstDifference === undefined ? undefined : `首差第 ${number(item.firstDifference + 1)} 项`,
    ]
      .filter(Boolean)
      .join(" · ")
  const compare = (change: Captured["affinity"]) =>
    change === "changed" ? "已变" : change === "unknown" ? "未知" : prefixTransitionLabel(change)
  const lines = createMemo(() => {
    const data = props.data
    const lines = [[
      `运行时 ${data.runtime === "native" ? "Native" : "AI SDK"}`,
      data.attempt && attemptLabel[data.attempt],
      data.httpStatus && `HTTP ${data.httpStatus}`,
    ].filter(Boolean).join(" · ")]
    if (data.firstOutputMs !== undefined) lines.push(`出站至首输出 ${formatRecordedDuration(data.firstOutputMs)}`)
    if (data.generationMs !== undefined) {
      lines.push(`首末输出间隔 ${formatRecordedDuration(data.generationMs)}` +
        (props.speed === undefined ? "" : ` · 生成 ≈${number(props.speed)} tok/s`))
    }
    const capture = data.capture
    if (capture?.status === "unsupported") lines.push(`前缀未采集 ${CAPTURE_FAILURE_LABEL[capture.reason]}`)
    if (capture?.status === "captured") {
      lines.push(`同桶基准 ${capture.previousRequestID ?? "首次采集"}`)
      if (capture.previousRequestID) {
        const rate = props.previous && cacheHitPercent(props.previous)
        lines.push(`基准命中率 ${rate === undefined ? "未加载或未采集" : formatCacheHitPercent(rate)}`)
      }
      lines.push(
        `system ${section(capture.system)}`,
        `tools ${section(capture.tools)}`,
        `history ${section(capture.history)}`,
        `参数 ${prefixTransitionLabel(capture.parameters)} · 有序内容 ${compare(capture.wire)}`,
        `整份 JSON ${compare(capture.serialized)} · 请求体亲和字段 ${compare(capture.affinity)}`,
        capture.compacted || capture.compression ? "观察到新压缩" : "未观察到新压缩",
      )
      const route = capture.route
      if (route) {
        lines.push(`出站端点 ${compare(route.endpoint)} · 会话头 ${compare(route.sessionHeaders)}`)
        if (route.opencodeSession) lines.push(`网关会话头 ${gatewayLabel[route.opencodeSession]}`)
      }
      const stats = capture.compression
      if (stats)
        lines.push(
          `压缩估算 ${number(stats.receipts)} 份回执 · ${number(stats.blockCount)} 块`,
          `${number(stats.inputTokensEstimated)} → ${number(stats.summaryTokensEstimated)} Token · 节省 ${number(stats.netSavingsEstimated)}`,
        )
    }
    const comparison = data.cacheComparison
    if (comparison) {
      lines.push(`缓存对比（供应商实报） ${comparisonLabel[comparison.type]}`)
      if (comparison.reason) lines.push(`供应商原因码 ${comparison.reason}`)
      if (comparison.missedTokens !== undefined || comparison.reusableTokens !== undefined)
        lines.push(`预计受影响 ${number(comparison.missedTokens)} · 对比前缀可复用 ${number(comparison.reusableTokens)} Token`)
    }
    const instructions = data.instructions
    if (instructions)
      lines.push(
        "Instructions 归因（供应商实报）",
        `输入 ${number(instructions.inputTokens)} · 读取 ${number(instructions.cachedTokens)}`,
        `写入 ${number(instructions.cacheWriteTokens)} · 未读 ${number(instructions.missTokens)}`,
      )
    if (data.unattributedInputTokens !== undefined)
      lines.push(`未归因的未读缓存输入 ${number(data.unattributedInputTokens)}`)
    return lines
  })
  return <For each={lines()}>{(line) => <text fg={theme.textMuted}>{line}</text>}</For>
}
