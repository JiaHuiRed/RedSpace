import type { ComputerController, ComputerHost } from "@redcode-ai/core/computer-use"
import { release } from "node:os"
import { createController } from "./controller"
import { openDriver } from "./native-driver"
import { bindAccess } from "./tools"
import { watchWindow } from "./window-watch"

export function installComputerUse(host: ComputerHost): ComputerController {
  if (process.platform !== "win32" || process.arch !== "x64" || !(Number(release().split(".")[2]) >= 22000))
    throw new Error("Computer Use requires Windows 11 x64")
  const controller = createController(host, openDriver, watchWindow)
  const unbind = bindAccess(controller.access)
  return {
    command: controller.command,
    heartbeat: controller.heartbeat,
    stop() {
      unbind()
      controller.stop()
    },
  }
}
