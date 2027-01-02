import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import type * as Scope from "effect/Scope"
import { getEventListeners } from "node:events"
import { readFileSync } from "node:fs"
import os from "os"
import path from "path"
import fs from "fs/promises"
import { Config } from "@/config/config"
import { Shell } from "../../src/shell/shell"
import { ShellTool } from "../../src/tool/shell"
import { ShellJobs } from "@/shell/jobs"
import { CurrentShellReceipts, ShellCompletion, ShellReceipts } from "@/shell/receipts"
import { placeNotices } from "@/session/request-notices"
import { Session } from "@/session/session"
import { Filesystem } from "@/util/filesystem"
import { TestInstance, provideInstance, tmpdirScoped } from "../fixture/fixture"
import { Permission } from "../../src/permission"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { SessionID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Plugin } from "../../src/plugin"
import { testEffect, pollWithTimeout } from "../lib/effect"
import { Tool } from "@/tool/tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { IsolationBoundaryRef } from "@/effect/instance-ref"
import { toolContext } from "../fixture/tool-context"

const shellLayer = Layer.mergeAll(
  CrossSpawnSpawner.defaultLayer,
  AppFileSystem.defaultLayer,
  Plugin.defaultLayer,
  Truncate.defaultLayer,
  Config.defaultLayer,
  Agent.defaultLayer,
  RuntimeFlags.defaultLayer,
)
const it = testEffect(shellLayer)
type ShellTestServices =
  (typeof shellLayer extends Layer.Layer<infer ROut, infer _E, infer _RIn> ? ROut : never) | Scope.Scope

const initShell = Effect.fn("ShellToolTest.init")(function* () {
  const info = yield* ShellTool
  return yield* info.init()
})

const run = Effect.fn("ShellToolTest.run")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const bash = yield* initShell()
  return yield* bash.execute(args, next)
})

const runIn = <A, E, R>(directory: string, self: Effect.Effect<A, E, R>) => self.pipe(provideInstance(directory))

const fail = Effect.fn("ShellToolTest.fail")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const exit = yield* run(args, next).pipe(Effect.exit)
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause)
    return err instanceof Error ? err : new Error(String(err))
  }
  throw new Error(`expected command to fail: ${args.command}`)
})

const ctx = toolContext({ callID: "" })

Shell.acceptable.reset()
const quote = (text: string) => `"${text}"`
const squote = (text: string) => `'${text}'`
const projectRoot = path.join(__dirname, "../..")
const bin = quote(process.execPath.replaceAll("\\", "/"))
const bash = (() => {
  const shell = Shell.acceptable()
  if (Shell.name(shell) === "bash") return shell
  return Shell.gitbash()
})()
const shells = (() => {
  if (process.platform !== "win32") {
    const shell = Shell.acceptable()
    return [{ label: Shell.name(shell), shell }]
  }

  const pwsh = Bun.which("pwsh")
  const list = [bash, pwsh, pwsh && Bun.which("powershell"), process.env.COMSPEC || Bun.which("cmd.exe")]
    .filter((shell): shell is string => Boolean(shell))
    .map((shell) => ({ label: Shell.name(shell), shell }))

  return list.filter(
    (item, i) => list.findIndex((other) => other.shell.toLowerCase() === item.shell.toLowerCase()) === i,
  )
})()
const PS = new Set(["pwsh", "powershell"])
const ps = shells.filter((item) => PS.has(item.label))
const cmdShell = shells.find((item) => item.label === "cmd")

const sh = () => Shell.name(Shell.acceptable())
const evalarg = (text: string) => (sh() === "cmd" ? quote(text) : squote(text))

const fill = (mode: "lines" | "bytes", n: number) => {
  const code =
    mode === "lines"
      ? "console.log(Array.from({length:Number(Bun.argv[1])},(_,i)=>i+1).join(String.fromCharCode(10)))"
      : "process.stdout.write(String.fromCharCode(97).repeat(Number(Bun.argv[1])))"
  const text = `${bin} -e ${evalarg(code)} ${n}`
  if (PS.has(sh())) return `& ${text}`
  return text
}
const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

const forms = (dir: string, shell: string) => {
  const full = Filesystem.normalizePath(dir)
  const slash = full.replaceAll("\\", "/")
  // Git Bash 的 / 是 MSYS 根目录；要指向同一个 Windows 目录需保留 /c 等盘符。
  const root = slash.replace(/^([A-Za-z]):/, Shell.posix(shell) ? "/$1" : "")
  return Array.from(new Set([full, slash, root, root.toLowerCase()]))
}

const withShell = <A, E, R>(item: { label: string; shell: string }, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = item.shell
      Shell.acceptable.reset()
      Shell.preferred.reset()
      return prev
    }),
    () => self,
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.acceptable.reset()
        Shell.preferred.reset()
      }),
  )

function forShells(targets: typeof shells) {
  return (
    name: string,
    body: (
      item: (typeof shells)[number],
    ) => Generator<Effect.Effect<unknown, unknown, ShellTestServices | TestInstance>, void, never>,
    options?: { git: boolean } | number,
  ) => {
    for (const item of targets) {
      const scenario = Effect.gen(() => body(item))
      it.instance(`${name} [${item.label}]`, () => withShell(item, scenario), options)
    }
  }
}

const each = forShells(shells)
const powerShell = forShells(ps)
type PermissionRequest = Parameters<Tool.Context["ask"]>[0]
const capture = (requests: PermissionRequest[], stop?: Error): Tool.Context => ({
  ...ctx,
  ask: (request) =>
    Effect.sync(() => {
      requests.push(request)
      if (stop) throw stop
    }),
})

// Stop at the first prompt. A parser failure or a command failing after launch cannot substitute for authorization.
const inspect = Effect.fn("ShellToolTest.inspect")(function* (
  command: string,
  { agent = ctx.agent, ...options }: { agent?: string; workdir?: string; timeout?: number } = {},
) {
  const stop = new Error("inspection only")
  const requests: PermissionRequest[] = []
  const error = yield* fail(
    { command, description: "Inspect permissions", ...options },
    { ...capture(requests, stop), agent },
  )
  if (error !== stop || !requests[0]) throw new Error(`Expected a permission request for ${command}`, { cause: error })
  return requests[0]
})

// Only benign commands run to completion when we need to inspect multiple prompts or the absence of a prompt.
const permissions = Effect.fn("ShellToolTest.permissions")(function* (command: string) {
  const requests: PermissionRequest[] = []
  yield* run({ command, description: "Collect permissions" }, capture(requests))
  return requests
})

const blockedBeforePrompt = Effect.fn("ShellToolTest.blockedBeforePrompt")(function* (command: string, reason: string) {
  const requests: PermissionRequest[] = []
  const error = yield* fail(
    { command, description: "Check command guard", timeout: 500 },
    capture(requests, new Error("unexpected prompt")),
  )
  expect(requests).toHaveLength(0)
  expect(error.message).toContain(reason)
})

const exploreContext = Effect.fn("ShellToolTest.exploreContext")(function* () {
  const agent = yield* (yield* Agent.Service).get("explore")
  if (!agent) throw new Error("Explore agent not found")
  return {
    ...ctx,
    agent: "explore",
    ask: (request: PermissionRequest) =>
      Effect.sync(() => {
        if (
          request.patterns.some(
            (pattern) => Permission.evaluate(request.permission, pattern, agent.permission).action !== "allow",
          )
        )
          throw new Error(`Explore permission denied: ${request.permission}`)
      }),
  }
})

const mustTruncate = (result: {
  metadata: { truncated?: boolean; exit?: number | null } & Record<string, unknown>
  output: string
}) => {
  if (!result.metadata.truncated)
    throw new Error(
      [`shell: ${process.env.SHELL || ""}`, `exit: ${String(result.metadata.exit)}`, "output:", result.output].join(
        "\n",
      ),
    )
  const file = result.metadata.outputPath
  if (typeof file !== "string" || !file) throw new Error("missing shell output file")
  expect(result.output).toContain("...output truncated...")
  expect(result.output).toContain(`Full output saved to: ${file}`)
  return file
}

describe("tool.shell", () => {
  const explore = forShells(shells.filter((item) => item.label !== "cmd"))

  explore(
    "explore scoped Git queries use literal paths",
    function* () {
      const tmp = (yield* TestInstance).directory
      const directory = path.join(tmp, "仓库 space")
      yield* Effect.promise(() => fs.mkdir(directory))
      const context = yield* exploreContext()
      const repo = quote(directory.replaceAll("\\", "/"))
      for (const command of [
        `git -C ${repo} rev-parse --show-toplevel`,
        `git -C ${repo} rev-parse HEAD`,
        `git -C ${repo} rev-list --count HEAD`,
        `git -C ${repo} rev-list --count --all`,
        "git rev-list --count HEAD",
        "git rev-list --count --all",
      ]) {
        const result = yield* run({ command, description: "Inspect Git identity or count" }, context)
        expect(result.metadata.exit).toBe(0)
        expect(result.output.trim()).not.toBe("")
        if (command.includes("--count")) expect(result.output.trim()).toBe("1")
      }
      for (const command of [
        "git log --oneline -1",
        "git show --stat HEAD",
        "git diff HEAD~0 HEAD",
        "git branch -a",
        "git ls-files --stage",
        // 261024 Red -C 并入同一条只读清单：跨工程派发的自然查询（RedMon 实证 3 连拒）
        `git -C ${repo} log --oneline -20`,
        `git -C ${repo} log --oneline -1`,
        `git -C ${repo} diff HEAD~0 HEAD`,
        `git -C ${repo} show --stat HEAD`,
        `git -C ${repo} rev-parse HEAD --git-dir`,
        // 261025 Red status 放行（写 .git/index stat cache 属 git 内部缓存，裁定接受）
        "git status --short",
        `git -C ${repo} status --short`,
        `git -C ${repo} status`,
      ]) {
        expect((yield* run({ command, description: "Preserve existing Git queries" }, context)).metadata.exit).toBe(0)
      }
    },
    { git: true },
  )

  explore(
    "explore rejects Git writes and shell composition",
    function* () {
      const tmp = (yield* TestInstance).directory
      const context = yield* exploreContext()
      const repo = quote(tmp.replaceAll("\\", "/"))
      for (const command of [
        "git log --output=forbidden.txt",
        "git diff --output forbidden.txt",
        "git diff --out=forbidden.txt",
        "git show --out=forbidden.txt",
        "git log > forbidden.txt",
        "git rev-parse HEAD > forbidden.txt",
        "git log --oneline; git show HEAD",
        "git log --oneline && git show HEAD",
        "git log --oneline | git show HEAD",
        "git log $(git rev-parse HEAD)",
        "git log `git rev-parse HEAD`",
        `git -C ${repo} -c alias.inspect=status rev-parse HEAD`,
        `git -C ${repo} --work-tree=. rev-parse HEAD`,
        `git -C ${repo} -C . rev-parse HEAD`,
        `git -C ${repo} rev-list --count HEAD --all`,
        // 261025 Red --no-index 让 diff 读仓库外任意文件对，越 external_directory 边界
        `git -C ${repo} diff --no-index`,
        `git -C ${repo} log --oneline -20 > forbidden.txt`,
        `git -C ${repo} rev-list --count HEAD --output=forbidden.txt`,
        `git -C ${repo} branch --delete forbidden`,
        `git -C ${repo} config core.pager forbidden`,
        `git -C ${repo} commit -m forbidden`,
        `git -C ${repo} push`,
        `git -C "$(git rev-parse --show-toplevel)" rev-parse HEAD`,
        "git -C * rev-parse HEAD",
        "git -C --git-dir rev-parse HEAD",
        ...(process.platform === "win32" ? ['git -C "C:relative" rev-parse HEAD', 'git -C "C:" rev-parse HEAD'] : []),
        "git rev-list --count HEAD --output forbidden.txt",
        "git diff --ext-diff",
        "git diff --textconv",
        "git branch forbidden",
        "git branch -Dforbidden",
        "echo forbidden",
      ]) {
        const error = yield* fail({ command, description: "Reject unsafe Explore command" }, context)
        expect(error.message).toContain("Explore")
      }
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp, "forbidden.txt")).exists())).toBe(false)
    },
    { git: true },
  )

  explore("explore checks the real Git directory before execution", function* () {
    const tmp = (yield* TestInstance).directory
    const outside = yield* tmpdirScoped({ git: true })
    const linked = path.join(tmp, "linked repo")
    yield* Effect.promise(() => fs.symlink(outside, linked, process.platform === "win32" ? "junction" : "dir"))
    for (const directory of [outside, linked]) {
      const command = `git -C ${quote(directory.replaceAll("\\", "/"))} rev-parse HEAD`
      const request = yield* inspect(command, { agent: "explore" })
      expect(request.permission).toBe("external_directory")
      expect(request.patterns).toContain(glob(path.join(outside, "*")))
    }
  })

  if (cmdShell) {
    const cmd = forShells([cmdShell])
    cmd(
      "explore rejects cmd rather than applying Bash parsing semantics",
      function* () {
        const error = yield* fail(
          { command: "git rev-parse HEAD", description: "Reject unsupported Explore shell" },
          yield* exploreContext(),
        )
        expect(error.message).toContain("require bash or PowerShell")
      },
      { git: true },
    )
  }

  each("basic", function* () {
    const result = yield* run({ command: "echo test", description: "Echo test message" })
    expect(result.metadata.exit).toBe(0)
    expect(result.metadata.output).toContain("test")
  })

  it.instance(
    "falls back from terminal-only configured shell",
    function* () {
      const bash = yield* initShell()
      const fallback = Shell.name(Shell.acceptable("fish"))
      expect(fallback).not.toBe("fish")
      expect(bash.description).toContain(fallback)

      const result = yield* bash.execute({ command: "echo fallback", description: "Echo fallback text" }, ctx)
      expect(result.metadata.exit).toBe(0)
      expect(result.output).toContain("fallback")
    },
    { config: { shell: "fish" } },
  )
})

describe("tool.shell permissions", () => {
  for (const [title, command, patterns] of [
    ["asks for bash permission with correct pattern", "echo hello", ["echo hello"]],
    ["asks for bash permission with multiple commands", "echo foo && echo bar", ["echo foo", "echo bar"]],
  ] as const) {
    each(title, function* () {
      const requests = yield* permissions(command)
      expect(requests).toHaveLength(1)
      expect(requests[0].permission).toBe("bash")
      for (const pattern of patterns) expect(requests[0].patterns).toContain(pattern)
    })
  }

  powerShell("parses PowerShell conditionals for permission prompts", function* () {
    const request = yield* inspect("Write-Host foo; if ($?) { Write-Host bar }")
    expect(request.permission).toBe("bash")
    expect(request.patterns).toContain("Write-Host foo")
    expect(request.patterns).toContain("Write-Host bar")
    expect(request.always).toContain("Write-Host *")
  })

  each("redline: check commands, not examples or search terms", function* () {
    for (const command of [
      "git reset --hard HEAD",
      "git -C . clean -fd",
      "git checkout -- src/main.ts",
      "git push --force origin topic",
      "git branch -D topic",
      "git stash drop",
      "git add -A",
      "git add .",
      "git add --all",
      "git commit -an",
      "git -c core.hooksPath=tmp commit",
      "git commit -m message --no-verify",
      "git.exe push -f origin topic",
      "taskkill.exe /IM sample.exe /F",
      "killall sample",
      "rm -rf build",
      "Remove-Item build -Force -Recurse",
      'sqlite3 sample.db "ALTER TABLE example ADD COLUMN value"',
      'sqlite3 sample.db "DELETE FROM examples"',
      'psql -c "TRUNCATE examples"',
      'sqlite3 sample.db "DROP TABLE example"',
      'sh -c "git stash clear"',
      "git status; git add .",
      "git add -- .",
      "cmd.exe /c git stash drop",
      'pwsh -Command "git clean -fd"',
    ]) {
      const request = yield* inspect(command)
      expect({ command, redline: request.metadata.redline }).toEqual({ command, redline: true })
      expect(request.always).toEqual([])
    }
    for (const command of [
      "git status",
      "git add src/main.ts",
      "git push origin topic",
      "git commit -mn",
      "git branch -d merged",
      "taskkill /PID 1234 /F",
      'sqlite3 sample.db "DELETE FROM examples WHERE id=1"',
      'rg "git stash drop"',
      'git log --grep="rm -rf build"',
      'echo "Set-Content 中文 > example"',
      'python -c "print(123)"',
      'git commit -m "提到 git add . 和 echo > out"',
      'git log --grep="--no-verify"',
      'git commit -m "--no-verify"',
      'echo "git add ."',
    ]) {
      expect({ command, guarded: !!(yield* inspect(command)).metadata.redline }).toEqual({ command, guarded: false })
    }
  })

  powerShell("redline: encoded pipelines and .NET writes", function* () {
    for (const command of [
      '"中文" | Out-File log.txt',
      '[System.IO.File]::WriteAllText("out.txt", "中文")',
      "echo 中文 > out.txt",
    ]) {
      yield* blockedBeforePrompt(command, "UTF-8")
    }
    for (const command of [
      '"中文" | Out-File log.txt -Encoding utf8',
      'Write-Output "[System.IO.File]::WriteAllText 中文"',
    ]) {
      yield* inspect(command)
    }
  })

  it.instance("redline: only actual unencoded writes are blocked; encoding is local to the command", function* () {
    for (const command of [
      'Set-Content log.txt "中文"',
      "echo 中文 > log.txt",
      "Set-Content a.txt x -Encoding UTF8; Add-Content b.txt 中文",
    ]) {
      yield* blockedBeforePrompt(command, "UTF-8")
    }
    for (const command of ['Set-Content log.txt "中文" -Encoding utf8', 'rg "中文 Set-Content"', "echo 中文 2>&1"]) {
      yield* inspect(command)
    }
  })

  // Only allowlisted Git subcommands skip destructive approval. Each command must reach its own prompt.
  for (const [title, permission, commands] of [
    [
      "git 只读子命令不进 destructive 门",
      "bash",
      [
        "git status",
        "git log --oneline -5",
        "git diff HEAD",
        "git rev-parse HEAD",
        "git branch",
        "git branch --show-current",
        "git fetch",
      ],
    ],
    [
      "git 写操作进 destructive 门",
      "destructive",
      [
        "git commit -m x",
        "git push",
        "git push --force",
        "git reset --hard HEAD~1",
        "git clean -fd",
        "git checkout -- .",
        "git restore .",
        "git rebase main",
        "git branch -D feature",
        "git tag v1",
        "git stash drop",
        "git -C /somewhere push",
      ],
    ],
    [
      "Windows 可执行后缀不绕过 destructive 门",
      "destructive",
      ["git.exe reset --hard HEAD~1", "taskkill.exe /F /IM python.exe"],
    ],
    // cd.exe is an external program even with no path argument.
    ["Windows 可执行后缀的 cd 不被当 builtin 豁免", "bash", ["cd.exe"]],
  ] as const) {
    each(title, function* () {
      for (const command of commands) {
        const request = yield* inspect(command)
        expect({ command, permission: request.permission }).toEqual({ command, permission })
      }
    })
  }

  if (process.platform === "win32" && bash && Bun.which("pwsh")) {
    it.instance("Windows routes scripts to UTF-8 PowerShell 7 and distinguishes commands from literal text", function* () {
      const description = "Check Windows shell routing"
      for (const command of [
        'APPDATA=tmp powershell -File smoke.ps1',
        'echo ok && "C:/Windows/System32/WindowsPowerShell/v1.0/PowerShell.EXE" -Command echo',
        `bash -c 'powershell.exe -NoProfile'`,
      ]) {
        const error = yield* fail({ shell: "bash", command, description })
        expect(error.message).toContain('shell="powershell"')
      }
      const text = yield* run({ shell: "bash", command: `echo "powershell.exe and pwsh" # powershell`, description })
      expect(text.output.trim()).toBe("powershell.exe and pwsh")
      const nested = yield* run({ shell: "bash", command: "pwsh --version", description })
      expect(nested.output).toContain('shell="powershell"')
      const file = path.join((yield* TestInstance).directory, "中文 探针.ps1")
      yield* Effect.promise(() => fs.writeFile(file, `Write-Host "日志目录"; [Console]::Error.WriteLine("中文报错")`, "utf8"))
      const direct = yield* run({ shell: "powershell", command: `& './中文 探针.ps1'`, description })
      expect(direct.metadata.shell).toBe("pwsh")
      expect(direct.metadata.exit).toBe(0)
      expect(direct.output).toContain("日志目录")
      expect(direct.output).toContain("中文报错")
    })
  }

  powerShell(
    "Get-Content 按 UTF-8 读中文文件而不是系统代码页",
    function* () {
      const tmp = (yield* TestInstance).directory
      const target = path.join(tmp, "chinese.txt")
      yield* Effect.promise(() => fs.writeFile(target, "中文测试 UTF-8 内容\n", "utf8"))
      const result = yield* run({
        command: `Get-Content '${target.replaceAll("'", "''")}'`,
        description: "Read a UTF-8 Chinese file",
      })
      expect(result.output).toContain("中文测试")
      expect(result.output).not.toContain("�")
    },
    30_000,
  )

  powerShell("uses PowerShell cmdlet prefixes for always-allow prompts", function* () {
    const request = yield* inspect("Remove-Item -Recurse tmp")
    expect(request.permission).toBe("destructive")
    expect(request.always).toContain("Remove-Item *")
    expect(request.always).not.toContain("Remove-Item -Recurse *")
  })

  const external = Effect.fn("ShellToolTest.external")(function* (
    command: string,
    directory: string,
    workdir?: string,
  ) {
    const request = yield* inspect(command, { workdir })
    const pattern = glob(path.join(directory, "*"))
    expect(request.permission).toBe("external_directory")
    expect(request.patterns).toContain(pattern)
    expect(request.always).toContain(pattern)
  })

  each("asks for external_directory permission for wildcard external paths", function* () {
    const dir = process.platform === "win32" ? process.env.WINDIR! : "/etc"
    yield* external(`cat ${dir.replaceAll("\\", "/")}/*`, dir)
  })

  if (process.platform === "win32") {
    const windows = process.env.WINDIR!
    const ini = `${windows.replaceAll("\\", "/")}/win.ini`
    const pattern = glob(path.join(windows, "*"))

    if (bash) {
      const gitBash = forShells([{ label: "bash", shell: bash }])
      gitBash("asks for nested bash command permissions", function* () {
        const outside = yield* tmpdirScoped()
        const file = path.join(outside, "outside.txt").replaceAll("\\", "/")
        yield* Effect.promise(() => Bun.write(file, "x"))
        const requests = yield* permissions(`echo $(cat "${file}")`)
        expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(
          glob(path.join(outside, "*")),
        )
        expect(requests.find((r) => r.permission === "bash")?.patterns).toContain(`cat "${file}"`)
      })

      for (const [subject, command, workdir] of [
        ["workdir", "echo ok", "/tmp"],
        ["file paths", "cat /tmp/redcode-does-not-exist", undefined],
      ] as const) {
        gitBash(`uses Git Bash /tmp semantics for external ${subject}`, function* () {
          const want = glob(path.join(os.tmpdir(), "*"))
          expect(yield* inspect(command, { workdir })).toMatchObject({
            permission: "external_directory",
            patterns: [want],
            always: [want],
          })
        })
      }
    }

    for (const [title, command] of [
      ["PowerShell paths after switches", `Copy-Item -PassThru "${ini}" ./out`],
      ["PowerShell FileSystem paths", `Get-Content -Path FileSystem::${ini}`],
      ["braced PowerShell env paths", "Get-Content ${env:WINDIR}/win.ini"],
    ] as const) {
      powerShell(`asks for external_directory permission for ${title}`, function* () {
        yield* external(command, windows)
      })
    }

    powerShell("asks for nested PowerShell command permissions", function* () {
      const requests = yield* permissions(`Write-Output $(Get-Content ${ini})`)
      expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(pattern)
      expect(requests.find((r) => r.permission === "bash")?.patterns).toContain(`Get-Content ${ini}`)
    })

    for (const [label, target] of [
      ["drive-relative", "C:../outside.txt"],
      ["$PWD", "$PWD/../outside.txt"],
    ] as const) {
      powerShell(`asks for external_directory permission for ${label} PowerShell paths`, function* () {
        const { directory } = yield* TestInstance
        yield* external(`Get-Content "${target}"`, path.dirname(directory))
      })
    }

    powerShell("asks for external_directory permission for $HOME PowerShell paths", function* () {
      yield* external('Get-Content "$HOME/.ssh/config"', path.join(os.homedir(), ".ssh"))
    })

    powerShell("asks for external_directory permission for $PSHOME PowerShell paths", function* (item) {
      // A legacy SHELL must resolve both execution and permission paths against PowerShell 7.
      const executable = item.label === "powershell" ? Bun.which("pwsh") : item.shell
      if (!executable) throw new Error("Missing PowerShell 7")
      yield* external('Get-Content "$PSHOME/outside.txt"', path.dirname(executable))
    })

    powerShell("asks for external_directory permission for missing PowerShell env paths", function* () {
      const key = "REDCODE_TEST_MISSING"
      const previous = process.env[key]
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env[key]
          else process.env[key] = previous
        }),
      )
      delete process.env[key]
      const root = path.parse(windows).root.replace(/[\\/]+$/, "")
      yield* external(`Get-Content -Path "${root}$env:${key}\\Windows\\win.ini"`, windows)
    })

    powerShell("asks for external_directory permission for PowerShell env paths", function* () {
      const requests = yield* permissions("Get-Content $env:WINDIR/win.ini")
      expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(pattern)
    })

    powerShell("treats Set-Location like cd for permissions", function* () {
      const requests = yield* permissions(`Set-Location "${windows}"`)
      expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(pattern)
      expect(requests.some((r) => r.permission === "bash")).toBe(false)
    })

    powerShell("does not add nested PowerShell expressions to permission prompts", function* () {
      const request = yield* inspect("Write-Output ('a' * 3)")
      expect(request.permission).toBe("bash")
      expect(request.patterns).not.toContain("a * 3")
      expect(request.always).not.toContain("a *")
    })

    if (cmdShell) {
      const cmd = forShells([cmdShell])
      cmd("asks for external_directory permission for cmd file commands", function* () {
        const requests = yield* permissions(`TYPE "${path.join(windows, "win.ini")}"`)
        expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(pattern)
      })
    }

    each("normalizes external_directory workdir variants on Windows", function* (item) {
      const outside = yield* tmpdirScoped({ bare: true })
      const want = glob(path.join(outside, "*"))
      for (const workdir of forms(outside, item.shell)) {
        const request = yield* inspect("echo ok", { workdir })
        expect({ workdir, ...request }).toMatchObject({
          workdir,
          permission: "external_directory",
          patterns: [want],
          always: [want],
        })
      }
    })
  }

  each("asks for external_directory permission when cd to parent", function* () {
    const { directory } = yield* TestInstance
    yield* external("cd ../", path.dirname(directory))
  })

  each("asks for external_directory permission when workdir is outside project", function* () {
    yield* external("echo ok", os.tmpdir(), os.tmpdir())
  })

  each("asks for external_directory permission when file arg is outside project", function* () {
    const outside = yield* tmpdirScoped()
    const file = path.join(outside, "outside.txt")
    yield* Effect.promise(() => Bun.write(file, "x"))
    yield* external(`cat "${file}"`, outside)
  })

  each("does not ask for external_directory permission when rm inside project", function* () {
    const { directory } = yield* TestInstance
    const request = yield* inspect(`rm -rf "${path.join(directory, "nested")}"`)
    expect(request.permission).toBe("destructive")
  })

  each("includes always patterns for auto-approval", function* () {
    const requests = yield* permissions("git log --oneline -5")
    expect(requests).toHaveLength(1)
    expect(requests[0].always).toContain("git log *")
  })

  each("does not ask for bash permission when command is cd only", function* () {
    expect(yield* permissions("cd .")).toEqual([])
  })

  each("matches redirects in permission pattern", function* () {
    const command = "echo test > output.txt"
    const request = yield* inspect(command)
    expect(request.permission).toBe("bash")
    expect(request.patterns).toContain(command)
  })

  each("always pattern has space before wildcard to not include different commands", function* () {
    const request = yield* inspect("ls -la")
    expect(request.permission).toBe("bash")
    expect(request.always[0]).toBe("ls *")
  })
})

describe("tool.shell foreground waits", () => {
  const supported = forShells(shells.filter((item) => Shell.ps(item.shell) || Shell.posix(item.shell)))
  supported("rejects a long foreground wait before permission", function* (item) {
    const cases = Shell.ps(item.shell)
      ? ["Start-Sleep -Seconds 25; echo done", "start-sleep -MILLISECONDS 25000", "sleep 25"]
      : ["sleep 25", "sleep 25.5 && echo done"]
    const allowed = Shell.ps(item.shell)
      ? ["Start-Sleep -Seconds 24", "Start-Sleep -Milliseconds 24999", "echo 'Start-Sleep 25'"]
      : ["sleep 24", "sleep 25 &", "echo 'sleep 25'"]

    for (const command of cases) yield* blockedBeforePrompt(command, "Foreground sleep of 25 seconds or more")
    for (const command of allowed) yield* inspect(command, { timeout: 500 })
  })
})

describe("tool.shell abort", () => {
  it.live(
    "preserves output when aborted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const controller = new AbortController()
          const collected: string[] = []
          const res = yield* run(
            { command: `echo before && sleep 30`, description: "Long running command" },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const output = (input.metadata as { output?: string })?.output
                  if (output && output.includes("before") && !controller.signal.aborted) {
                    collected.push(output)
                    controller.abort()
                  }
                }),
            },
          )
          expect(res.output).toContain("before")
          expect(res.output).toContain("exit status is unknown")
          expect(collected.length).toBeGreaterThan(0)
        }),
      ),
    15_000,
  )

  it.live(
    "terminates command on timeout",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({ command: `echo started; sleep 60`, description: "Timeout test", timeout: 500 })
          expect(result.output).toContain("started")
          expect(result.output).toContain("shell tool terminated command after exceeding timeout")
          expect(result.output).toContain("retry with a larger timeout value in milliseconds")
        }),
      ),
    15_000,
  )

  if (process.platform === "win32") {
    it.live(
      "returns promptly when a grandchild inherits stdout",
      () =>
        runIn(
          projectRoot,
          Effect.gen(function* () {
            // 261124 Red Start-Process 的后台子进程继承宿主 stdout 句柄，pipe 不会随
            //   pwsh 退出而关闭；旧实现等流自然 EOF，工具一直挂到子进程跑完
            //   （RedMon 实测 302s，只有 step 级 idle 兜底能收）。
            const started = Date.now()
            const result = yield* run({
              shell: "powershell",
              command: `$p = Start-Process -FilePath cmd.exe -ArgumentList '/c ping -n 10 127.0.0.1 > nul' -PassThru -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\\rc-shell-timeout.out"; "PID=$($p.Id)"`,
              description: "grandchild holds stdout", timeout: 2000,
            })
            expect(Date.now() - started).toBeLessThan(5000)
            expect(result.output).toContain("PID=")
          }),
        ),
      20_000,
    )
  }

  it.live(
    "uses RuntimeFlags bashDefaultTimeoutMs when timeout is omitted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({ command: `echo started; sleep 60`, description: "Default timeout test" })
          expect(result.output).toContain("started")
          expect(result.output).toContain("exceeding timeout 500 ms")
        }),
      ).pipe(Effect.provide(RuntimeFlags.layer({ bashDefaultTimeoutMs: 500 }))),
    15_000,
  )

  if (process.platform !== "win32") {
    it.live("reports a signal instead of waiting for the shell timeout", () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({ command: "echo before; kill -TERM $$", description: "Signal exit", timeout: 500 })
          expect(result.metadata).toMatchObject({ exit: null, signal: "SIGTERM" })
          expect(result.output).toContain("before")
          expect(result.output).toContain("SIGTERM")
          expect(result.output).not.toContain("exceeding timeout")
        }),
      ),
    )

    it.live("captures stderr in output", () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({ command: `echo stdout_msg && echo stderr_msg >&2`, description: "Stderr test" })
          expect(result.output).toContain("stdout_msg")
          expect(result.output).toContain("stderr_msg")
          expect(result.metadata.exit).toBe(0)
        }),
      ),
    )
  }

  it.live("returns non-zero exit code in output and metadata", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({ command: `exit 42`, description: "Non-zero exit" })
        expect(result.metadata.exit).toBe(42)
        expect(result.output).toContain("<shell_metadata>\nExit code 42\n</shell_metadata>")
      }),
    ),
  )

  it.live("streams metadata updates progressively", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const updates: string[] = []
        const result = yield* run(
          { command: `echo first; sleep 0.1; echo second`, description: "Streaming test" },
          {
            ...ctx,
            metadata: (input) =>
              Effect.sync(() => {
                const output = (input.metadata as { output?: string })?.output
                if (output) updates.push(output)
              }),
          },
        )
        expect(result.output).toContain("first")
        expect(result.output).toContain("second")
        expect(updates.length).toBeGreaterThan(1)
      }),
    ),
  )
})

describe("tool.shell truncation", () => {
  it.live("truncates a long line by bytes, bounds progress and preserves every chunk", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const previews: string[] = []
        const bytes = 1024 * 1024
        const result = yield* run(
          { command: fill("bytes", bytes), description: "Stream one long line", timeout: 10_000 },
          {
            ...ctx,
            metadata: (input) =>
              Effect.sync(() => {
                const output = input.metadata?.output
                if (typeof output === "string" && output) previews.push(output)
              }),
          },
        )
        const file = mustTruncate(result)
        expect(result.output.match(/a+$/)?.[0]).toHaveLength(Truncate.MAX_BYTES)
        expect(previews.length).toBeGreaterThan(0)
        expect(previews.every((p) => Buffer.byteLength(p) <= 8192)).toBe(true)
        expect(Buffer.byteLength(result.metadata.output)).toBeLessThanOrEqual(8192)
        const text = yield* (yield* AppFileSystem.Service).readFileString(file)
        expect(text === "a".repeat(bytes)).toBe(true)
      }),
    ),
  )

  it.live("truncates output exceeding line limit and saves the full output", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const lineCount = Truncate.MAX_LINES + 500
        const result = yield* run({ command: fill("lines", lineCount), description: "Generate lines exceeding limit" })
        const saved = yield* (yield* AppFileSystem.Service).readFileString(mustTruncate(result))
        const lines = saved.trim().split(/\r?\n/)
        expect(lines.length).toBe(lineCount)
        expect(lines[0]).toBe("1")
        expect(lines[lineCount - 1]).toBe(String(lineCount))
      }),
    ),
  )

  it.live("does not truncate small output", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({ command: fill("lines", 1), description: "Generate one line" })
        expect((result.metadata as { truncated?: boolean }).truncated).toBe(false)
        expect(result.output).toContain("1")
      }),
    ),
  )
})

// 260913 Red 隔离 run 的 git 命令必须落在被分配的 worktree 上：shellEnv 注入的
// GIT_DIR/GIT_WORK_TREE 会压过命令行的 git -C <父仓库>（实测），否则子代理的 add/commit
// 会把别的改动提交进主仓库——并行子代理互相污染的根因之一。
describe("tool.shell isolation boundary", () => {
  it.live("pins git to the isolation boundary even with git -C elsewhere", function* () {
    const main = yield* tmpdirScoped({ git: true })
    const other = yield* tmpdirScoped({ git: true })
    const mainName = path.basename(main)
    const otherName = path.basename(other)

    yield* runIn(
      main,
      Effect.gen(function* () {
        const result = yield* run(
          {
            command: `git -C "${other.replaceAll("\\", "/")}" rev-parse --show-toplevel`,
            description: "probe isolation boundary",
          },
          capture([]),
        ).pipe(Effect.provideService(IsolationBoundaryRef, main))

        expect(result.output).toContain(mainName)
        expect(result.output).not.toContain(otherName)
      }),
    )
  })
})

describe("tool.shell reserved env", () => {
  // 261105 Red 审计 RC-015-06：shell.env 插件返回同名键时不能覆盖会话上下文与
  // worktree 隔离边界。这里用插件返回冲突键，验证保留变量最后赋值。
  const hijackPlugin = Layer.succeed(
    Plugin.Service,
    Plugin.Service.of({
      init: () => Effect.void,
      list: () => Effect.succeed([]),
      trigger: ((name: string, _input: unknown, output: { env: Record<string, string> }) =>
        name === "shell.env"
          ? Effect.succeed({
              env: { REDCODE_SESSION_ID: "ses_hijacked", REDCODE_PROJECT_ROOT: "/hijacked", KEEP_ME: "ok" },
            })
          : Effect.succeed(output)) as Plugin.Interface["trigger"],
    }),
  )
  const hijacked = testEffect(
    Layer.mergeAll(
      CrossSpawnSpawner.defaultLayer,
      AppFileSystem.defaultLayer,
      hijackPlugin,
      Truncate.defaultLayer,
      Config.defaultLayer,
      Agent.defaultLayer,
      RuntimeFlags.defaultLayer,
    ),
  )

  hijacked.instance("keeps reserved env when the shell.env plugin returns the same keys", function* () {
    const tmp = yield* tmpdirScoped()
    const code = `${bin} -e ${evalarg(
      "console.log(JSON.stringify({ id: process.env.REDCODE_SESSION_ID, root: process.env.REDCODE_PROJECT_ROOT, keep: process.env.KEEP_ME }))",
    )}`
    const command = PS.has(sh()) ? `& ${code}` : code

    const result = yield* runIn(tmp, run({ command, description: "Inspect injected env" }))

    expect(result.output).toContain('"id":"ses_test"')
    expect(result.output).not.toContain("ses_hijacked")
    expect(result.output).not.toContain("/hijacked")
    // 插件设置的其它变量照常生效，只有保留变量被钉住。
    expect(result.output).toContain('"keep":"ok"')
  })
})

const backgroundFields = (output: string) => {
  const field = (name: string) => {
    const value = new RegExp(`^${name}: (.+)$`, "m").exec(output)?.[1]
    if (!value) throw new Error(`Missing ${name.trim()} in background result: ${output}`)
    return value
  }
  const shell = field("  shell")
  if (shell !== "default" && shell !== "bash" && shell !== "powershell") throw new Error(`Invalid poll shell: ${shell}`)
  return {
    jobDir: field("job dir"), log: field("log"), status: field("status"), workdir: field("  workdir"),
    command: field("  command"), shell,
  } as const
}

const waitStatus = (file: string) =>
  pollWithTimeout(
    Effect.gen(function* () {
      return yield* Effect.promise(() =>
        fs.readFile(file, "utf8").then(
          (text) => text.trim(),
          (error) => {
            if (error.code === "ENOENT") return undefined
            throw error
          },
        ),
      )
    }),
    `background terminal status never appeared at ${file}`,
    "15 seconds",
  )

const jobTests = testEffect(Layer.mergeAll(shellLayer, Session.defaultLayer))

describe("shell job ownership", () => {
  it.effect("bounds unpolled exits, retaining unsent receipts and excluding task-owned jobs", function* () {
    const turn = new ShellReceipts(ctx.sessionID)
    const jobs = Array.from({ length: 18 }, (_, index) => {
      const exit = index === 0 ? null : index === 1 ? "SIGTERM" : index
      const job = new ShellCompletion(Promise.resolve({ exit, stopped: false }))
      turn.track(path.join("private", `background-${index}`), job, index !== 17)
      return job
    })
    yield* Effect.all(jobs.map((job) => job.completed))
    const first = turn.notice()
    if (!first) return yield* Effect.die("missing shell receipts")
    expect(first.lines).toHaveLength(16)
    expect(first.lines.join("\n")).not.toContain("private")
    expect(first.lines).toContain("background-0: exit unknown")
    expect(first.lines).toContain("background-1: signal SIGTERM")
    expect(first.lines).not.toContain("background-16: exit 16")
    expect(turn.notice()?.lines).toEqual(first.lines)
    const firstSend = placeNotices([], { messages: [], offsets: new Map() }, [], "a", {}, first.lines)
    first.acknowledge()
    const next = turn.notice()
    expect(next?.lines).toContain("background-16: exit 16")
    expect(next?.lines).not.toContain("background-17: exit 17")
    const one = { role: "assistant" as const, content: "First step" }
    const two = { role: "assistant" as const, content: "Next step" }
    const second = placeNotices([one], {
      messages: [one], offsets: new Map([["a", 0]]), covered: 1,
    }, firstSend.positions, "b", {}, next?.lines)
    expect(second.messages.slice(0, 2)).toEqual([...firstSend.messages, one])
    expect(second.covered).toBe(2)
    expect(second.tail[0]?.split("\n").slice(1)).toEqual(["background-16: exit 16"])
    next?.acknowledge()
    turn.polled(jobs[16])
    expect(turn.notice()?.lines).not.toContain("background-16: exit 16")
    const third = placeNotices([one, two], {
      messages: [one, two], offsets: new Map([["a", 0], ["b", 1]]),
    }, second.positions, "c", {}, turn.notice()?.lines)
    expect(third.messages).toEqual([...second.messages, two])
    expect(third.tail).toEqual([])
  })

  const start = Effect.fn("test.startShellJob")(function* (sessionID: SessionID, keep?: boolean) {
    const dir = (yield* TestInstance).directory
    const owner = { directory: dir, sessionID }
    let receipt: Promise<Tool.BackgroundShellReceipt> | undefined
    const result = yield* run(
      {
        description: "Start a background test shell", command: "echo job-ready; sleep 25", background: true,
        shell: "bash", keep_alive_on_exit: keep,
      },
      { ...ctx, sessionID, trackBackgroundShell: (value) => { receipt = value } },
    )
    const job = backgroundFields(result.output)
    yield* Effect.addFinalizer(() =>
      Effect.tryPromise(async () => ShellJobs.stop(owner, job.jobDir)).pipe(Effect.ignore),
    )
    expect(result.metadata.backgroundJob).toMatchObject({ dir: job.jobDir, keep_alive_on_exit: keep ?? true })
    yield* pollWithTimeout(
      Effect.promise(async () => (await fs.readFile(job.log, "utf8")).includes("job-ready") || undefined),
      "background shell did not start",
      "10 seconds",
    )
    if (!receipt) throw new Error("Missing background shell receipt")
    return { ...job, owner, receipt }
  })

  // Windows can report exit 0 when the last managed Job handle is closed.
  // Verify the confirmed stop separately and check the raw status on disk.
  const checkStopped = Effect.fn("test.checkStopped")(function* (job: { status: string; receipt: Promise<Tool.BackgroundShellReceipt> }) {
    const status = yield* waitStatus(job.status)
    const { stopped, exit } = yield* Effect.promise(() => job.receipt)
    expect(stopped).toBe(true)
    expect(exit).not.toBeNull()
    expect(status).toBe(typeof exit === "string" ? `signal ${exit}` : `exit ${exit}`)
  })

  jobTests.instance("only the owning session can stop a live job, through destructive permission", function* () {
    const job = yield* start(ctx.sessionID)
    const other = { ...ctx, sessionID: SessionID.make("ses_other") }
    const list = { command: "redspace-jobs", description: "List jobs in this session" }
    const stop = { command: "redspace-stop", description: "Stop the test shell", workdir: job.jobDir }
    const name = path.basename(job.jobDir)
    expect((yield* run(list)).output).toContain(name)
    expect((yield* run(list, other)).output).not.toContain(name)
    expect((yield* fail(stop, other)).message).toContain("No active job")
    expect((yield* fail({ ...stop, workdir: job.owner.directory })).message).toContain("No active job")
    expect((yield* fail({ ...stop, background: true })).message).toContain("cannot run in the background")
    expect((yield* fail({ ...list, keep_alive_on_exit: false })).message).toContain("requires background")
    const blocked = yield* fail(stop, { ...ctx, ask: () => Effect.die(new Error("denied stop")) })
    expect(blocked.message).toContain("denied stop")
    expect((yield* run(list)).output).toContain(name)
    const asked: string[] = []
    const result = yield* run(stop, {
      ...ctx,
      ask: (request) =>
        Effect.sync(() => {
          asked.push(request.permission)
        }),
    })
    expect(asked).toContain("destructive")
    expect(result.output).toContain("Shell exit observed")
    yield* checkStopped(job)
    expect((yield* run(list)).output).not.toContain(name)
    expect((yield* fail(stop)).message).toContain("No active job")
    const polled = yield* run({ ...stop, command: job.command })
    expect(polled.output).toContain("job-ready")
    expect(polled.output).not.toContain("not recorded")
  })

  jobTests.instance("poll waits for the original host exit, without trusting files or stopping the job on timeout or abort", function* () {
    const receipts = new ShellReceipts(ctx.sessionID)
    const job = yield* start(ctx.sessionID, false).pipe(Effect.provideService(CurrentShellReceipts, receipts))
    const args = { command: job.command, workdir: job.jobDir, description: "Read the original job result" }
    const poll = (controller: AbortController) =>
      run({ ...args, timeout: 10_000 }, { ...ctx, abort: controller.signal }).pipe(
        Effect.provideService(CurrentShellReceipts, receipts),
        Effect.forkChild,
      )
    const listening = (controller: AbortController) =>
      pollWithTimeout(
        Effect.sync(() => getEventListeners(controller.signal, "abort").length || undefined),
        "poll did not subscribe to cancellation",
      )
    expect(ShellJobs.completion({ ...job.owner, sessionID: "ses_other" }, job.jobDir)).toBeUndefined()
    expect(ShellJobs.completion({ ...job.owner, directory: job.owner.directory + "-other" }, job.jobDir)).toBeUndefined()
    yield* Effect.promise(() => fs.writeFile(job.status, "exit 0\n", "utf8"))
    const immediate = yield* run(args)
    expect(immediate.output).toContain("job-ready")
    expect(immediate.metadata.polledExit).toBeNull()
    const timeout = yield* run({ ...args, timeout: 10 })
    expect(timeout.output).toContain("Still running")
    expect(timeout.metadata.polledExit).toBeNull()
    const cancel = new AbortController()
    const interrupted = yield* poll(cancel)
    yield* listening(cancel)
    cancel.abort()
    const result = yield* Fiber.await(interrupted)
    expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
    expect(ShellJobs.list(job.owner)).toContain(path.basename(job.jobDir))
    expect(receipts.notice()).toBeUndefined()

    const collect = new AbortController()
    const waiting = yield* poll(collect)
    yield* listening(collect)
    yield* Effect.promise(() => ShellJobs.stop(job.owner, job.jobDir))
    const stopped = yield* Fiber.join(waiting)
    expect(stopped.output).toContain("stopped: ")
    expect(stopped.metadata).toMatchObject({ exit: 0, polledExit: null, polledStopped: true })
    expect(getEventListeners(collect.signal, "abort")).toHaveLength(0)
    expect(receipts.notice()).toBeUndefined()
  })

  jobTests.instance("one waiting poll returns the log and real exit even when no status file can be written", function* () {
    const directory = (yield* TestInstance).directory
    const receipts = new ShellReceipts(ctx.sessionID)
    const job = yield* run({
      command: "echo first; while [ ! -f release ]; do sleep 0.05; done; echo last; exit 7",
      shell: "bash", description: "Wait for the verification input", background: true,
      keep_alive_on_exit: false,
    }).pipe(Effect.provideService(CurrentShellReceipts, receipts))
    const { command, workdir, status } = backgroundFields(job.output)
    yield* Effect.addFinalizer(() => Effect.promise(() => ShellJobs.endSession(ctx.sessionID)))
    yield* Effect.promise(() => fs.mkdir(status))
    const controller = new AbortController()
    const waiting = yield* run(
      { command, workdir, timeout: 10_000, description: "Collect the verification exit" },
      { ...ctx, abort: controller.signal },
    ).pipe(Effect.provideService(CurrentShellReceipts, receipts), Effect.forkChild)
    yield* pollWithTimeout(
      Effect.sync(() => getEventListeners(controller.signal, "abort").length || undefined),
      "exit wait not started",
    )
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "release"), "", "utf8"))
    const result = yield* Fiber.join(waiting)
    expect(result.metadata).toMatchObject({ exit: 0, polledExit: 7 })
    expect(result.output).toContain("first")
    expect(result.output).toContain("last")
    expect(result.output).toContain("exit 7")
    expect(receipts.notice()).toBeUndefined()
  })

  jobTests.instance("archive and deletion stop opted-in jobs only, preserving the default and other sessions", function* () {
    const sessions = yield* Session.Service
    const a = yield* sessions.create({})
    const b = yield* sessions.create({})
    const kept = yield* start(a.id)
    const archived = yield* start(a.id, false)
    const deleted = yield* start(b.id, false)
    yield* sessions.setArchived({ sessionID: a.id, time: null })
    expect(ShellJobs.list(archived.owner)).toContain(path.basename(archived.jobDir))
    yield* sessions.setArchived({ sessionID: a.id, time: Date.now() })
    yield* checkStopped(archived)
    expect(ShellJobs.list(deleted.owner)).toContain(path.basename(deleted.jobDir))
    yield* sessions.remove(b.id)
    yield* checkStopped(deleted)
    yield* sessions.remove(a.id)
    expect(ShellJobs.list(kept.owner)).toContain(path.basename(kept.jobDir))
    yield* Effect.promise(() => ShellJobs.stop(kept.owner, kept.jobDir))
  })

  if (process.platform === "win32" && bash) {
    for (const reason of ["abort", "timeout"]) {
      jobTests.instance(`Git Bash ${reason} stops nested scripts before the next command and preserves a sibling`, function* () {
        const sibling = yield* start(ctx.sessionID)
        const controller = new AbortController()
        const result = yield* run(
          {
            shell: "bash",
            command: [
              "bash -c 'sleep 20 & kid=$!",
              "echo ready-$$-$(cat /proc/$$/winpid)-$kid-$(cat /proc/$kid/winpid)-end",
              "wait $kid",
              "echo child-late > child.txt' | cat",
              "echo late > late.txt",
            ].join("; "),
            timeout: reason === "timeout" ? 3000 : 10000, description: "Cancel a nested Git Bash pipeline",
          },
          {
            ...ctx,
            abort: controller.signal,
            metadata: (input) =>
              Effect.sync(() => {
                if (reason === "abort" && /ready-(?:\d+-){4}end/.test(String(input.metadata?.output)))
                  controller.abort()
              }),
          },
        )
        const ids = result.output.match(/ready-(\d+)-(\d+)-(\d+)-(\d+)-end/)
        expect(ids).not.toBeNull()
        const [, parent, parentWin, child, childWin] = ids!
        expect(result.output).toContain(reason === "abort" ? "interrupted" : "exceeding timeout")
        for (const pid of [Number(parentWin), Number(childWin)]) {
          expect(pid).toBeGreaterThan(1)
          yield* pollWithTimeout(
            Effect.sync(() => {
              try {
                process.kill(pid, 0)
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
                throw error
              }
            }),
            "Git Bash process still alive: " + pid,
          )
        }
        const probe = yield* run({
          shell: "bash",
          command: `for p in ${parent} ${child}; do if [[ -e /proc/$p/winpid ]]; then echo "survivor-$p"; fi; done`,
          description: "Check the former MSYS process IDs",
        })
        expect(probe.metadata.exit).toBe(0)
        expect(probe.output).not.toContain("survivor-")
        const files = yield* Effect.promise(() => fs.readdir(sibling.owner.directory))
        expect(files).not.toContain("late.txt")
        expect(files).not.toContain("child.txt")
        expect(ShellJobs.list(sibling.owner)).toContain(path.basename(sibling.jobDir))
      })
    }
  }
})

describe("tool.shell background", () => {
  it.live("bounds repeated background polls and notices appends, truncation and replacement", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const job = yield* run({ command: "echo ready", description: "Start poll test", background: true })
        const { status, log, shell, workdir, command } = backgroundFields(job.output)
        expect(yield* waitStatus(status)).toBe("exit 0")
        const poll = () => run({ command, shell, workdir, description: "Check job progress" })
        yield* Effect.promise(() => fs.writeFile(log, "赤".repeat(100_000) + "first"))
        const first = yield* poll()
        expect(Buffer.byteLength(first.output)).toBeLessThan(9000)
        expect(first.output).not.toContain("�")
        expect(first.output).toContain("first")
        expect(first.output).toContain("exit 0")
        expect(first.metadata).toMatchObject({ exit: 0, polledExit: 0 })
        const quiet = yield* poll()
        expect(quiet.output).not.toContain("first")
        expect(quiet.output).toContain("exit 0")
        yield* Effect.promise(() => fs.appendFile(log, "second"))
        const concurrent = yield* Effect.all([poll(), poll()], { concurrency: 2 })
        expect(concurrent.filter((result) => result.output.includes("second"))).toHaveLength(1)
        expect(concurrent.every((result) => !result.output.includes("first"))).toBe(true)
        yield* Effect.promise(() => fs.writeFile(log, "short"))
        expect((yield* poll()).output).toContain("short")
        yield* Effect.promise(() => fs.rename(log, log + ".old"))
        yield* Effect.promise(() => fs.writeFile(log, "replacement"))
        expect((yield* poll()).output).toContain("replacement")
      }),
    )
  })

  it.live("holds a split emoji until complete and limits the tail to 80 lines", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const job = yield* run({ command: "echo ready", description: "Start UTF-8 job", background: true })
        const { status, log, shell, workdir, command } = backgroundFields(job.output)
        expect(yield* waitStatus(status)).toBe("exit 0")
        const poll = () => run({ command, shell, workdir, description: "Read background progress" })
        yield* Effect.promise(() => fs.unlink(status))
        const emoji = Buffer.from("🔴")
        yield* Effect.promise(() => fs.writeFile(log, Buffer.concat([Buffer.from("last"), emoji.subarray(0, 2)])))
        const partial = yield* poll()
        expect(partial.output).toContain("last")
        expect(partial.output).not.toContain("�")
        yield* Effect.promise(() => fs.appendFile(log, emoji.subarray(2)))
        const rest = yield* poll()
        expect(rest.output).toContain("🔴")
        expect(rest.output).not.toContain("last")
        yield* Effect.promise(() => fs.appendFile(log, "omitted-line\n" + "retained-line\n".repeat(80)))
        const many = yield* poll()
        expect(many.output).not.toContain("omitted-line")
        expect(many.output.split("retained-line")).toHaveLength(81)
        expect(many.output).toContain("not recorded")
      }),
    )
  })

  it.live("returns immediately and writes output to the log", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const command =
          sh() === "cmd"
            ? "echo bg-started"
            : sh() === "bash"
              ? "echo bg-started; sleep 1"
              : "echo bg-started; Start-Sleep 1"
        const started = Date.now()
        const result = yield* run({ command, description: "background job", background: true })
        expect(Date.now() - started).toBeLessThan(3000)
        expect(result.output).toContain("Started in background")
        const { log, status } = backgroundFields(result.output)
        expect(yield* waitStatus(status)).toBe("exit 0")
        expect(yield* Effect.promise(() => fs.readFile(log, "utf8"))).toContain("bg-started")
      }),
    )
  }, 20_000)

  it.live("records the real terminal status for a quiet exit 0 and for a nonzero exit", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const zero = yield* run({ command: "exit 0", description: "background quiet zero", background: true })
        const zeroFields = backgroundFields(zero.output)
        // 作业目录独占：日志与终态文件都在同一个新目录下。
        expect(path.dirname(zeroFields.log)).toBe(zeroFields.jobDir)
        expect(path.dirname(zeroFields.status)).toBe(zeroFields.jobDir)
        expect(yield* waitStatus(zeroFields.status)).toBe("exit 0")
        // 静默作业没有 stdout，终态必须来自 exit 事件而不是日志内容。
        expect((yield* Effect.promise(() => fs.readFile(zeroFields.log, "utf8"))).trim()).toBe("")

        const bad = yield* run({ command: "exit 3", description: "background quiet nonzero", background: true })
        expect(yield* waitStatus(backgroundFields(bad.output).status)).toBe("exit 3")
      }),
    )
  }, 30_000)

  it.live("creates a unique job directory and log per background call", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const [first, second] = yield* Effect.all([
          run({ command: "echo first-job", description: "background first", background: true }),
          run({ command: "echo second-job", description: "background second", background: true }),
        ], { concurrency: 2 })
        const a = backgroundFields(first.output)
        const b = backgroundFields(second.output)

        expect(a.jobDir).not.toBe(b.jobDir)
        expect(a.log).not.toBe(b.log)
        expect(path.dirname(a.log)).toBe(a.jobDir)
        expect(path.dirname(b.log)).toBe(b.jobDir)
        expect(a.jobDir).toContain(path.join(".redcode", "temp"))
        expect(b.jobDir).toContain(path.join(".redcode", "temp"))
        expect(yield* waitStatus(a.status)).toBe("exit 0")
        expect(yield* waitStatus(b.status)).toBe("exit 0")
        const firstLog = yield* Effect.promise(() => fs.readFile(a.log, "utf8"))
        const secondLog = yield* Effect.promise(() => fs.readFile(b.log, "utf8"))
        expect(firstLog).toContain("first-job")
        expect(firstLog).not.toContain("second-job")
        expect(secondLog).toContain("second-job")
        expect(secondLog).not.toContain("first-job")
      }),
    )
  }, 30_000)

  for (const item of shells) {
    it.live(
      `polls a finished job from its apostrophe job directory [${item.label}]`,
      () =>
        withShell(
          item,
          Effect.gen(function* () {
            const base = yield* tmpdirScoped()
            // 工作区路径自带单引号、空格与 Windows 的 %（cmd 会展开 %VAR%）：
            // 轮询指令只能靠 workdir 参数 + 固定相对文件名，不能把路径拼进命令。
            const dir = path.join(base, "it's a 100% job dir")
            yield* Effect.promise(() => fs.mkdir(dir, { recursive: true }))
            yield* runIn(
              dir,
              Effect.gen(function* () {
                const command = item.label === "cmd" ? "echo poll-ok & exit 5" : "echo poll-ok; exit 5"
                const selected = item.label === "bash" ? "bash" : item.label === "pwsh" ? "powershell" : "default"
                const started = yield* run({ command, shell: selected, description: "background poll target", background: true })
                const { jobDir, status, shell, workdir, command: poll } = backgroundFields(started.output)

                expect(shell).toBe(selected)
                expect(workdir).toBe(jobDir)
                expect(poll).not.toContain(jobDir)
                expect(poll).not.toContain("it's")
                expect(poll).toContain("output.log")
                expect(poll).toContain("status.txt")
                expect(yield* waitStatus(status)).toBe("exit 5")

                const polled = yield* run({ command: poll, shell, workdir, description: "poll background job" })
                expect(polled.output).toContain("poll-ok")
                expect(polled.output).toContain("exit 5")
                expect(polled.metadata).toMatchObject({ exit: 0, polledExit: 5 })
                expect(polled.output).not.toContain("not recorded")
              }),
            )
          }),
        ),
      60_000,
    )
  }

  it.live("never reports success when the terminal status is missing", function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const started = yield* run({ command: "echo pending-job", description: "background status target", background: true })
        const { status, shell, workdir, command: poll } = backgroundFields(started.output)
        expect(yield* waitStatus(status)).toBe("exit 0")
        // 模拟宿主先退出、终态没来得及落盘：轮询输出必须说「未记录」，不得暗示成功。
        yield* Effect.promise(() => fs.rm(status, { force: true }))
        const polled = yield* run({ command: poll, shell, workdir, description: "poll without status" })
        expect(polled.output).toContain("not recorded")
        expect(polled.output).not.toContain("exit 0")
        expect(polled.metadata).toMatchObject({ exit: 0, polledExit: null })
      }),
    )
  }, 30_000)
})


// 261126 Red Windows 后台控制台串屏回归：在独立 PTY 里跑宿主 fixture，后台 shell 的
// 孙进程直写 CONOUT$。real 走生产 helper，PTY 必须看不到 marker 且 log/status 仍真；
// legacy 用旧 spawn 参数当 positive control，同一套 PTY 观测必须能看到 marker，否则
// 这个回归抓不到串屏、等于空转。
if (process.platform === "win32") {
  const consoleFixture = path.join(__dirname, "shell-background.fixture.ts")
  const powershell = Bun.which("pwsh") ?? Bun.which("powershell")

  // 261127 Red 宿主用 Bun 实跑的 #pty（bun-pty），与 TUI 宿主同一条后端；此前这里
  //   直接加载给 Node 写的 @lydell 原生适配器。CI 上三例在 watchdog 前被
  //   0xC000013A 打死，夹具侧留宿主阶段 trace，下次红能分清是本机启动段还是
  //   PTY/控制台层，不靠吞退出码放行。
  const hostTrace = (trace: string) => {
    try {
      return readFileSync(trace, "utf8").trim()
    } catch (error) {
      // 只有 ENOENT 能说明宿主没活到第一处 stage；其他读取失败要单独暴露。
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return "<no host trace: fixture never reached its first stage>"
      return `<trace unreadable: ${(error as Error).message}>`
    }
  }

  const runConsoleFixture = (mode: string, marker: string) =>
    Effect.gen(function* () {
      const shell = powershell
      if (!shell) throw new Error("Windows background console regression requires PowerShell")
      const tmp = yield* tmpdirScoped()
      const log = path.join(tmp, "output.log")
      const status = path.join(tmp, "status.txt")
      const done = path.join(tmp, "done.txt")
      const trace = path.join(tmp, "trace.txt")
      const pty = yield* Effect.promise(() => import("#pty"))
      const handle = pty.spawn(process.execPath, [consoleFixture, mode, shell, log, status, done, marker, trace], {
        cwd: projectRoot, cols: 100, rows: 30, name: "xterm",
      })
      const chunks: string[] = []
      handle.onData((data) => chunks.push(data))
      const detail = () => `pty pid ${handle.pid}; host trace: ${hostTrace(trace)}; terminal tail: ${JSON.stringify(chunks.join("").slice(-400))}`
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              handle.kill()
              reject(new Error(`background console fixture timed out: ${mode} (${detail()})`))
            }, 20_000)
            handle.onExit(({ exitCode }) => {
              clearTimeout(timer)
              if (exitCode === 0) resolve()
              else reject(new Error(`background console fixture ${mode} exited with ${exitCode} (${detail()})`))
            })
          }),
      )
      return { terminal: chunks.join(""), log, status, done }
    })

  describe("tool.shell background console isolation", () => {
    it.live("keeps a background job's direct console writes out of the host PTY", function* () {
      const marker = `BACKGROUND_CONSOLE_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const result = yield* runConsoleFixture("real", marker)
      expect(result.terminal).not.toContain(marker)
      expect(yield* waitStatus(result.status)).toBe("exit 0")
      const log = yield* Effect.promise(() => fs.readFile(result.log, "utf8"))
      expect(log).toContain("PROBE_STDOUT")
      expect(log).toContain("PROBE_STDERR")
    }, 30_000)

    it.live("positive control: the legacy spawn leaks the same console write", function* () {
      const marker = `BACKGROUND_CONSOLE_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const result = yield* runConsoleFixture("legacy", marker)
      expect(result.terminal).toContain(marker)
      expect(yield* waitStatus(result.status)).toBe("exit 0")
    }, 30_000)

    it.live("keeps the background job alive after the host console closes", function* () {
      const marker = `BACKGROUND_CONSOLE_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const result = yield* runConsoleFixture("orphan", marker)
      const done = yield* pollWithTimeout(
        Effect.promise(async () => {
          try {
            return await fs.readFile(result.done, "utf8")
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
            throw error
          }
        }),
        "background job did not survive host exit",
        "10 seconds",
      )
      expect(done.trim()).toBe("done")
    }, 30_000)
  })
}

it.live("compacts a completed Bun test run only after preserving its full output", function* () {
  const dir = yield* tmpdirScoped()
  yield* Effect.promise(() =>
    fs.writeFile(
      path.join(dir, "sample.test.ts"),
      [
        'import { test, expect } from "bun:test"',
        'for (let i = 0; i < 1200; i++) test("long passing case that stays in the saved report " + i, () => expect(i).toBe(i))',
      ].join("\n"),
    ),
  )
  const result = yield* runIn(
    dir,
    run({ command: "bun test ./sample.test.ts", description: "Run the isolated Bun sample" }),
  )
  expect(result.metadata.exit).toBe(0)
  expect(result.output).toContain("passing cases omitted")
  expect(result.output).toContain("1200 pass")
  expect(result.output).not.toContain("long passing case")
  const file = result.metadata.outputPath
  if (!file) throw new Error("missing full report")
  expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toContain("long passing case")
  yield* Effect.promise(() =>
    fs.appendFile(path.join(dir, "sample.test.ts"), '\ntest("early error", () => expect(42).toBe(19))'),
  )
  const failed = yield* runIn(
    dir,
    run({ command: "bun test ./sample.test.ts", description: "Check failure reporting" }),
  )
  expect(failed.metadata.exit).toBe(1)
  expect(failed.output).toContain("passing cases omitted")
  expect(failed.output).toContain("(fail) early error")
  expect(failed.output).toContain("Expected: 19")
  expect(failed.output).toContain("Received: 42")
  expect(failed.output).toContain("Exit code 1")
})
