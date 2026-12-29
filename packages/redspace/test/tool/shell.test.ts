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

const initBash = initShell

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

  const list = [bash, Bun.which("pwsh"), Bun.which("powershell"), process.env.COMSPEC || Bun.which("cmd.exe")]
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

const each = (
  name: string,
  fn: (item: { label: string; shell: string }) => Effect.Effect<void, unknown, ShellTestServices>,
) => {
  for (const item of shells) {
    it.live(`${name} [${item.label}]`, () => withShell(item, fn(item)))
  }
}

const capture = (requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">>, stop?: Error) => ({
  ...ctx,
  ask: (req: Omit<Permission.Request, "id" | "sessionID" | "tool">) =>
    Effect.sync(() => {
      requests.push(req)
      if (stop) throw stop
    }),
})

const exploreContext = Effect.fn("ShellToolTest.exploreContext")(function* () {
  const agent = yield* (yield* Agent.Service).get("explore")
  if (!agent) throw new Error("Explore agent not found")
  return {
    ...ctx,
    agent: "explore",
    ask: (request: Omit<Permission.Request, "id" | "sessionID" | "tool">) =>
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
      [`shell: ${process.env.SHELL || ""}`, `exit: ${String(result.metadata.exit)}`, "output:", result.output].join("\n"),
    )
  const file = result.metadata.outputPath
  if (typeof file !== "string" || !file) throw new Error("missing shell output file")
  expect(result.output).toContain("...output truncated...")
  expect(result.output).toContain(`Full output saved to: ${file}`)
  return file
}

describe("tool.shell", () => {
  for (const item of shells.filter((item) => item.label !== "cmd")) {
    it.live(`explore scoped Git queries use literal paths [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped({ git: true })
          const directory = path.join(tmp, "仓库 space")
          yield* Effect.promise(() => fs.mkdir(directory))
          yield* runIn(
            tmp,
            Effect.gen(function* () {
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
                expect(
                  (yield* run({ command, description: "Preserve existing Git queries" }, context)).metadata.exit,
                ).toBe(0)
              }
            }),
          )
        }),
      ),
    )

    it.live(`explore rejects Git writes and shell composition [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped({ git: true })
          yield* runIn(
            tmp,
            Effect.gen(function* () {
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
                ...(process.platform === "win32"
                  ? ['git -C "C:relative" rev-parse HEAD', 'git -C "C:" rev-parse HEAD']
                  : []),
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
            }),
          )
        }),
      ),
    )

    it.live(`explore checks the real Git directory before execution [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const outside = yield* tmpdirScoped({ git: true })
          const linked = path.join(tmp, "linked repo")
          yield* Effect.promise(() => fs.symlink(outside, linked, process.platform === "win32" ? "junction" : "dir"))
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              for (const directory of [outside, linked]) {
                const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                const error = yield* fail(
                  {
                    command: `git -C ${quote(directory.replaceAll("\\", "/"))} rev-parse HEAD`,
                    description: "Inspect external Git repository",
                  },
                  { ...capture(requests, new Error("stop at path permission")), agent: "explore" },
                )
                expect(error.message).toBe("stop at path permission")
                expect(requests[0]?.permission).toBe("external_directory")
                expect(requests[0]?.patterns).toContain(glob(path.join(outside, "*")))
              }
            }),
          )
        }),
      ),
    )
  }

  if (cmdShell) {
    it.live("explore rejects cmd rather than applying Bash parsing semantics", () =>
      withShell(
        cmdShell,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped({ git: true })
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              const error = yield* fail(
                { command: "git rev-parse HEAD", description: "Reject unsupported Explore shell" },
                yield* exploreContext(),
              )
              expect(error.message).toContain("require bash or PowerShell")
            }),
          )
        }),
      ),
    )
  }

  each("basic", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: "echo test",
          description: "Echo test message",
        })
        expect(result.metadata.exit).toBe(0)
        expect(result.metadata.output).toContain("test")
      }),
    ),
  )

  it.live("falls back from terminal-only configured shell", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ config: { shell: "fish" } })
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const bash = yield* initBash()
          const fallback = Shell.name(Shell.acceptable("fish"))
          expect(fallback).not.toBe("fish")
          expect(bash.description).toContain(fallback)

          const result = yield* bash.execute(
            {
              command: "echo fallback",
              description: "Echo fallback text",
            },
            ctx,
          )
          expect(result.metadata.exit).toBe(0)
          expect(result.output).toContain("fallback")
        }),
      )
    }),
  )
})

describe("tool.shell permissions", () => {
  each("asks for bash permission with correct pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo hello",
              description: "Echo hello",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo hello")
        }),
      )
    }),
  )

  each("asks for bash permission with multiple commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo foo && echo bar",
              description: "Echo twice",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo foo")
          expect(requests[0].patterns).toContain("echo bar")
        }),
      )
    }),
  )

  for (const item of ps) {
    it.live(`parses PowerShell conditionals for permission prompts [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: "Write-Host foo; if ($?) { Write-Host bar }",
                description: "Check PowerShell conditional",
              },
              capture(requests),
            )
            const bashReq = requests.find((r) => r.permission === "bash")
            expect(bashReq?.patterns).toContain("Write-Host foo")
            expect(bashReq!.patterns).toContain("Write-Host bar")
            expect(bashReq!.always).toContain("Write-Host *")
          }),
        ),
      ),
    )
  }

  each("redline: check commands, not examples or search terms", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ git: true })
      yield* runIn(tmp, Effect.gen(function* () {
        const stop = new Error("inspection only")
        const inspect = Effect.fnUntraced(function* (command: string) {
          const requests: Parameters<Tool.Context["ask"]>[0][] = []
          const error = yield* fail({ command, description: "policy test" }, capture(requests, stop))
          expect({ command, error: error.message }).toEqual({ command, error: stop.message })
          return requests.at(-1)
        })
        for (const command of [
          "git reset --hard HEAD", "git -C . clean -fd", "git checkout -- src/main.ts", "git push --force origin topic",
          "git branch -D topic", "git stash drop", "git add -A", "git add .", "git add --all", "git commit -an",
          "git -c core.hooksPath=tmp commit", "git commit -m message --no-verify", "git.exe push -f origin topic",
          "taskkill.exe /IM sample.exe /F", "killall sample", "rm -rf build", "Remove-Item build -Force -Recurse",
          'sqlite3 sample.db "ALTER TABLE example ADD COLUMN value"', 'sqlite3 sample.db "DELETE FROM examples"',
          'psql -c "TRUNCATE examples"', 'sqlite3 sample.db "DROP TABLE example"',
          'sh -c "git stash clear"', "git status; git add .", "git add -- .",
          'cmd.exe /c git stash drop', 'pwsh -Command "git clean -fd"',
        ]) {
          const request = yield* inspect(command)
          expect({ command, redline: request?.metadata.redline }).toEqual({ command, redline: true })
          expect(request?.always).toEqual([])
        }
        for (const command of [
          "git status", "git add src/main.ts", "git push origin topic", "git commit -mn", "git branch -d merged",
          "taskkill /PID 1234 /F", 'sqlite3 sample.db "DELETE FROM examples WHERE id=1"',
          'rg "git stash drop"', 'git log --grep="rm -rf build"', 'echo "Set-Content 中文 > example"',
          'python -c "print(123)"', 'git commit -m "提到 git add . 和 echo > out"', 'git log --grep="--no-verify"',
          'git commit -m "--no-verify"', 'echo "git add ."',
        ]) {
          expect({ command, guarded: !!(yield* inspect(command))?.metadata.redline }).toEqual({ command, guarded: false })
        }
      }))
    }),
  )

  for (const item of ps) {
    it.live(`redline: encoded pipelines and .NET writes [${item.label}]`, () => withShell(item, Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ git: true })
      yield* runIn(tmp, Effect.gen(function* () {
        const stop = new Error("inspection only")
        for (const command of ['"中文" | Out-File log.txt', '[System.IO.File]::WriteAllText("out.txt", "中文")', "echo 中文 > out.txt"]) {
          const err = yield* fail({ command, description: "guard only" }, capture([], stop))
          expect({ command, unsafe: err.message.includes("UTF-8") }).toEqual({ command, unsafe: true })
        }
        for (const command of ['"中文" | Out-File log.txt -Encoding utf8', 'Write-Output "[System.IO.File]::WriteAllText 中文"']) {
          const err = yield* fail({ command, description: "guard only" }, capture([], stop))
          expect(err.message).toBe(stop.message)
        }
      }))
    })))
  }

  it.instance("redline: only actual unencoded writes are blocked; encoding is local to the command", () =>
    Effect.gen(function* () {
      const stop = new Error("inspection only")
      for (const command of ['Set-Content log.txt "中文"', 'echo 中文 > log.txt',
        'Set-Content a.txt x -Encoding UTF8; Add-Content b.txt 中文']) {
        const err = yield* fail({ command, description: "encoding" }, capture([], stop))
        expect({ command, unsafe: err.message.includes("UTF-8") }).toEqual({ command, unsafe: true })
      }
      for (const command of ['Set-Content log.txt "中文" -Encoding utf8', 'rg "中文 Set-Content"', 'echo 中文 2>&1']) {
        const err = yield* fail({ command, description: "encoding" }, capture([], stop))
        expect(err.message).toBe(stop.message)
      }
    }),
  )

  // 260730 Karina git 写操作纳入 destructive 授权门。此前 DESTRUCTIVE 只收文件操作命令，
  // git 一个字都没有 —— `cp` 会弹授权，`git push --force` / `git reset --hard` / `git commit`
  // 反而静默执行。白名单反向判定：只读子命令放行，其余进门（黑名单漏一个就是静默执行，
  // 白名单漏一个只是多问一次）。
  each("git 只读子命令不进 destructive 门", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          for (const command of [
            "git status",
            "git log --oneline -5",
            "git diff HEAD",
            "git rev-parse HEAD",
            "git branch",
            "git branch --show-current",
            "git fetch",
          ]) {
            const err = new Error("stop after permission")
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            yield* fail({ command, description: "read-only git" }, capture(requests, err))
            expect(requests.some((r) => r.permission === "destructive")).toBe(false)
          }
        }),
      )
    }),
  )

  each("git 写操作进 destructive 门", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          for (const command of [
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
          ]) {
            const err = new Error("stop after permission")
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            yield* fail({ command, description: "write git" }, capture(requests, err))
            expect({ command, gated: requests.some((r) => r.permission === "destructive") }).toEqual({
              command,
              gated: true,
            })
          }
        }),
      )
    }),
  )

  // 260913 Karina Windows 可执行文件后缀绕过：`git.exe` / `taskkill.exe` 带后缀时
  // 分类逻辑 stripped 成裸命令名后再匹配，避免 `.exe` 让 destructive / CWD 判定失效。
  each("Windows 可执行后缀不绕过 destructive 门", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          for (const command of ["git.exe reset --hard HEAD~1", "taskkill.exe /F /IM python.exe"]) {
            yield* fail({ command, description: "windows exe suffix" }, capture(requests, err))
          }
          expect(requests.some((r) => r.permission === "destructive")).toBe(true)
        }),
      )
    }),
  )

  each("Windows 可执行后缀的 cd 不被当 builtin 豁免", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          // `cd.exe` 带 `.exe` 后缀时应被视为外部命令，不应享受 shell builtin `cd` 的
          // CWD 豁免。这里用裸命令（不带路径参数），避免 `external_directory` 抢先，
          // 直接验证至少弹一次 `bash` 授权。
          yield* fail({ command: "cd.exe", description: "cd.exe as external" }, capture(requests, err))
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeDefined()
        }),
      )
    }),
  )

  // 260730 Karina 回归测试：Windows PowerShell 5.1 的 Get-Content 默认按系统 ANSI 代码页
  // 解码，中文 Windows 上读 UTF-8 文件直接读成乱码（"中文测试" → "涓枃娴嬭瘯"），
  // 之后写回去就把原文毁了。shell.ts 里的 PS_READ_UTF8 把读侧默认编码钉成 UTF-8。
  for (const item of ps) {
    it.live(
      `Get-Content 按 UTF-8 读中文文件而不是系统代码页 [${item.label}]`,
      () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const target = path.join(tmp, "chinese.txt")
                yield* Effect.promise(() => fs.writeFile(target, "中文测试 UTF-8 内容\n", "utf8"))
                const result = yield* run({
                  command: `Get-Content '${target.replaceAll("'", "''")}'`,
                  description: "Read a UTF-8 Chinese file",
                })
                expect(result.output).toContain("中文测试")
                expect(result.output).not.toContain("�")
              }),
            )
          }),
        ),
      // 这条要真的把 powershell.exe 拉起来，冷启动就要 5s 上下，默认超时不够
      30_000,
    )
  }

  for (const item of ps) {
    it.live(`uses PowerShell cmdlet prefixes for always-allow prompts [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Remove-Item -Recurse tmp",
                    description: "Remove a temp directory",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              // 260728 Karina Remove-Item 属于破坏性命令，权限走的是 "destructive"（62f7c76 起）。
              // 这个用例要验的是 always 模式取 cmdlet 前缀、不带开关，和标签本身无关。
              const req = requests.find((r) => r.permission === "destructive")
              expect(req?.always).toContain("Remove-Item *")
              expect(req!.always).not.toContain("Remove-Item -Recurse *")
            }),
          )
        }),
      ),
    )
  }

  each("asks for external_directory permission for wildcard external paths", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        const file = process.platform === "win32" ? `${process.env.WINDIR!.replaceAll("\\", "/")}/*` : "/etc/*"
        const want = process.platform === "win32" ? glob(path.join(process.env.WINDIR!, "*")) : "/etc/*"
        expect(
          yield* fail(
            {
              command: `cat ${file}`,
              description: "Read wildcard path",
            },
            capture(requests, err),
          ),
        ).toMatchObject({ message: err.message })
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq?.patterns).toContain(want)
      }),
    ),
  )

  if (process.platform === "win32") {
    if (bash) {
      it.live("asks for nested bash command permissions [bash]", () =>
        withShell(
          { label: "bash", shell: bash },
          Effect.gen(function* () {
            const outerTmp = yield* tmpdirScoped()
            yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
            yield* runIn(
              projectRoot,
              Effect.gen(function* () {
                const file = path.join(outerTmp, "outside.txt").replaceAll("\\", "/")
                const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                yield* run(
                  {
                    command: `echo $(cat "${file}")`,
                    description: "Read nested bash file",
                  },
                  capture(requests),
                )
                const extDirReq = requests.find((r) => r.permission === "external_directory")
                const bashReq = requests.find((r) => r.permission === "bash")
                expect(extDirReq?.patterns).toContain(glob(path.join(outerTmp, "*")))
                expect(bashReq?.patterns).toContain(`cat "${file}"`)
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell paths after switches [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Copy-Item -PassThru "${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini" ./out`,
                    description: "Copy Windows ini",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq?.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for nested PowerShell command permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const file = `${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`
              yield* run(
                {
                  command: `Write-Output $(Get-Content ${file})`,
                  description: "Read nested PowerShell file",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq?.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
              expect(bashReq?.patterns).toContain(`Get-Content ${file}`)
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for drive-relative PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "C:../outside.txt"',
                      description: "Read drive-relative file",
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("external_directory")
                if (requests[0]?.permission !== "external_directory") return
                expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $HOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$HOME/.ssh/config"',
                    description: "Read home config",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(os.homedir(), ".ssh", "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PWD PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "$PWD/../outside.txt"',
                      description: "Read pwd-relative file",
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("external_directory")
                if (requests[0]?.permission !== "external_directory") return
                expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PSHOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$PSHOME/outside.txt"',
                    description: "Read pshome file",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(path.dirname(item.shell), "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for missing PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const key = "REDCODE_TEST_MISSING"
              const prev = process.env[key]
              delete process.env[key]
              return { key, prev }
            }),
            ({ key }) =>
              runIn(
                projectRoot,
                Effect.gen(function* () {
                  const err = new Error("stop after permission")
                  const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                  const root = path.parse(process.env.WINDIR!).root.replace(/[\\/]+$/, "")
                  expect(
                    yield* fail(
                      {
                        command: `Get-Content -Path "${root}$env:${key}\\Windows\\win.ini"`,
                        description: "Read Windows ini with missing env",
                      },
                      capture(requests, err),
                    ),
                  ).toMatchObject({ message: err.message })
                  const extDirReq = requests.find((r) => r.permission === "external_directory")
                  expect(extDirReq?.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
                }),
              ),
            ({ key, prev }) =>
              Effect.sync(() => {
                if (prev === undefined) delete process.env[key]
                else process.env[key] = prev
              }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Get-Content $env:WINDIR/win.ini",
                  description: "Read Windows ini from env",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq?.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell FileSystem paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Get-Content -Path FileSystem::${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`,
                    description: "Read Windows ini from FileSystem provider",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for braced PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Get-Content ${env:WINDIR}/win.ini",
                    description: "Read Windows ini from braced env",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`treats Set-Location like cd for permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Set-Location C:/Windows",
                  description: "Change location",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq?.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
              expect(bashReq).toBeUndefined()
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`does not add nested PowerShell expressions to permission prompts [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Write-Output ('a' * 3)",
                  description: "Write repeated text",
                },
                capture(requests),
              )
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).not.toContain("a * 3")
              expect(bashReq!.always).not.toContain("a *")
            }),
          ),
        ),
      )
    }
  }

  if (process.platform === "win32" && cmdShell) {
    it.live("asks for external_directory permission for cmd file commands [cmd]", () =>
      withShell(
        cmdShell,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: `TYPE "${path.join(process.env.WINDIR!, "win.ini")}"`,
                description: "Read Windows ini with cmd",
              },
              capture(requests),
            )
            const extDirReq = requests.find((r) => r.permission === "external_directory")
            expect(extDirReq?.patterns).toContain(Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")))
          }),
        ),
      ),
    )
  }

  each("asks for external_directory permission when cd to parent", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "cd ../",
                description: "Change to parent directory",
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq).toBeDefined()
        }),
      )
    }),
  )

  each("asks for external_directory permission when workdir is outside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "echo ok",
                workdir: os.tmpdir(),
                description: "Echo from temp dir",
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq?.patterns).toContain(glob(path.join(os.tmpdir(), "*")))
        }),
      )
    }),
  )

  if (process.platform === "win32") {
    each("normalizes external_directory workdir variants on Windows", (item) =>
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        // 目标在工作树外；当前目录需隔离上层配置，避免个人 Shell 路由覆盖测试选项。
        const outerTmp = yield* tmpdirScoped({ bare: true })
        const tmp = yield* tmpdirScoped()
        yield* runIn(
          tmp,
          Effect.gen(function* () {
            const want = Filesystem.normalizePathPattern(path.join(outerTmp, "*"))

            for (const dir of forms(outerTmp, item.shell)) {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: dir,
                    description: "Echo from external dir",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })

              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect({ dir, patterns: extDirReq?.patterns, always: extDirReq?.always }).toEqual({
                dir,
                patterns: [want],
                always: [want],
              })
            }
          }),
        )
      }),
    )

    if (bash) {
      it.live("uses Git Bash /tmp semantics for external workdir", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: "/tmp",
                    description: "Echo from Git Bash tmp",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            }),
          ),
        ),
      )

      it.live("uses Git Bash /tmp semantics for external file paths", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "cat /tmp/redcode-does-not-exist",
                    description: "Read Git Bash tmp file",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            }),
          ),
        ),
      )
    }
  }

  each("asks for external_directory permission when file arg is outside project", () =>
    Effect.gen(function* () {
      const outerTmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          const filepath = path.join(outerTmp, "outside.txt")
          expect(
            yield* fail(
              {
                command: `cat ${filepath}`,
                description: "Read external file",
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          const expected = glob(path.join(outerTmp, "*"))
          expect(extDirReq?.patterns).toContain(expected)
          expect(extDirReq!.always).toContain(expected)
        }),
      )
    }),
  )

  each("does not ask for external_directory permission when rm inside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(tmp, "tmpfile"), "x"))
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: `rm -rf ${path.join(tmp, "nested")}`,
              description: "Remove nested dir",
            },
            capture(requests),
          )
          const extDirReq = requests.find((r) => r.permission === "external_directory")
          expect(extDirReq).toBeUndefined()
        }),
      )
    }),
  )

  each("includes always patterns for auto-approval", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "git log --oneline -5",
              description: "Git log",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].always.length).toBeGreaterThan(0)
          expect(requests[0].always.some((item) => item.endsWith("*"))).toBe(true)
        }),
      )
    }),
  )

  each("does not ask for bash permission when command is cd only", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "cd .",
              description: "Stay in current directory",
            },
            capture(requests),
          )
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeUndefined()
        }),
      )
    }),
  )

  each("matches redirects in permission pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              { command: "echo test > output.txt", description: "Redirect test output" },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq?.patterns).toContain("echo test > output.txt")
        }),
      )
    }),
  )

  each("always pattern has space before wildcard to not include different commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          yield* run({ command: "ls -la", description: "List" }, capture(requests))
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq?.always[0]).toBe("ls *")
        }),
      )
    }),
  )
})

describe("tool.shell foreground waits", () => {
  for (const item of shells) {
    if (!Shell.ps(item.shell) && !Shell.posix(item.shell)) continue
    const cases = Shell.ps(item.shell)
      ? ["Start-Sleep -Seconds 25; echo done", "start-sleep -MILLISECONDS 25000", "sleep 25"]
      : ["sleep 25", "sleep 25.5 && echo done"]
    const allowed = Shell.ps(item.shell)
      ? ["Start-Sleep -Seconds 24", "Start-Sleep -Milliseconds 24999", "echo 'Start-Sleep 25'"]
      : ["sleep 24", "sleep 25 &", "echo 'sleep 25'"]

    it.live(`rejects a long foreground wait before permission [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const stop = new Error("stop after permission")
              for (const command of cases) {
                const error = yield* fail(
                  { command, description: "Wait before checking the result", timeout: 500 },
                  capture(requests, stop),
                )
                expect(error.message).toContain("Foreground sleep of 25 seconds or more")
              }
              expect(requests).toHaveLength(0)

              for (const command of allowed) {
                const error = yield* fail(
                  { command, description: "Run an allowed shell command", timeout: 500 },
                  capture(requests, stop),
                )
                expect(error.message).toBe(stop.message)
              }
            }),
          )
        }),
      ),
    )
  }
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
            {
              command: `echo before && sleep 30`,
              description: "Long running command",
            },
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
          const result = yield* run({
            command: `echo started; sleep 60`,
            description: "Timeout test",
            timeout: 500,
          })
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
              description: "grandchild holds stdout",
              timeout: 2000,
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
          const result = yield* run({
            command: `echo started; sleep 60`,
            description: "Default timeout test",
          })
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
          const result = yield* run({
            command: `echo stdout_msg && echo stderr_msg >&2`,
            description: "Stderr test",
          })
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
        const result = yield* run({
          command: `exit 42`,
          description: "Non-zero exit",
        })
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
          {
            command: `echo first; sleep 0.1; echo second`,
            description: "Streaming test",
          },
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
        const result = yield* run({
          command: fill("lines", lineCount),
          description: "Generate lines exceeding limit",
        })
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
        const result = yield* run({
          command: fill("lines", 1),
          description: "Generate one line",
        })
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
  it.live("pins git to the isolation boundary even with git -C elsewhere", () =>
    Effect.gen(function* () {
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
    }),
  )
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
              env: {
                REDCODE_SESSION_ID: "ses_hijacked",
                REDCODE_PROJECT_ROOT: "/hijacked",
                KEEP_ME: "ok",
              },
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

  hijacked.instance("keeps reserved env when the shell.env plugin returns the same keys", () =>
    Effect.gen(function* () {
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
    }),
  )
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
    jobDir: field("job dir"),
    log: field("log"),
    status: field("status"),
    workdir: field("  workdir"),
    command: field("  command"),
    shell,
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
  it.effect("bounds unpolled exits, retaining unsent receipts and excluding task-owned jobs", () =>
    Effect.gen(function* () {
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
      expect(first.text.split("\n")).toHaveLength(17)
      expect(first.text).not.toContain("private")
      expect(first.text).toContain("background-0: exit unknown")
      expect(first.text).toContain("background-1: signal SIGTERM")
      expect(first.text).not.toContain("background-16:")
      expect(turn.notice()?.text).toBe(first.text)
      first.acknowledge()
      const next = turn.notice()
      expect(next?.text).toContain("background-16: exit 16")
      expect(next?.text).not.toContain("background-17:")
      next?.acknowledge()
      turn.polled(jobs[16])
      expect(turn.notice()?.text).not.toContain("background-16:")
    }),
  )

  const start = Effect.fn("test.startShellJob")(function* (sessionID: SessionID, keep?: boolean) {
    const dir = (yield* TestInstance).directory
    const owner = { directory: dir, sessionID }
    let receipt: Promise<Tool.BackgroundShellReceipt> | undefined
    const result = yield* run(
      {
        description: "Start a background test shell",
        command: "echo job-ready; sleep 25",
        background: true,
        shell: "bash",
        keep_alive_on_exit: keep,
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

  jobTests.instance("only the owning session can stop a live job, through destructive permission", () =>
    Effect.gen(function* () {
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
    }),
  )

  jobTests.instance("poll waits for the original host exit, without trusting files or stopping the job on timeout or abort", () =>
    Effect.gen(function* () {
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
    }),
  )

  jobTests.instance("one waiting poll returns the log and real exit even when no status file can be written", () =>
    Effect.gen(function* () {
      const directory = (yield* TestInstance).directory
      const receipts = new ShellReceipts(ctx.sessionID)
      const job = yield* run({
        command: "echo first; while [ ! -f release ]; do sleep 0.05; done; echo last; exit 7",
        shell: "bash",
        description: "Wait for the verification input",
        background: true,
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
    }),
  )

  jobTests.instance("archive and deletion stop opted-in jobs only, preserving the default and other sessions", () =>
    Effect.gen(function* () {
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
    }),
  )

  if (process.platform === "win32" && bash) {
    for (const reason of ["abort", "timeout"]) {
      jobTests.instance(`Git Bash ${reason} stops nested scripts before the next command and preserves a sibling`, () =>
        Effect.gen(function* () {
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
              timeout: reason === "timeout" ? 3000 : 10000,
              description: "Cancel a nested Git Bash pipeline",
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
        }),
      )
    }
  }
})

describe("tool.shell background", () => {
  it.live("bounds repeated background polls and notices appends, truncation and replacement", () =>
    Effect.gen(function* () {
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
    }),
  )

  it.live("holds a split emoji until complete and limits the tail to 80 lines", () =>
    Effect.gen(function* () {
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
    }),
  )

  it.live(
    "returns immediately and writes output to the log",
    () =>
      Effect.gen(function* () {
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
      }),
    20_000,
  )

  it.live(
    "records the real terminal status for a quiet exit 0 and for a nonzero exit",
    () =>
      Effect.gen(function* () {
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
            const badFields = backgroundFields(bad.output)
            expect(yield* waitStatus(badFields.status)).toBe("exit 3")
          }),
        )
      }),
    30_000,
  )

  it.live(
    "creates a unique job directory and log per background call",
    () =>
      Effect.gen(function* () {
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
      }),
    30_000,
  )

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

  it.live(
    "never reports success when the terminal status is missing",
    () =>
      Effect.gen(function* () {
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
      }),
    30_000,
  )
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
        cwd: projectRoot,
        cols: 100,
        rows: 30,
        name: "xterm",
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
    it.live(
      "keeps a background job's direct console writes out of the host PTY",
      () =>
        Effect.gen(function* () {
          const marker = `BACKGROUND_CONSOLE_${Date.now()}_${Math.random().toString(16).slice(2)}`
          const result = yield* runConsoleFixture("real", marker)
          expect(result.terminal).not.toContain(marker)
          expect(yield* waitStatus(result.status)).toBe("exit 0")
          const log = yield* Effect.promise(() => fs.readFile(result.log, "utf8"))
          expect(log).toContain("PROBE_STDOUT")
          expect(log).toContain("PROBE_STDERR")
        }),
      30_000,
    )

    it.live(
      "positive control: the legacy spawn leaks the same console write",
      () =>
        Effect.gen(function* () {
          const marker = `BACKGROUND_CONSOLE_${Date.now()}_${Math.random().toString(16).slice(2)}`
          const result = yield* runConsoleFixture("legacy", marker)
          expect(result.terminal).toContain(marker)
          expect(yield* waitStatus(result.status)).toBe("exit 0")
        }),
      30_000,
    )

    it.live(
      "keeps the background job alive after the host console closes",
      () =>
        Effect.gen(function* () {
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
        }),
      30_000,
    )
  })
}

it.live("compacts a completed Bun test run only after preserving its full output", () =>
  Effect.gen(function* () {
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
  }),
)
