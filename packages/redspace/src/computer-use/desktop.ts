import { supportsComputerUse, type ComputerController, type ComputerHost } from "@redcode-ai/core/computer-use"
import { release } from "node:os"
import { createController } from "./controller"
import { openDriver } from "./native-driver"
import { bindAccess } from "./tools"
import { watchWindow } from "./window-watch"

export function installComputerUse(host: ComputerHost): ComputerController {
  if (!supportsComputerUse(process.platform, process.arch, release()))
    throw new Error("Computer Use requires Windows 10 22H2 (build 19045) or later, x64")
  const controller = createController(host, openDriver, watchWindow)
  const unbind = bindAccess(controller.access, controller.availability)
  return {
    command: controller.command,
    heartbeat: controller.heartbeat,
    stop() {
      unbind()
      controller.stop()
    },
  }
}
