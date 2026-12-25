import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { VoicePhase, VoiceResult } from "@redcode-ai/app/gui-v2"

// One microphone per desktop process. Only main supplies the executable, model and worker.
export function voiceHost(worker: string, home: string) {
  let active: { owner: number; id: string; finish(): void; cancel(): void } | undefined

  function record(owner: number, id: string, report: (phase: VoicePhase) => void): Promise<VoiceResult> {
    if (active) return Promise.resolve({ error: "busy" })
    const python = join(home, "venv", "Scripts", "python.exe")
    const model = join(home, "model")
    if (
      !home ||
      !existsSync(python) ||
      !existsSync(join(model, "model.bin")) ||
      !existsSync(join(model, "tokenizer.json"))
    ) {
      return Promise.resolve({ error: "setup" })
    }
    return new Promise((resolve) => {
      const child = spawn(python, ["-I", "-X", "utf8", "-u", "-c", worker, model], {
        cwd: home,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      })
      let done = false
      let phase: "starting" | "finishing" | VoicePhase = "starting"
      let timer = setTimeout(() => settle({ error: "device" }), 15_000)
      const lines = createInterface({ input: child.stdout })
      function settle(result: VoiceResult) {
        if (done) return
        done = true
        clearTimeout(timer)
        active = undefined
        lines.close()
        child.stdin.end()
        if (child.exitCode === null) child.kill()
        resolve(result)
      }
      function arm(ms: number) {
        clearTimeout(timer)
        timer = setTimeout(() => settle({ error: phase === "processing" ? "model" : "device" }), ms)
      }
      active = {
        owner,
        id,
        finish() {
          if (phase !== "recording") return
          phase = "finishing"
          arm(5_000)
          child.stdin.write("finish\n")
        },
        cancel: () => settle({ error: "cancelled" }),
      }
      child.stdin.on("error", () => settle({ error: "device" }))
      child.once("error", () => settle({ error: "setup" }))
      child.once("close", () => settle({ error: phase === "processing" ? "model" : "device" }))
      lines.on("line", (line) => {
        if (done) return
        if (line === "ready" && phase === "starting") {
          phase = "recording"
          arm(50_000)
          report(phase)
        } else if (line === "processing" && (phase === "recording" || phase === "finishing")) {
          phase = "processing"
          arm(90_000)
          report(phase)
        } else if (line === "device" || line === "model" || line === "empty") {
          settle({ error: line })
        } else if (phase === "processing" && line.startsWith("text ")) {
          const text = line.slice(5).trim()
          settle(text && text.length <= 8192 ? { text } : { error: "empty" })
        }
      })
    })
  }

  return {
    record,
    finish(owner: number, id: string) {
      if (active?.owner === owner && active.id === id) active.finish()
    },
    cancel(owner?: number, id?: string) {
      if (active && (owner === undefined || active.owner === owner) && (id === undefined || active.id === id))
        active.cancel()
    },
  }
}
