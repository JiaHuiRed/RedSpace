import { release } from "node:os"
import { supportsComputerUse } from "@redcode-ai/core/computer-use"
import type {
  ComputerAsk,
  ComputerCommand,
  ComputerController,
  ComputerHost,
  ComputerReply,
  ComputerState,
} from "@redcode-ai/core/computer-use"

export const computerSupported = supportsComputerUse(process.platform, process.arch, release())

// Private utilityProcess messages. Approval IDs never cross the preload boundary.
export type ComputerRequest =
  | { type: "computer-command"; id: number; command: ComputerCommand }
  | { type: "computer-answer"; id: number; answer?: number }
  | { type: "computer-heartbeat" }

export type ComputerEvent =
  | { type: "computer-reply"; id: number; reply: ComputerReply }
  | { type: "computer-state"; grant: number; state: ComputerState }
  | { type: "computer-ask"; grant: number; id: number; request: ComputerAsk }
  | { type: "computer-dismiss"; id: number }

export function installComputerChannel(
  install: (host: ComputerHost) => ComputerController,
  send: (event: ComputerEvent) => void,
) {
  let serial = 0
  let grant = 0
  const pending = new Map<number, (answer?: number) => void>()
  const controller = install({
    publish(state) {
      send({ type: "computer-state", grant, state })
      if (state.phase === "off") grant = 0
    },
    ask: (request, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve(undefined)
        const id = ++serial
        const cancel = () => {
          pending.get(id)?.()
          send({ type: "computer-dismiss", id })
        }
        pending.set(id, (answer) => {
          pending.delete(id)
          signal.removeEventListener("abort", cancel)
          resolve(answer)
        })
        signal.addEventListener("abort", cancel, { once: true })
        send({ type: "computer-ask", grant, id, request })
      }),
  })

  return {
    receive(message: ComputerRequest) {
      if (message.type === "computer-heartbeat") return controller.heartbeat()
      if (message.type === "computer-answer") return pending.get(message.id)?.(message.answer)
      if (message.type !== "computer-command") return
      // Correlate even an off event with its original owner across rapid close/reopen.
      if (!grant && message.command.type === "apps") grant = message.id
      // Never enqueue pause/close behind a pending permission prompt.
      void controller.command(message.command).then(
        (reply) => send({ type: "computer-reply", id: message.id, reply }),
        () => {
          controller.stop()
          send({ type: "computer-reply", id: message.id, reply: { state: { phase: "off" }, error: "电脑操作已中止" } })
        },
      )
    },
    stop() {
      controller.stop()
      for (const settle of pending.values()) settle()
    },
  }
}
