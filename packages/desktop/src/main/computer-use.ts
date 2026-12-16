import { BrowserWindow, globalShortcut, type UtilityProcess } from "electron"
import type { ComputerAsk } from "@redcode-ai/core/computer-use"
import { computerSupported } from "./computer-channel"
import { computerPrompt, createComputerControl, type Client } from "./computer-control"

type PendingPrompt = { client: Client; options: number; finish: (answer?: number) => void }
let promptSerial = 0
const prompts = new Map<number, PendingPrompt>()

function askInWindow(client: Client, request: ComputerAsk, signal: AbortSignal) {
  const view = computerPrompt(request)
  if (!view || signal.aborted || client.isDestroyed()) return Promise.resolve<number | undefined>(undefined)
  return new Promise<number | undefined>((resolve) => {
    const id = ++promptSerial
    const finish = (answer?: number) => {
      if (!prompts.has(id)) return
      prompts.delete(id)
      signal.removeEventListener("abort", cancel)
      if (!client.isDestroyed()) {
        try {
          client.send("computer:prompt-dismiss", id)
        } catch {
          // The window closed while the prompt was settling.
        }
      }
      resolve(answer)
    }
    const cancel = () => finish(undefined)
    prompts.set(id, { client, options: view.options.length, finish })
    signal.addEventListener("abort", cancel, { once: true })
    try {
      client.send("computer:prompt", { id, message: view.message, options: view.options })
    } catch {
      finish(undefined)
    }
  })
}

export function answerComputerPrompt(client: Client, id: number, answer?: number) {
  const pending = prompts.get(id)
  if (!pending || pending.client !== client) return
  if (answer !== undefined && (!Number.isInteger(answer) || answer < 0 || answer >= pending.options)) return
  pending.finish(answer)
}

export const computerUse = createComputerControl({
  ownWindow(id) {
    // User handles on 64-bit Windows occupy the low 32 bits of an HWND.
    return BrowserWindow.getAllWindows().some(
      (window) => !window.isDestroyed() && window.getNativeWindowHandle().readUInt32LE() === Number(id),
    )
  },
  register: (pause) => {
    const key = "Ctrl+Alt+F10"
    try {
      if (globalShortcut.register(key, pause)) return key
    } catch {
      // A conflict leaves shortcut unset. The GUI advertises the other pause paths.
    }
  },
  unregister: (key) => globalShortcut.unregister(key),
  ask: (request, signal, client) => askInWindow(client, request, signal),
})

export function bindComputerUse(child: UtilityProcess) {
  if (!computerSupported) return
  const bridge = computerUse.connect((request) => child.postMessage(request))
  child.on("message", bridge.receive)
  const detach = () => {
    child.off("message", bridge.receive)
    bridge.disconnect()
  }
  child.once("exit", detach)
  return detach
}
