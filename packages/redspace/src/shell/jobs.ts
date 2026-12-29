import { WindowsShell } from "@redcode-ai/core/windows-shell"
import * as Log from "@redcode-ai/core/util/log"
import { registerDisposer } from "@/effect/instance-registry"
import type { BackgroundShellExit } from "@/tool/tool"
import { ShellCompletion } from "./receipts"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export const LIST = "redspace-jobs"
export const STOP = "redspace-stop"

type Owner = { directory: string; sessionID: string }
type Child = {
  pid: number
  alive: () => boolean
  exited: Promise<BackgroundShellExit>
  shell?: WindowsShell.Identity
  tree?: { alive(): boolean; close(): void }
}
type Job = Owner & {
  taskOwner?: symbol
  dir: string
  keep: boolean
  description?: string
  ready: Promise<Child>
  child?: Child
  completion?: ShellCompletion
  stopping?: Promise<string>
  stopped?: boolean
  watch?: ReturnType<typeof setInterval>
}

const log = Log.create({ service: "shell-jobs" })
// Capabilities are live host references. Never rebuild a kill target from a
// model-provided PID, a log directory, or a previous host's metadata.
const jobs = new Map<string, Job>()
let unbind: (() => void) | undefined

function owned(job: Job, owner: Owner) {
  return job.sessionID === owner.sessionID && job.directory === owner.directory
}

function group(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal)
    return true
  } catch (e) {
    if (signal === 0) return false
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e
    return false
  }
}

// Only signal a surviving POSIX group while its original leader PID is
// vacant. Once it belongs to a new process, the old group is gone.
function remains(child: Child) {
  if (child.tree) return child.tree.alive()
  if (process.platform === "win32") return false
  try {
    process.kill(child.pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" && group(child.pid, 0)
  }
}

function exit() {
  for (const job of jobs.values()) {
    const child = job.child
    if (job.keep || !child) continue
    try {
      if (child.tree) child.tree.close()
      else if (process.platform === "win32") {
        if (child.alive()) WindowsShell.stopSync(child.pid, child.shell, child.alive)
      } else if (child.alive() || remains(child)) group(child.pid, "SIGKILL")
    } catch {
      // An exit hook cannot wait for logging or prevent other jobs from stopping.
    }
  }
}

function release(job: Job) {
  if (jobs.get(job.dir) !== job) return
  jobs.delete(job.dir)
  clearInterval(job.watch)
  job.child?.tree?.close()
  if (job.keep || Array.from(jobs.values()).some((entry) => !entry.keep)) return
  process.off("exit", exit)
  unbind?.()
  unbind = undefined
}

function rootExited(job: Job, child: Child) {
  if (job.keep || !remains(child)) return release(job)
  // A command such as "server &" can finish before its children. Preserve
  // the shell's existing completion receipt while the group remains owned.
  job.watch = setInterval(() => {
    if (!remains(child)) release(job)
  }, 1000)
  job.watch.unref()
}

export async function start(
  input: Owner & { dir: string; keep: boolean; description?: string; taskOwner?: symbol },
  launch: (managed: boolean) => Promise<Child>,
) {
  if (jobs.has(input.dir)) throw new Error("Background directory already in use")
  // Register before the first await. A concurrent close must also see a job
  // that is still loading the Windows native bindings.
  const description = input.description?.slice(0, 48).replace(/[\p{Cc}\p{Cf}]/gu, " ")
  const job: Job = { ...input, description, ready: Promise.resolve().then(() => launch(!input.keep)) }
  jobs.set(job.dir, job)
  if (!job.keep && !unbind) {
    process.on("exit", exit)
    unbind = registerDisposer((directory) => drain((entry) => entry.directory === directory))
  }
  try {
    const child = await job.ready
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.pid === process.pid)
      throw new Error("Invalid background process ID")
    job.child = child
    void child.exited.then(
      (code) => (code == null ? release(job) : rootExited(job, child)),
      () => release(job),
    )
    // The OS exit can precede the stop acknowledgement. Only observers wait for
    // that acknowledgement; terminate itself must await the raw child exit.
    async function receipt() {
      const exit = await child.exited
      if (job.stopping) await job.stopping.catch(() => {})
      return { exit, stopped: job.stopped === true }
    }
    const result = receipt().catch(() => ({ exit: null, stopped: false }))
    job.completion = new ShellCompletion(result)
    return { ...child, receipt: () => result, completion: job.completion }
  } catch (error) {
    release(job)
    throw error
  }
}

export function completion(owner: Owner, dir: string) {
  const job = jobs.get(dir)
  if (job && owned(job, owner)) return job.completion
}

export function list(owner: Owner) {
  const entries = Array.from(jobs.values()).filter((job) => owned(job, owner))
  if (!entries.length) return "No active shell jobs for this session on this host."
  const lines = entries.slice(0, 32).map((job) => {
    const state = job.stopping ? "stopping" : job.watch ? "descendants" : job.child ? "running" : "starting"
    const target = job.watch ? "root-exited" : "pid=" + (job.child?.pid ?? "?")
    return [path.basename(job.dir), state, target, "keep_alive_on_exit=" + job.keep, job.description]
      .join(" ")
      .trimEnd()
  })
  if (entries.length > lines.length) lines.push("Additional jobs: " + (entries.length - lines.length))
  return ["Active jobs in " + path.relative(owner.directory, path.dirname(entries[0]!.dir)), ...lines].join("\n")
}

async function terminate(job: Job) {
  const child = await job.ready
  const finished = !child.alive()
  if (jobs.get(job.dir) !== job || (finished && !remains(child)))
    return "The shell already exited. Poll its log for the result."
  if (child.tree) {
    child.tree.close()
  } else if (process.platform === "win32") {
    await WindowsShell.stop(child.pid, child.shell, child.alive)
  } else if (group(child.pid, "SIGTERM")) {
    await delay(300)
    if (child.alive() || remains(child)) group(child.pid, "SIGKILL")
  }
  if (finished) {
    release(job)
    return "Stop requested for remaining processes. Original shell status preserved."
  }
  const timer = new AbortController()
  const result = await Promise.race([child.exited, delay(750, undefined, { signal: timer.signal })]).finally(() =>
    timer.abort(),
  )
  if (result == null) throw new Error("Shell exit not confirmed. Poll the job before retrying.")
  job.stopped = true
  release(job)
  return "Shell exit observed: " + result + ". Poll the job for its output."
}

function requestStop(job: Job) {
  return (job.stopping ??= terminate(job).finally(() => {
    job.stopping = undefined
  }))
}

export function stop(owner: Owner, dir: string) {
  const job = jobs.get(dir)
  if (!job || !owned(job, owner))
    throw new Error("No active job in this session and directory. Use redspace-jobs or poll the original log.")
  return requestStop(job)
}

async function drain(matches: (job: Job) => boolean) {
  const targets = Array.from(jobs.values()).filter((job) => !job.keep && matches(job))
  await Promise.all(
    targets.map((job) =>
      requestStop(job).catch((error) => log.warn("background.stop.failed", { pid: job.child?.pid, error })),
    ),
  )
}

export function endSession(sessionID: string) {
  return drain((entry) => entry.sessionID === sessionID)
}

export function endTask(owner: symbol) {
  return drain((entry) => entry.taskOwner === owner)
}

export * as ShellJobs from "./jobs"
