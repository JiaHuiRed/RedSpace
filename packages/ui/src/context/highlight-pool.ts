// 260907 Red markdown 高亮 worker 池。决策与备选与否决理由见：
// docs/notes/implemented/bug-fix/2026-09-07-markdown-highlight-worker.md
//
// 串行复用同一份 Shiki/WASM，忙时扩到 2 个 worker，各自闲置后释放。与
// WorkerPoolManager 不同——那个是 diff/file 渲染专用协议（AST + 实例缓存），
// 没有裸 codeToHtml 入口，硬蹭会把 diff 的缓存语义拖进来。
//
// 失败自愈：单次调用超时/报错由调用方（marked.tsx）落回主线程兜底；连续 3 次
// 失败直接熔断本池（terminate + 本会话内不再重建），全部走主线程——最坏退化
// 等于改动前，不会更糟。

export type SyntaxToken = { content: string; color?: string }
export type SyntaxLine = SyntaxToken[]
type HighlightResponse = { id: number; html?: string; chunks?: SyntaxLine[][]; error?: string }
type HighlightRequest = { lang: string } & ({ code: string } | { chunks: string[] })

const POOL_SIZE = 2
const IDLE_TIMEOUT_MS = 2 * 60_000
const CALL_TIMEOUT_MS = 10_000
const MAX_CONSECUTIVE_FAILURES = 3

type Slot = {
  worker: Worker
  active: number
  idle?: ReturnType<typeof setTimeout>
}

let workers: Slot[] = []
let capacity = POOL_SIZE
let disabled = false
let nextId = 1
let consecutiveFailures = 0
const pending = new Map<number, { resolve: (result: HighlightResponse) => void; reject: (error: Error) => void }>()

function failPool(reason: string) {
  disabled = true
  for (const entry of pending.values()) entry.reject(new Error(reason))
  pending.clear()
  for (const slot of workers) {
    clearTimeout(slot.idle)
    slot.worker.terminate()
  }
  workers = []
}

function retireWhenIdle(slot: Slot) {
  if (slot.active || disabled) return
  clearTimeout(slot.idle)
  slot.idle = setTimeout(() => {
    workers = workers.filter((item) => item !== slot)
    slot.worker.terminate()
  }, IDLE_TIMEOUT_MS)
}

function startWorker(): Slot | undefined {
  if (disabled || typeof window === "undefined" || typeof Worker === "undefined") return
  let worker: Worker
  try {
    worker = new Worker(new URL("./highlight-worker.ts", import.meta.url), { type: "module" })
  } catch {
    // Worker quota may permit only one. Keep its pending requests and idle cleanup intact.
    if (workers.length) capacity = workers.length
    else failPool("highlight worker unavailable")
    return
  }

  const slot: Slot = { worker, active: 0 }
  workers.push(slot)
  worker.addEventListener("message", (event: MessageEvent<HighlightResponse>) => {
    const entry = pending.get(event.data.id)
    if (!entry) return
    if (event.data.error) {
      entry.reject(new Error(event.data.error))
      noteFailure()
    } else {
      consecutiveFailures = 0
      entry.resolve(event.data)
    }
  })
  worker.addEventListener("error", () => {
    if (workers.includes(slot)) failPool("highlight worker crashed")
  })
  return slot
}

function acquireWorker(): Slot | undefined {
  if (!workers.length) return startWorker()
  const slot = workers.reduce((best, item) => (item.active < best.active ? item : best))
  if (slot.active && workers.length < capacity) return startWorker() ?? slot
  return slot
}

function noteFailure() {
  if (++consecutiveFailures < MAX_CONSECUTIVE_FAILURES) return
  failPool("highlight worker failed repeatedly")
}

/** worker 可用性探针；不可用（无 window/已熔断）时调用方直接走主线程。 */
export function highlightPoolAvailable(): boolean {
  const slot = workers[0] ?? startWorker()
  if (!slot) return false
  // Source previews can prewarm without ever sending a request.
  retireWhenIdle(slot)
  return true
}

/** 单块高亮。拒绝（超时/错误/不可用）时调用方负责主线程兜底。 */
export async function highlightViaWorker(code: string, lang: string): Promise<string> {
  return (await requestHighlight({ code, lang })).html ?? ""
}

export async function tokenizeViaWorker(chunks: string[], lang: string): Promise<SyntaxLine[][]> {
  const reply = await requestHighlight({ chunks, lang })
  if (!reply.chunks) throw new Error("highlight worker returned no tokens")
  return reply.chunks
}

function requestHighlight(request: HighlightRequest): Promise<HighlightResponse> {
  const slot = acquireWorker()
  if (!slot) return Promise.reject(new Error("highlight pool unavailable"))
  clearTimeout(slot.idle)
  slot.active++
  const id = nextId++
  return new Promise<HighlightResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      finish()
      reject(new Error("highlight worker timed out"))
      noteFailure()
    }, CALL_TIMEOUT_MS)
    const finish = () => {
      clearTimeout(timer)
      pending.delete(id)
      slot.active--
      retireWhenIdle(slot)
    }
    pending.set(id, {
      resolve: (result) => {
        finish()
        resolve(result)
      },
      reject: (error) => {
        finish()
        reject(error)
      },
    })
    try {
      slot.worker.postMessage({ id, ...request })
    } catch (error) {
      finish()
      reject(error)
    }
  })
}
