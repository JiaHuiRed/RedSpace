import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

// Keep the real startup and handle cleanup control flow. Only Win32 calls
// and descriptors are simulated, as in test/util/windows-job-runner.test.ts.
const source = new Bun.Transpiler({ loader: "ts" }).transformSync(
  readFileSync(new URL("../../src/tool/shell/background.ts", import.meta.url), "utf8")
    .replace(/^import .*\n/gm, "")
    .replace('await import("bun:ffi")', "ffi")
    .replace("export async function spawnWindowsBackground", "async function spawnWindowsBackground"),
)

for (const mode of ["keep", "managed", "assign failure", "resume failure"]) {
  test(`Windows background launch: ${mode}`, async () => {
    const calls: string[] = []
    let flags = 0
    const symbols = {
      uv_get_osfhandle: (fd: number) => 1000 + fd,
      SetHandleInformation: () => 1,
      InitializeProcThreadAttributeList: () => 1,
      DeleteProcThreadAttributeList: () => {},
      UpdateProcThreadAttribute: () => 1,
      CreateJobObjectW: () => {
        calls.push("job")
        return 100
      },
      SetInformationJobObject: (_job: number, _kind: number, info: Buffer) =>
        info.readUInt32LE(16) === 0x2000 ? 1 : 0,
      CreateProcessW: (...args: unknown[]) => {
        calls.push("spawn")
        flags = args[5] as number
        const info = args[9] as Buffer
        info.writeBigUInt64LE(200n, 0)
        info.writeBigUInt64LE(201n, 8)
        info.writeUInt32LE(202, 16)
        return 1
      },
      AssignProcessToJobObject: () => {
        calls.push("assign")
        return mode === "assign failure" ? 0 : 1
      },
      ResumeThread: () => {
        calls.push("resume")
        return mode === "resume failure" ? 0xffffffff : 1
      },
      GetLastError: () => 5,
      TerminateProcess: () => calls.push("terminate"),
      CloseHandle: (handle: number) => calls.push("close " + handle),
    }
    let fd = 0
    const context = {
      Buffer,
      process,
      os: { devNull: "nul" },
      openSync: () => ++fd,
      closeSync: () => {},
      setInterval: () => ({ unref() {} }),
      ffi: { dlopen: () => ({ symbols }), ptr: () => 999 },
      windowsCommand: () => ({ executable: "shell.exe", commandLine: "shell.exe" }),
      input: { managed: mode !== "keep", env: {}, cwd: "C:\\work" },
    }
    const launched = runInNewContext(source + "\nspawnWindowsBackground(input)", context)
    if (mode.endsWith("failure")) {
      await expect(launched).rejects.toThrow("failed (5)")
      expect(calls.slice(-4)).toEqual(["close 201", "terminate", "close 200", "close 100"])
      if (mode === "assign failure") expect(calls).not.toContain("resume")
    } else {
      const child = await launched
      expect(child.pid).toBe(202)
      child.tree?.close()
      child.tree?.close()
      expect(calls).toEqual(
        mode === "keep" ? ["spawn", "close 201"] : ["job", "spawn", "assign", "resume", "close 201", "close 100"],
      )
    }
    expect(flags & 4).toBe(mode === "keep" ? 0 : 4)
    expect(flags & 0x08000000).toBe(0x08000000)
  })
}
