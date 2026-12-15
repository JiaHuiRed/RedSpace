import { BrowserWindow, dialog, globalShortcut, type UtilityProcess } from "electron"
import { computerSupported } from "./computer-channel"
import { askComputerPermission, createComputerControl } from "./computer-control"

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
  // Keep the workbench usable for pausing while the unparented native dialog is open.
  ask: (request, signal) => askComputerPermission(request, signal, (options) => dialog.showMessageBox(options)),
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
