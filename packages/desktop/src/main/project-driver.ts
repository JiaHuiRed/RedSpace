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

async function batch(tab: ProjectTab, steps: Step[], vision: boolean, signal: AbortSignal): Promise<PageResult> {
  const page = tab.page
  const results: Record<string, unknown>[] = []
  const images: PageResult["content"] = []
  let budget = 2 * 1024 * 1024
  let current = signal
  function check() {
    current.throwIfAborted()
    if (!tab.visible || !tab.shared || page.isDestroyed()) throw Error("The project page is no longer shared")
  }
  const input = projectInput(tab, check)
  const location = () => (page.isDestroyed() ? "" : pageLocation(page.getURL()))
  async function step(s: Step) {
    check()
    const { action } = s
    const ms = integer(s.ms, action === "waitFor" ? 10000 : 30000, 60000)
    if (action !== "goto" && !projectAddress(page.getURL())) throw Error("Use goto to open a local project first")
    switch (action) {
      case "goto": {
        const url = string(s.url)
        if (!projectAddress(url)) throw Error("Only local project addresses are available in a shared page")
        // Repeating the tool's usual initial goto must not discard a human's unsubmitted work.
        const next = new URL(url)
        const redacted = !results.length && !next.search && !next.hash && next.href === location()
        if ((!redacted && next.href !== page.getURL()) || tab.state.error) await tab.navigate(url)
        if (s.waitUntil === "networkidle") await until(() => tab.networkIdle, ms, current)
        return
      }
      case "observe": {
        const { snapshot } = await queryPage(tab, action, s.selector, integer(s.maxChars, 120000, 120000))
        return { snapshot, title: tab.state.title, ...(s.diagnostics ? { diagnostics: tab.errors.slice() } : {}) }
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
    await until(() => tab.visible, 3000, signal)
    for (const s of steps) {
      try {
        const timeout = integer(s.ms, 30000, 60000) + (s.action === "eval" ? 0 : 1500)
        current = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        const result = await interruptible(step(s), current)
        check()
        results.push({ action: s.action, ok: true, url: location(), ...result })
      } catch (error) {
        if (current.aborted && tab.shared) tab.release()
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
  const first = request.steps[0] as Step | undefined
  const address =
    first?.action === "goto" && typeof first.url === "string" && /^https?:\/\//i.test(first.url)
      ? localPage(first.url, true)?.href
      : undefined
  if (address && !projectAddress(address)) throw Error("Workbench service addresses are not project pages")
  const independent =
    first?.action === "newpage" ||
    (first?.action === "goto" && typeof first.url === "string" && !address && /^(https?|file):/.test(first.url))
  if (!address && !independent && first?.action === "goto") throw Error("Expected an absolute WebQA URL")
  if (request.steps.length > 100 && address) throw Error("Split this project page request into smaller batches")
  const tab = projectTarget(request, address, independent)
  if (!tab) return
  if (
    !request.steps.length ||
    request.steps.length > 100 ||
    request.steps.some((s) => !s || typeof s !== "object" || typeof (s as Step).action !== "string")
  )
    throw Error("Expected 1 to 100 WebQA steps")
  const deadline = AbortSignal.timeout(85_000)
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline
  const steps = request.steps as Step[]
  const actions = address ? [{ ...steps[0], url: address }, ...steps.slice(1)] : steps
  return tab.control(lifetime, (active) => batch(tab, actions, request.vision === true, active))
}
