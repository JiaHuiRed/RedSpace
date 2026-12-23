import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WindowsShell } from "../../src/windows-shell"

const shell = { file: "C:\\Program Files\\Git\\bin\\bash.exe", id: "test-unique", since: 12345678 }
const pid = process.pid + 100
const failed = { ok: false, output: "" }

describe("Windows shell cleanup", () => {
  test("only an MSYS installation gets a unique, reserved marker", () => {
    const library = (file: string) => file === "C:\\Program Files\\Git\\usr\\bin\\msys-2.0.dll"
    expect(WindowsShell.isMsys(shell.file, library)).toBe(true)
    expect(WindowsShell.isMsys("C:\\Program Files\\Git\\usr\\bin\\sh.exe", library)).toBe(true)
    expect(WindowsShell.isMsys(shell.file, () => false)).toBe(false)
    for (const file of ["bash", "C:\\Windows\\System32\\bash.exe", "C:\\Windows\\cmd.exe", "C:\\pwsh.exe"]) {
      expect(WindowsShell.isMsys(file, () => true)).toBe(false)
    }
    expect(WindowsShell.environment(shell, { redcode_shell_id: "spoof", PATH: "keep" })).toEqual({
      REDCODE_SHELL_ID: shell.id,
      PATH: "keep",
    })
  })

  test("limits orphan candidates to the tagged tree, excluding the host and unrelated parents", () => {
    const output = [
      "msys:" + (pid + 1),
      "msys:" + process.pid,
      "msys:1",
      "msys:999999999999",
      "SUCCESS: The process with PID " + (pid + 2) + " (child process of PID 42) has been terminated.",
      "unrelated diagnostics 9000",
    ].join("\r\n")
    expect(WindowsShell.parents(output, pid)).toEqual([pid, pid + 1, pid + 2])
    for (const invalid of [0, 1, -1, process.pid, NaN, 2.5]) {
      expect(() => WindowsShell.plan(invalid, shell, () => true).next()).toThrow()
    }
  })

  test("preserves a partial scan, falls back only for a live root and bounds each phase", () => {
    const steps = WindowsShell.plan(pid, shell, () => true)
    const scan = steps.next().value!
    expect(scan.file).toBe(shell.file)
    expect(scan.env).toMatchObject({ BASH_ENV: "", MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" })
    expect(scan.args).toContain("REDCODE_SHELL_ID=test-unique")
    const fallback = steps.next({ ...failed, output: "msys:" + (pid + 1) }).value!
    expect(fallback.args).toEqual(["/T", "/F", "/PID", String(pid)])
    const sweep = steps.next(failed).value!
    expect(sweep.args.at(-1)).toContain("@(" + pid + "," + (pid + 1) + ")")
    expect(sweep.args.at(-1)).toContain("12345678")
    expect(sweep.args.at(-1)).toContain("$live -notcontains $_.ParentProcessId")
    expect(scan.timeout + fallback.timeout + sweep.timeout).toBeLessThan(5000)
    expect(steps.next(failed).done).toBe(true)

    const exited = WindowsShell.plan(pid, shell, () => false)
    exited.next()
    expect(exited.next(failed).value!.file).toEndWith("powershell.exe")
    const plain = WindowsShell.plan(pid, undefined, () => true)
    expect(plain.next().value!.file).toEndWith("taskkill.exe")
    expect(plain.next(failed).done).toBe(true)
  })

  // The simulated proc tree needs Bash 4 arrays. macOS still ships Bash 3.
  const canSimulate =
    process.platform !== "win32" &&
    spawnSync("bash", ["--noprofile", "--norc", "-c", "(( BASH_VERSINFO[0] >= 4 ))"], { timeout: 2000 }).status === 0
  test.skipIf(!canSimulate)("stops parents first and skips the sibling in a synthetic MSYS tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-tree-"))
    try {
      const scan = WindowsShell.plan(pid, shell, () => true).next().value!
      // Use a private proc directory and record signals without touching any OS process.
      const fixture = `
set -e
mkdir proc
# The real helper's PID can itself be 20, 21 or 22 in a fresh PID namespace.
base=$$
for offset in 20 21 22 30; do
  n=$((base+offset))
  mkdir "proc/$n"
  echo "$((100+offset))" > "proc/$n/winpid"
  echo "$((n-1))" > "proc/$n/ppid"
  printf 'OTHER=1\\0%s\\0' "$1" > "proc/$n/environ"
done
printf '%s-other\\0' "$1" > "proc/$((base+30))/environ"
kill() {
  [[ $1 = -KILL ]] || return 1
  shift
  for n; do
    echo "signal $((n-base))"
    rm -r -- "proc/$n"
  done
}
record() { echo "tree $*"; }
set +e
`
      const cmd = scan.args[scan.args.indexOf("-c") + 1].replaceAll("/proc/", "proc/")
      const result = spawnSync("bash", ["-c", fixture + cmd, "test", "REDCODE_SHELL_ID=test-unique", "record", "999"], {
        cwd: dir,
        timeout: 3000,
        encoding: "utf8",
      })
      expect(result.stderr).toBe("")
      expect(result.status).toBe(0)
      expect(result.stdout.split("\n").filter((line) => /^(signal|tree)/.test(line))).toEqual([
        "signal 20",
        "signal 21",
        "tree /T /F /PID 122",
        "signal 22",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
