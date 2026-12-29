import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { ShellJobs } from "@/shell/jobs"
import { launch } from "@/tool/shell/launch"
import { disposeInstance } from "@/effect/instance-registry"
import { tmpdir } from "../fixture/fixture"

const probe = `
  import { existsSync, writeFileSync } from "node:fs"
  writeFileSync("ready", String(process.pid))
  for (let i = 0; i < 1000; ++i) {
    if (existsSync("release")) {
      writeFileSync("done", "")
      break
    }
    await Bun.sleep(10)
  }
`

async function waitFor(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check() && Date.now() < end) await Bun.sleep(10)
  expect(check()).toBe(true)
}

function waitForExit(pid: number) {
  return waitFor(() => {
    try {
      process.kill(pid, 0)
      // A container's PID 1 may leave a dead orphan waiting to be reaped.
      return process.platform === "linux" && readFileSync("/proc/" + pid + "/stat", "utf8").includes(") Z ")
    } catch (error) {
      return ["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")
    }
  })
}

test("host exit stops a managed job and lets a detached sibling finish", async () => {
  await using workspace = await tmpdir()
  const host = `
    import { ShellJobs } from "./src/shell/jobs"
    import { launch } from "./src/tool/shell/launch"
    import { mkdirSync, existsSync } from "node:fs"
    import path from "node:path"
    const directory = process.argv[1]
    for (const keep of [false, true]) {
      const dir = path.join(directory, keep ? "kept" : "managed")
      mkdirSync(dir)
      await ShellJobs.start({ sessionID: "test", directory, dir, keep }, (managed) => launch({
        managed, file: process.execPath, args: ["-e", ${JSON.stringify(probe)}], cwd: dir, env: process.env,
        logPath: path.join(dir, "job.log"), statusPath: path.join(dir, "status.txt"),
      }))
      while (!existsSync(path.join(dir, "ready"))) await Bun.sleep(10)
    }
    process.exit(0)
  `
  const result = spawnSync(process.execPath, ["-e", host, workspace.path], {
    cwd: path.resolve(import.meta.dir, "../.."),
    timeout: 15_000,
    encoding: "utf8",
  })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  for (const name of ["managed", "kept"]) writeFileSync(path.join(workspace.path, name, "release"), "")
  await waitFor(() => existsSync(path.join(workspace.path, "kept", "done")))
  const managed = Number(readFileSync(path.join(workspace.path, "managed", "ready"), "utf8"))
  await waitForExit(managed)
  expect(existsSync(path.join(workspace.path, "managed", "done"))).toBe(false)
}, 25_000)

test("workspace disposal during spawn joins concurrent stop requests without touching another workspace", async () => {
  await using workspace = await tmpdir()
  const directory = workspace.path
  const owner = { directory, sessionID: "session" }
  const dir = path.join(directory, "background-test")
  const gate = Promise.withResolvers<void>()
  const started = ShellJobs.start({ ...owner, dir, keep: false }, async (managed) => {
    await gate.promise
    return launch({
      managed,
      file: process.execPath,
      args: ["-e", probe],
      cwd: directory,
      env: process.env,
      logPath: path.join(directory, "output.log"),
      statusPath: path.join(directory, "status.txt"),
    })
  })
  await disposeInstance(directory + "-other")
  expect(ShellJobs.list(owner)).toContain("starting")
  expect(ShellJobs.list({ ...owner, directory: directory + "-other" })).not.toContain("background-test")
  const closed = disposeInstance(directory)
  const first = ShellJobs.stop(owner, dir)
  const second = ShellJobs.stop(owner, dir)
  expect(second).toBe(first)
  gate.resolve()
  const child = await started
  const receipt = child.receipt()
  await Promise.all([closed, first])
  expect(child.alive()).toBe(false)
  expect(await receipt).toEqual({ exit: await child.exited, stopped: true })
  expect(ShellJobs.list(owner)).toContain("No active")
}, 15_000)

test("a failed launch releases the registry and exit hook", async () => {
  const before = process.listenerCount("exit")
  const owner = { directory: "dir", sessionID: "session" }
  await expect(
    ShellJobs.start({ ...owner, dir: "failed", keep: false }, async () => {
      throw new Error("spawn failed")
    }),
  ).rejects.toThrow("spawn failed")
  expect(ShellJobs.list(owner)).toContain("No active")
  expect(process.listenerCount("exit")).toBe(before)
})

test("task cancellation stops only that generation's managed shell", async () => {
  await using workspace = await tmpdir()
  const directory = workspace.path
  const owner = { directory, sessionID: "reused" }
  const previous = Symbol()
  const current = Symbol()
  const start = (name: string, taskOwner: symbol, keep: boolean) =>
    ShellJobs.start({ ...owner, dir: path.join(directory, name), taskOwner, keep }, (managed) =>
      launch({
        managed,
        file: process.execPath,
        args: ["-e", probe],
        cwd: directory,
        env: process.env,
        logPath: path.join(directory, name + ".log"),
        statusPath: path.join(directory, name + ".txt"),
      }),
    )
  const old = await start("old", previous, false)
  const service = await start("service", previous, true)
  const replacement = await start("replacement", current, false)
  try {
    await ShellJobs.endTask(previous)
    expect(old.alive()).toBe(false)
    expect(service.alive()).toBe(true)
    expect(replacement.alive()).toBe(true)
  } finally {
    writeFileSync(path.join(directory, "release"), "")
    await Promise.all([old.exited, service.exited, replacement.exited])
  }
})

test("a managed child outliving its shell is stopped without overwriting the shell receipt", async () => {
  await using workspace = await tmpdir()
  const directory = workspace.path
  const owner = { directory, sessionID: "leftovers" }
  const statusPath = path.join(directory, "status.txt")
  const ready = path.join(directory, "ready")
  const child = await ShellJobs.start({ ...owner, dir: directory, keep: false }, (managed) =>
    launch({
      managed,
      file: process.execPath,
      args: [
        "-e",
        `
      import { spawn } from "node:child_process"
      // Bun on Windows can stop non-detached children as it exits. The
      // probe must outlive Bun but stay in the managed Windows Job Object.
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(probe)}], {
        stdio: "ignore", detached: process.platform === "win32", windowsHide: true,
      })
      child.unref()
      process.exit(7)
    `,
      ],
      cwd: directory,
      env: process.env,
      logPath: path.join(directory, "job.log"),
      statusPath,
    }),
  )
  try {
    expect(await child.exited).toBe(7)
    await waitFor(() => existsSync(ready))
    expect(ShellJobs.list(owner)).toContain("descendants")
    await ShellJobs.endSession(owner.sessionID)
    await waitForExit(Number(readFileSync(ready, "utf8")))
    expect(await child.receipt()).toEqual({ exit: 7, stopped: false })
    expect(ShellJobs.list(owner)).toContain("No active")
    expect(readFileSync(statusPath, "utf8").trim()).toBe("exit 7")
  } finally {
    await ShellJobs.endSession(owner.sessionID)
  }
}, 15_000)
