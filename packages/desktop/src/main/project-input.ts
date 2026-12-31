import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ProjectTab } from "./project-tab"
import { queryPage } from "./project-dom"

type Point = { x: number; y: number }
type Mouse = Point & { x2?: number; y2?: number; steps?: number; button?: string; deltaX?: number; deltaY?: number }
const keys: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
}
const modifiers: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

// Attach only to this guest. No browser-wide endpoint, arbitrary CDP method or caller-provided file path.
export function projectInput(tab: ProjectTab, check: () => void) {
  const port = tab.page.debugger
  let attached = false
  let emulatingFocus = false
  let subscribed = false
  async function send(method: string, params: Record<string, unknown> = {}) {
    check()
    if (!attached) {
      if (port.isAttached()) throw Error("Another debugger is using this page")
      port.attach("1.3")
      attached = true
    }
    // A never-shown guest can acknowledge a pointer command without dispatching the click.
    // Emulate focus only inside this debugger session. Never focus the workbench or replay input.
    if (!tab.visible && !emulatingFocus && method.startsWith("Input.")) {
      const epoch = tab.epoch
      await port.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true })
      check()
      await tab.page.executeJavaScriptInIsolatedWorld(1005, [
        { code: "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))" },
      ])
      check()
      if (epoch !== tab.epoch) throw Error("Page changed. Observe again.")
      emulatingFocus = true
    }
    return port.sendCommand(method, params)
  }
  async function press(value: string) {
    const parts = value.split("+")
    const key = parts.pop()!
    if (parts.some((name) => !Object.hasOwn(modifiers, name))) throw Error("Unknown keyboard modifier")
    const flags = parts.reduce((value, key) => value | modifiers[key], 0)
    if (key.length !== 1 && !Object.hasOwn(keys, key)) throw Error("Unsupported key")
    const code = keys[key] ?? key.toUpperCase().charCodeAt(0)
    const text = key === "Enter" ? "\r" : key === "Space" ? " " : key.length === 1 ? key : ""
    const event = { key: key === "Space" ? " " : key, windowsVirtualKeyCode: code, modifiers: flags }
    await send("Input.dispatchKeyEvent", { ...event, type: "keyDown", text: flags & 7 ? "" : text })
    await port.sendCommand("Input.dispatchKeyEvent", { ...event, type: "keyUp" })
  }
  async function mouse(action: string, args: Mouse) {
    const { button = "left", deltaX = 0, deltaY = 0 } = args
    const scale = tab.inputScale
    const x = args.x * scale,
      y = args.y * scale,
      x2 = args.x2! * scale,
      y2 = args.y2! * scale
    if (![x, y, deltaX, deltaY].every(Number.isFinite) || !["left", "right", "middle"].includes(button))
      throw Error("Invalid pointer arguments")
    const target = action === "drag"
    if (target && (!Number.isFinite(x2) || !Number.isFinite(y2))) throw Error("Drag requires two points")
    const count = Math.max(1, Math.min(120, Math.round(args.steps ?? 12)))
    if (!Number.isFinite(count)) throw Error("Invalid drag step count")
    const event = "Input.dispatchMouseEvent"
    if (action === "scroll") return void (await send(event, { type: "mouseWheel", x, y, deltaX, deltaY }))
    await send(event, { type: "mouseMoved", x, y })
    if (action === "hover") return
    const origin = { x, y }
    let current = origin
    await send(event, { type: "mousePressed", ...origin, button, clickCount: 1 })
    try {
      if (target)
        for (let i = 1; i <= count; i++) {
          current = { x: x + ((x2! - x) * i) / count, y: y + ((y2! - y) * i) / count }
          await send(event, { type: "mouseMoved", ...current, button, buttons: 1 })
        }
    } finally {
      // Balance a button already down even if ownership changed during a drag.
      await port.sendCommand(event, { type: "mouseReleased", ...current, button, clickCount: 1 })
    }
  }
  function stopFrames() {
    if (subscribed && !tab.page.isDestroyed()) tab.page.endFrameSubscription()
    subscribed = false
  }
  async function screenshot(selector?: string, fullPage?: boolean) {
    const element = selector ? (await queryPage(tab, "screenshot", selector)).box : undefined
    const metrics = await send("Page.getLayoutMetrics")
    const view = metrics.cssLayoutViewport
    const viewport = { width: view.clientWidth, height: view.clientHeight }
    const box = element ?? (fullPage ? metrics.cssContentSize : { x: view.pageX, y: view.pageY, ...viewport })
    if (box.width * box.height > 16_000_000 || box.width > 16384 || box.height > 16384)
      throw Error("Screenshot too large. Narrow the selector.")
    // Hidden guests without a display surface need frame production only for this capture.
    check()
    if (!tab.visible) {
      tab.page.beginFrameSubscription(true, () => {})
      subscribed = true
    }
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { ...box, scale: 1 },
    }).finally(stopFrames)
    check()
    const bytes = Buffer.from(shot.data, "base64")
    const directory = join(tmpdir(), "webqa")
    const path = join(directory, "shot-" + randomUUID() + ".png")
    await mkdir(directory, { recursive: true })
    check()
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 })
    return { path, viewport, bytes }
  }
  return {
    press,
    mouse,
    screenshot,
    async text(value: string, replace: boolean) {
      if (!value && replace) return press("Backspace")
      if (value) await send("Input.insertText", { text: value })
    },
    dispose() {
      stopFrames()
      if (attached && !tab.page.isDestroyed() && port.isAttached()) port.detach()
    },
  }
}
