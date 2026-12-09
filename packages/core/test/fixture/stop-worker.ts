import { spawn, type ChildProcess } from "child_process"

function waitClose(proc: ChildProcess) {
  proc.stdout?.resume()
  proc.stderr?.resume()
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onClose = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      proc.off("close", onClose)
      reject(new Error("Worker did not close within 5000ms"))
    }, 5_000)
    proc.once("close", onClose)
  })
}

export function stopWorker(proc: ChildProcess) {
  // 261013 Red close 不重放：监听必须早于 kill，stopWorker 返回后不能再补挂。
  const closed = waitClose(proc)
  if (proc.exitCode !== null || proc.signalCode !== null) return closed

  if (process.platform !== "win32" || !proc.pid) {
    proc.kill()
    return closed
  }

  const killed = new Promise<void>((resolve, reject) => {
    const killProc = spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
      timeout: 5_000,
      stdio: "ignore",
    })
    killProc.once("error", reject)
    killProc.once("close", () => {
      proc.kill()
      resolve()
    })
  })
  return Promise.all([closed, killed]).then(() => undefined)
}
