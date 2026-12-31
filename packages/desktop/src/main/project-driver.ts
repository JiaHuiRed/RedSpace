import { createHash } from "node:crypto"
import { once } from "node:events"
import { createConnection } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { localPage, pageLocation, type PageDriver, type PageResult } from "@redcode-ai/core/project-browser"
import { projectAddress, projectTarget } from "./project-browser"
import { queryPage } from "./project-dom"
import { projectInput } from "./project-input"
import type { ProjectTab } from "./project-tab"

type Step = {
  action: string
  url?: string
  selector?: string
  value?: string
  expr?: string
  mode?: string
  tabMode?: string
  waitUntil?: string
  ms?: number
  maxChars?: number
  diagnostics?: boolean
  fullPage?: boolean
  path?: string
  width?: number
  height?: number
  x?: number
  y?: number
  x2?: number
  y2?: number
  steps?: number
  button?: string
  deltaX?: number
  deltaY?: number
}
function integer(value: number | undefined, fallback: number, limit: number) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > limit) throw Error("Invalid action limit")
  return value
}
function string(value: unknown) {
  if (typeof value !== "string") throw Error("Expected a string argument")
  return value
}
async function until(ready: () => boolean | Promise<boolean>, ms: number, signal: AbortSignal) {
  const end = Date.now() + ms
  while (true) {
    signal.throwIfAborted()
    if (await ready()) return
    if (Date.now() >= end) throw Error("WebQA wait timed out. Observe the page before continuing.")
    await sleep(50, undefined, { signal })
  }
}

// A cached DOM can outlive its dev server. On explicit diagnostics check just this loopback
// endpoint, without sending an HTTP request, guessing a replacement port or reloading the page.
async function serviceState(tab: ProjectTab, signal: AbortSignal) {
  const raw = tab.page.getURL()
  const url = localPage(raw)
  if (!url || !projectAddress(raw)) return
  const service = await new Promise<"listening" | "refused" | "unknown">((resolve) => {
    const host = url.hostname === "[::1]" ? "::1" : url.hostname
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80))
    const socket = createConnection({ host, port, signal, timeout: 350 })
    const finish = (state: "listening" | "refused" | "unknown") => {
      socket.destroy()
      resolve(state)
    }
    socket.once("connect", () => finish("listening"))
    socket.once("timeout", () => finish("unknown"))
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" ? "refused" : "unknown"),
    )
  })
  if (tab.page.isDestroyed() || tab.page.getURL() !== raw) return
  if (service !== "refused") return { service }
  return {
    service,
    hint: "Cached page. Check the test service you started instead of repeating observe. If appropriate, restart it on the same port and reload. Use goto only for a confirmed different URL.",
  }
}

// Never wait on a script, navigation or debugger indefinitely. Cancelling cannot undo a request.
function interruptible<T>(task: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () =>
      reject(Error("Page control interrupted or timed out. Check the current page before continuing."))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

const observed = new WeakMap<ProjectTab, { key: string; count: number }>()

async function batch(
  tab: ProjectTab,
  steps: Step[],
  vision: boolean,
  signal: AbortSignal,
  run: string,
): Promise<PageResult | Error> {
  const page = tab.page
  const singleRead = steps.length === 1 && steps[0].action === "observe"
  if (!singleRead) observed.delete(tab)
  const results: Record<string, unknown>[] = []
  const images: PageResult["content"] = []
  let budget = 2 * 1024 * 1024
  let current = signal
  function check() {
    current.throwIfAborted()
    if (!tab.shared || page.isDestroyed()) throw Error("The project page is no longer shared")
  }
  const input = projectInput(tab, check)
  const location = () => (page.isDestroyed() ? "" : pageLocation(page.getURL()))
  async function step(s: Step) {
    check()
    const { action } = s
    const ms = integer(s.ms, action === "waitFor" ? 10000 : 30000, 60000)
    if (action === "newpage" && !results.length && !page.getURL()) return
    if (action !== "goto" && !projectAddress(page.getURL())) throw Error("Use goto to open a local project first")
    switch (action) {
      case "goto": {
        const url = string(s.url)
        if (!projectAddress(url)) throw Error("Only local project addresses are available in a shared page")
        // Repeating the tool's usual initial goto must not discard a human's unsubmitted work.
        const next = new URL(url)
        const redacted = !results.length && !next.search && !next.hash && next.href === location()
        if ((!redacted && next.href !== page.getURL()) || tab.state.error) await tab.navigate(url, true)
        if (s.waitUntil === "networkidle") await until(() => tab.networkIdle, ms, current)
        return
      }
      case "reload": {
        // loadURL on a hash route can leave the old document intact even after the server restarts.
        await until(() => !page.isLoading(), ms, current)
        check()
        if (!tab.canReload) throw Error("Reload would resubmit a form. Check its result without resubmitting.")
        const loaded = once(page, "did-stop-loading", { signal: current })
        page.reloadIgnoringCache()
        await loaded
        check()
        if (tab.state.error) throw Error("Reload failed. Check the development server.")
        if (s.waitUntil === "networkidle") await until(() => tab.networkIdle, ms, current)
        return
      }
      case "observe": {
        const status = s.diagnostics ? await serviceState(tab, current) : undefined
        check()
        const { snapshot } = await queryPage(tab, action, s.selector, integer(s.maxChars, 120000, 120000))
        const result = {
          ...status,
          title: tab.state.title,
          ...(s.diagnostics && { diagnostics: tab.errors.slice() }),
          snapshot,
        }
        // Compare completed reads, not their requested character budgets. Always inspect the real page first.
        if (!singleRead || snapshot?.endsWith("[truncated — narrow selector]")) {
          observed.delete(tab)
          return result
        }
        const key = createHash("sha256")
          .update(JSON.stringify([run, tab.epoch, s.selector, result]))
          .digest("hex")
        const prior = observed.get(tab)
        const count = prior?.key === key ? prior.count + 1 : 1
        observed.set(tab, { key, count })
        if (count === 1) return result
        const hint =
          status?.hint ??
          "Same complete observation. Use the current refs or waitFor the expected change. Increasing maxChars will not reveal more."
        // A persistent loop must reach the session's existing failure budget, even with varying maxChars.
        if (count > 3) return new Error("Repeated WebQA observation made no progress. " + hint)
        if (count === 3) return { unchanged: true, service: status?.service, hint }
        return { ...result, unchanged: true, hint }
      }
      case "click":
      case "hover": {
        const { point } = await queryPage(tab, action, string(s.selector))
        if (!point) throw Error("No clickable point")
        await input.mouse(action, point)
        break
      }
      case "clickAt":
      case "drag":
      case "scroll": {
        const fallback = action === "scroll" ? 1 : NaN
        await input.mouse(action, { ...s, x: s.x ?? fallback, y: s.y ?? fallback })
        if (action === "scroll") await sleep(50, undefined, { signal: current })
        return { x: s.x, y: s.y, x2: s.x2, y2: s.y2, deltaX: s.deltaX, deltaY: s.deltaY }
      }
      case "type":
      case "fill": {
        const value = string(s.value)
        const result = await queryPage(tab, action, string(s.selector))
        if (!result.focused) throw Error("No focused input")
        await input.text(value, action === "fill")
        break
      }
      case "press":
        await input.press(string(s.value))
        break
      case "resize":
        if (!s.width || !s.height) throw Error("Specify both viewport dimensions")
        tab.size(s.width, s.height)
        await sleep(50, undefined, { signal: current })
        break
      case "wait":
        if (!s.ms) throw Error("Specify a wait duration")
        await sleep(ms, undefined, { signal: current })
        break
      case "waitFor": {
        const mode = s.mode ?? "selector"
        if (mode === "selector") {
          const selector = string(s.selector)
          await until(async () => !!(await queryPage(tab, "waitFor", selector)).found, ms, current)
        } else if (mode === "loadState") {
          const state = s.value ?? "networkidle"
          if (!["load", "domcontentloaded", "networkidle"].includes(state)) throw Error("Unknown load state")
          await until(() => !page.isLoadingMainFrame() && (state !== "networkidle" || tab.networkIdle), ms, current)
        } else if (mode === "url") {
          const pattern = string(s.url)
          if (!pattern || pattern.length > 4096) throw Error("Invalid URL pattern")
          const parts = pattern.split(/\*+/)
          await until(
            () => {
              const url = page.getURL()
              if (parts.length === 1) return url === pattern
              let index = 0
              if (!url.startsWith(parts[0]) || !url.endsWith(parts.at(-1)!)) return false
              for (const part of parts) {
                const position = url.indexOf(part, index)
                if (position === -1) return false
                index = position + part.length
              }
              return true
            },
            ms,
            current,
          )
        } else throw Error("Unknown wait mode")
        return { mode }
      }
      case "eval": {
        // The existing approved WebQA expression runs in the guest, never the shell.
        const value = await page.executeJavaScript(string(s.expr))
        const json = JSON.stringify(value)
        if (json && json.length > 120000) throw Error("Value too large. Narrow the expression.")
        return { value }
      }
      case "screenshot": {
        if (s.path !== undefined) throw Error("Shared captures use an automatically assigned temporary path")
        const { path, viewport, bytes } = await input.screenshot(s.selector, s.fullPage)
        if (!vision || images.length >= 2 || bytes.length > budget) return { path, viewport, inline: false }
        budget -= bytes.length
        images.push({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" })
        return { path, viewport, imageIndex: images.length - 1 }
      }
      case "tab":
        if (!s.tabMode || s.tabMode === "list") return { mode: "list", pages: [{ index: 0, url: location() }] }
        break
      default:
        throw Error("Unsupported in the shared project page. No action replayed.")
    }
    if (action === "tab") throw Error("A shared project has one page. Use an independent browser for multiple tabs.")
  }
  function reply(failed = false): PageResult {
    return {
      content: [{ type: "text", text: JSON.stringify(results) }, ...images],
      ...(failed ? { isError: true } : {}),
    }
  }
  try {
    for (const s of steps) {
      try {
        const timeout = integer(s.ms, 30000, 60000) + (s.action === "eval" ? 0 : 1500)
        current = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        const result = await interruptible(step(s), current)
        check()
        if (result instanceof Error) return result
        results.push({ action: s.action, ok: true, url: location(), ...result })
      } catch (error) {
        if (current.aborted) tab.failControl()
        const reason = error instanceof Error ? error.message.slice(0, 320) : "Could not perform this action"
        const message = current.aborted
          ? "Stopped or timed out. Check the page before continuing. Do not replay."
          : s.action === "goto"
            ? "Could not open that local project. Check the URL and development server."
            : reason
        results.push({ action: s.action, ok: false, error: message, url: location() })
        return reply(true)
      }
    }
    return reply()
  } finally {
    input.dispose()
  }
}

export const driveProject: PageDriver = async (request, signal) => {
  signal?.throwIfAborted()
  const steps = request.steps as Step[]
  if (!steps.length || steps.length > 100 || steps.some((s) => !s || typeof s.action !== "string"))
    throw Error("Expected 1 to 100 WebQA steps")
  const fresh = steps[0].action === "newpage"
  const index = fresh ? 1 : 0
  const first = steps[index]
  const raw = first?.action === "goto" ? first.url : undefined
  const address = typeof raw === "string" && /^https?:\/\//i.test(raw) ? localPage(raw, true)?.href : undefined
  if (address && !projectAddress(address)) throw Error("Workbench service addresses are not project pages")
  const external = typeof raw === "string" && !address && /^(https?|file):/.test(raw)
  if (first?.action === "goto" && !address && !external) throw Error("Expected an absolute WebQA URL")
  const tab = projectTarget(request, {
    address,
    fresh: fresh && !external,
    independent: external || (fresh && !address),
  })
  if (!tab) return
  const deadline = AbortSignal.timeout(85_000)
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline
  const actions = steps.slice()
  if (address) actions[index] = { ...first, url: address }
  const result = await tab.control(lifetime, (active) =>
    batch(tab, actions, request.vision === true, active, request.run),
  )
  // Reporting a redundant read must not invalidate the refs needed for the next actual action.
  if (result instanceof Error) throw result
  return result
}
