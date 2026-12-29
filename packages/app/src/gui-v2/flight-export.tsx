import type { FlightRecorderGlobalRow as Row, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { onIdentityChanged } from "./account-change"
import { guiV2Locale } from "./strings"

type Available = { rows: readonly Row[]; selected?: string; partial: boolean; source: "steps" | "requests" }
type Scope = "selected" | "recent" | "loaded"
type Details = { text?: string[]; attachments?: string[] }

const zh = guiV2Locale === "zh"
const changes = ["baseline", "unchanged", "append", "rewind", "rewrite"]
const compared = ["baseline", "unchanged", "changed"]
const optionalComparison = [...compared, "unknown"]
const label = (value: string | undefined, allowed: string[]) => value && allowed.includes(value) ? value : undefined
const count = (value?: number) => Number.isFinite(value) ? value : undefined

// Allowlist even nested fields. A custom model or provider ID may itself be a
// path, account identifier or credential. Keep aliases local to this export.
export function diagnosticPreview(source: Available, scope: Scope, details?: Details) {
  const subset = scope === "selected" ? source.rows.filter((row) => row.id === source.selected).slice(0, 1)
    : scope === "recent" ? source.rows.slice(0, 20) : source.rows
  const models = new Map<string, string>()
  const requests = new Map<string, number>()
  if (source.source === "requests") subset.forEach((row, index) => requests.set(row.id, index))
  const rows = subset.map((row) => {
    const key = JSON.stringify([row.providerID, row.modelID])
    if (!models.has(key)) models.set(key, "model-" + (models.size + 1))
    const d = row.diagnostics
    const a = d?.assembly
    const capture = d?.capture?.status === "captured" ? d.capture : undefined
    const route = capture?.route
    const index = capture?.previousRequestID ? requests.get(capture.previousRequestID) : undefined
    const previous = index === undefined ? undefined : subset[index]
    const runtime = label(d?.runtime, ["native", "ai-sdk"])
    return {
      model: models.get(key),
      runtime,
      previousRow: index !== undefined && previous && previous !== row && previous.sessionID === row.sessionID &&
        previous.modelID === row.modelID && previous.providerID === row.providerID &&
        runtime && previous.diagnostics?.runtime === runtime ? index + 1 : undefined,
      attempt: label(d?.attempt, ["initial", "session-retry", "transport-retry", "continuation", "unknown"]),
      httpStatus: count(d?.httpStatus),
      endpoint: label(route?.endpoint, compared),
      sessionHeaders: label(route?.sessionHeaders, optionalComparison),
      opencodeSession: label(route?.opencodeSession, ["matched", "different", "missing", "unknown"]),
      parameters: label(capture?.parameters, changes),
      affinity: label(capture?.affinity, optionalComparison),
      historyBytesDelta: count(capture?.history.bytesDelta),
      outcome: label(row.outcome, ["booked", "estimated", "completed", "failed", "cancelled", "unknown"]),
      durationMs: count(row.durationMs), firstEventMs: count(row.firstEventMs),
      headersMs: count(d?.responseHeadersMs), firstContentMs: count(d?.firstContentMs),
      firstOutputMs: count(d?.firstOutputMs), generationMs: count(d?.generationMs),
      resolveMs: count(a?.resolveMs), prepareMs: count(a?.prepareMs),
      systemBytes: count(a?.afterPluginBytes), input: count(row.input), output: count(row.output),
      cacheRead: count(row.cacheRead), cacheWrite: count(row.cacheWrite), cacheMiss: count(row.cacheMiss),
      system: label(row.prefix?.system, changes), tools: label(row.prefix?.tools, changes),
      history: label(row.prefix?.history, changes), compressed: row.prefix?.compressed === true,
      section: label(a?.firstChangedSection, ["baseline", "environment", "instruction", "handoff", "companion",
        "mcp", "skill", "soul", "system", "userSystem", "pluginOutput", "dynamicTail"]),
    }
  })
  const json = JSON.stringify({
    version: 1, source: source.source, scope, count: rows.length,
    partial: source.partial || rows.length < source.rows.length, rows,
    ...(scope === "selected" && rows.length === 1 ? { text: details?.text, attachments: details?.attachments } : {}),
  }, null, 2)
  return { json, count: rows.length, bytes: new TextEncoder().encode(json).length }
}

function describeFiles(parts: Part[]) {
  return parts.flatMap((part) => part.type === "file" ? [part] :
    part.type === "tool" && part.state.status === "completed" ? part.state.attachments ?? [] : [])
    .map((file) => label(file.mime, ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf", "text/plain"]) ?? "other")
}

export function FlightExport(props: { read: () => Available; client: OpencodeClient; directory: string }) {
  const [open, setOpen] = createSignal(false)
  const [scope, setScope] = createSignal<Scope>("recent")
  const [text, setText] = createSignal(false)
  const [files, setFiles] = createSignal(false)
  const [extra, setExtra] = createSignal<Details>()
  const [failed, setFailed] = createSignal(false)
  const selected = createMemo(() => {
    const { rows, selected } = props.read()
    return selected ? rows.find((r) => r.id === selected) : undefined
  })
  const preview = createMemo(() => {
    if (!open() || ((text() || files()) && !extra())) return
    return diagnosticPreview(props.read(), scope(), extra())
  })
  function reset() {
    setText(false)
    setFiles(false)
    setExtra(undefined)
    setFailed(false)
  }
  function close() {
    setOpen(false)
    reset()
  }
  createEffect(on(() => [props.read().rows, props.read().source, selected()?.id, props.directory, props.client],
    close, { defer: true }))
  onCleanup(onIdentityChanged(close))
  createEffect(() => {
    const row = selected()
    const includeText = text()
    const includeFiles = files()
    setExtra(undefined)
    setFailed(false)
    if (!open() || scope() !== "selected" || !row || (!includeText && !includeFiles)) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const signal = controller.signal
    void props.client.session.message({
      directory: props.directory, workspace: row.workspaceID, sessionID: row.sessionID,
      messageID: row.messageID, attachments: "reference", view: "display",
    }, { signal, throwOnError: true }).then(({ data }) => {
      if (signal.aborted) return
      if (data.info.sessionID !== row.sessionID || data.info.id !== row.messageID ||
        data.parts.some((p) => p.sessionID !== row.sessionID || p.messageID !== row.messageID))
        throw new Error("Wrong message")
      setExtra({
        text: includeText ? data.parts.flatMap((p) => p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []) : undefined,
        attachments: includeFiles ? describeFiles(data.parts) : undefined,
      })
    }).catch(() => { if (!signal.aborted) setFailed(true) })
  })
  function save() {
    const current = preview()
    if (!current?.count) return
    const href = URL.createObjectURL(new Blob([current.json], { type: "application/json" }))
    const a = document.createElement("a")
    a.download = "redspace-diagnostics.json"
    a.href = href
    a.click()
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  }
  return (
    <Show when={props.read().rows.length > 0}>
      <div class="rec-export">
        <button type="button" data-action="preview-diagnostics" aria-expanded={open()} onClick={() => {
          if (open()) return close()
          setScope(selected() ? "selected" : "recent")
          setOpen(true)
        }}>{open() ? (zh ? "关闭预览" : "Close preview") : (zh ? "预览诊断导出" : "Preview diagnostics")}</button>
        <Show when={open()}>
          <select value={scope()} aria-label={zh ? "导出范围" : "Export range"}
            onChange={(event) => { reset(); setScope(event.currentTarget.value as Scope) }}>
            <option value="selected" disabled={!selected()}>{zh ? "选中记录" : "Selected row"}</option>
            <option value="recent">{zh ? "当前列表前 20 条" : "First 20 loaded"}</option>
            <option value="loaded">{zh ? "当前已加载" : "All loaded rows"}</option>
          </select>
          <Show when={scope() === "selected" && selected()}>
            <label><input type="checkbox" checked={text()} onChange={e => setText(e.currentTarget.checked)} />
              {zh ? "关联消息正文（可能含隐私）" : "Message text (may be sensitive)"}</label>
            <label><input type="checkbox" checked={files()} onChange={e => setFiles(e.currentTarget.checked)} />
              {zh ? "附件类型" : "Attachment types"}</label>
          </Show>
          <p>{zh ? "模型以代号显示。仅导出预览中的内容，不含原始请求、密钥字段或附件原件。" :
            "Models use aliases. Only the preview is saved. Raw requests, credential fields and binary files are excluded."}</p>
          <Show when={preview()} fallback={<p role="status">{failed() ?
            (zh ? "关联消息不可用，请取消附加选项。" : "Message unavailable. Clear optional fields.") :
            (zh ? "正在读取…" : "Loading…")}</p>}>
            {(snapshot) => <>
              <pre tabIndex={0}>{snapshot().json}</pre>
              <button type="button" data-action="download-diagnostics" disabled={!snapshot().count} onClick={save}>
                {zh ? "保存 JSON" : "Save JSON"} · {snapshot().count} {zh ? "条" : "rows"} · {snapshot().bytes} B
              </button>
            </>}
          </Show>
        </Show>
      </div>
    </Show>
  )
}
