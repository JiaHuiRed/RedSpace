import { profileDirectory } from "@redcode-ai/core/profile"
import { Effect, Fiber, Stream } from "effect"
import os from "os"
import { mkdirSync, mkdtempSync } from "node:fs"
import * as Tool from "./tool"
import path from "path"
import * as Log from "@redcode-ai/core/util/log"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { IsolationBoundaryRef } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { projectRoot } from "@/project/root"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Shell } from "@/shell/shell"
import { ShellJobs } from "@/shell/jobs"
import { CurrentShellReceipts } from "@/shell/receipts"
import { TaskOwner } from "./task-dependencies"
import { launch } from "./shell/launch"
import { ShellID } from "./shell/id"
import { ShellDelivery } from "./shell/delivery"
import { ShellOutput } from "./shell/output"
import { ShellPoll } from "./shell/poll"
import { checkEncoding, gitRedline, shellRedline } from "./shell/redline"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import { commandName, isWindowsExecutable } from "./command-name"

export { Parameters } from "./shell/prompt"

const LONG_SLEEP_SECONDS = 25
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])

// 260728 Karina FILES/CMD_FILES 回答的是"这个命令带不带路径参数"（驱动 external_directory
// 扫描），此前被直接当成"这个命令有没有破坏性"用了，于是 cd / cat / dir / type /
// get-content / set-location 这些只读和导航命令全被标成 destructive，弹的是最重的那种授权。
// 破坏性单独一张表：只收会删除、覆盖、改权限的，创建类（mkdir/new-item/touch）和
// 纯读取、纯导航都不算。
const DESTRUCTIVE = new Set([
  "rm",
  "cp",
  "mv",
  "chmod",
  "chown",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "rename-item",
  // cmd
  "copy",
  "del",
  "erase",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  // 260731 Red 进程/系统级破坏命令。文件操作表和 git 门都管不到它们：
  // taskkill 杀进程、shutdown 关机、clear-content 清空文件（内容没了文件还在）、
  // reg delete / format / diskpart / sc delete / schtasks / vssadmin / bcdedit
  // 都是系统级改动，agent 不该静默执行。reg/sc/schtasks/vssadmin/bcdedit 有只读
  // 用法（query/list/enum），但 agent 极少用它们做只读诊断，整命令进门宁可多问。
  "taskkill",
  "stop-process",
  "shutdown",
  "stop-computer",
  "restart-computer",
  "clear-content",
  "reg",
  "format",
  "format-volume",
  "diskpart",
  "sc",
  "schtasks",
  "vssadmin",
  "bcdedit",
])
// 260730 Karina git 写操作纳入 destructive 门。上面那张表只收文件操作命令，git 一个字
// 都没有 —— 于是 `cp` 会弹授权，`git push --force`、`git reset --hard`、`git clean -fd`
// 反而静默执行。哥哥 07-30 在某项目里被自作主张 commit 了一次，就是从这个口子过去的
// （AGENTS.md 的红线写的是"不擅自 push / amend / tag"，连 commit 都没覆盖，而且那只是
// 提示词，本来也没有强制力）。
//
// 用**白名单反向判定**：只读子命令放行，其余一律进授权门。不用"危险子命令黑名单"是因为
// 黑名单漏一个就是静默执行，白名单漏一个只是多问一次 —— 今天一整天的教训都是"静默的
// 损坏最贵"。stash / remote / config / tag 故意不放进白名单：它们都有会改状态的用法，
// 按子命令一刀切分不开，宁可多问一次。
const GIT_READONLY = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "describe",
  "shortlog",
  "whatchanged",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "cat-file",
  "for-each-ref",
  "name-rev",
  "merge-base",
  "symbolic-ref",
  "count-objects",
  "check-ignore",
  "grep",
  "version",
  "help",
  "fetch",
])
// git 自己的全局开关里这几个要吃掉后面一个参数，否则会把参数当成子命令
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
// `git branch` 裸用是列分支（agent 高频，别拦），带这些开关才是改动
const GIT_BRANCH_WRITE = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
])

function checkGit(scan: Scan, args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (GIT_VALUE_FLAGS.has(token)) {
      if (token === "-c" && /^core\.hookspath=/i.test(args[i + 1])) scan.redline = true
      i++
      continue
    }
    if (token.startsWith("-")) continue
    const sub = token.toLowerCase()
    const rest = args.slice(i + 1)
    scan.destructive ||= sub === "branch" ? rest.some((t) => GIT_BRANCH_WRITE.has(t)) : !GIT_READONLY.has(sub)
    scan.redline ||= gitRedline(sub, rest)
    return
  }
}

const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
  destructive: boolean
  redline: boolean
  nestedPwsh?: boolean
}

// 261124 Red 前台与后台共用一套显式 metadata 形状：exit 是 number|null（后台/中断/超时
// 未观察到退出），outputPath 只在截断落盘时出现。此前靠两个返回分支各自推断联合类型，
// TS5 在 Tool.define 的 Result 泛型上对不上；用类型别名（接口没有隐式索引签名）满足
// Tool.Metadata 约束，不靠 cast 抹平。
type ShellMetadata = {
  deliveries?: ShellDelivery.Receipt[]
  output: string
  exit: number | null
  signal?: string
  polledExit?: number | string | null
  polledStopped?: boolean
  backgroundExit?: string
  backgroundStopped?: boolean
  backgroundJob?: { dir: string; pid: number; keep_alive_on_exit: boolean }
  shell: string
  description: string
  truncated: boolean
  outputPath?: string
}
type ShellResult = Tool.ExecuteResult<ShellMetadata>

export const log = Log.create({ service: "shell-tool" })

// 261119 Red 中断/超时只说明「命令没有正常返回」，不说明副作用没发生。模型曾据此重复
// 启动已经跑起来的 dev 服务（迁移审计 P1），文案必须逼它先验证现实状态再决定重试。
export function outcomeNotes(input: { aborted: boolean; expired: boolean; timeout: number }) {
  const notes: string[] = []
  if (input.expired)
    notes.push(
      `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds. The command may have already produced side effects left behind by a background process; verify the actual state before retrying.`,
    )
  if (input.aborted)
    notes.push(
      "The command was interrupted before it returned. Its exit status is unknown and any process it started may still be running — verify the actual state (port/process) before retrying.",
    )
  return notes
}

// 261123 Red 只识别开头的字面等待；不解释脚本、变量或后台运算符。
function startsWithLongSleep(command: string, shell: string) {
  const text = command.trimStart()
  if (Shell.ps(shell)) {
    const match =
      /^(?:start-sleep|sleep)[ \t]+(?:(-seconds|-milliseconds)[ \t]+)?(\d+(?:\.\d+)?)[ \t]*(?:$|[;\r\n]|&&|\|\|)/i.exec(
        text,
      )
    return !!match && Number(match[2]) >= LONG_SLEEP_SECONDS * (match[1]?.toLowerCase() === "-milliseconds" ? 1000 : 1)
  }
  if (!Shell.posix(shell)) return false
  const match = /^sleep[ \t]+(\d+(?:\.\d+)?)[ \t]*(?:$|[;\r\n]|&&|\|\|)/.exec(text)
  return !!match && Number(match[1]) >= LONG_SLEEP_SECONDS
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

// 261017 Red 权限通配符不懂 argv；先验证单条字面量 Git 查询，再按原命令和真实路径授权。
// 决策：docs/notes/implemented/bug-fix/2026-10-17-explore-scoped-git-queries.md
function exploreGitDirectory(root: Node): string | undefined {
  const reject = () => {
    // 261024 Red 文案带允许形状：上次 RedMon 实证零指导 = 盲试 3 次 → 重复失败熔断。
    //   固定短句、不回显命令，错误输出长度保持有界。
    throw new Error(
      "Explore only supports literal read-only Git queries: git log/show/diff/blame/rev-parse/ls-files/branch, with or without `git -C <dir>` (rev-list only `--count HEAD|--all`). No shell composition, redirection, globs, --output/--no-index, or aliases.",
    )
  }
  const nodes = commands(root)
  if (
    root.hasError ||
    nodes.length !== 1 ||
    nodes[0].text.trim() !== root.text.trim() ||
    /[$`;&|<>\u0000-\u001f]/.test(root.text)
  )
    return reject()
  const tokens = parts(nodes[0]).map((item) => {
    const value = unquote(item.text)
    if (
      /['"]/.test(value) ||
      (value === item.text && (/[\\*?[\]{}()]/.test(value) || value.startsWith("~"))) ||
      (process.platform !== "win32" && item.text.startsWith('"') && value.includes("\\"))
    )
      return reject()
    return value
  })
  if (tokens[0] !== "git") return reject()
  const directory = tokens[1] === "-C" ? tokens[2] : undefined
  if (tokens[1] === "-C" && (!directory || directory.startsWith("-"))) return reject()
  if (directory && process.platform === "win32" && /^[a-z]:(?:[^/\\]|$)/i.test(directory)) return reject()
  const args = tokens.slice(directory === undefined ? 1 : 3)
  // 261024 Red 跨工程派发演进：-C 分支从「仓库自证 4 条」扩到与无 -C 同一条只读清单。
  //   explore 被派到目标仓库后自然 git 查询必经 -C，旧窄桩让每条合规查询撞墙到熔断
  //   （实证 RedMon 会话 3 连拒：log --oneline / status --short）。信任边界不变：目录
  //   解析真实路径后，实例上下文内 = 裸 git 同一既有边界（git 配置/alias 在内，见
  //   2026-10-17 note）；上下文外仍由 caller 分流走 external_directory 授权（explore 默认 deny）。
  if (args[0] === "rev-list") {
    if (!(args.length === 3 && args[1] === "--count" && ["HEAD", "--all"].includes(args[2]))) return reject()
    return directory
  }
  // 261025 Red status 放行（用户裁定）：只写 .git/index stat cache（git 内部缓存，非工作区），
  //   与只读子代理的实际威胁模型（不碰工作区、不碰远端）不冲突；纯读组合替代的教学成本更高。
  if (!["log", "show", "diff", "status", "blame", "rev-parse", "ls-files", "branch"].includes(args[0]))
    return reject()
  if (
    args.some((arg) => {
      const flag = arg.split("=")[0]
      return (
        arg.startsWith("-o") ||
        (flag.length > 2 &&
          ["--output", "--ext-diff", "--textconv", "--no-index"].some((unsafe) => unsafe.startsWith(flag)))
      )
    })
  )
    return reject()
  if (
    args[0] === "branch" &&
    !args
      .slice(1)
      .every((arg) =>
        ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--verbose", "--show-current", "--list"].includes(arg),
      )
  )
    return reject()
  // 261024 Red 返回目录而非 undefined：无 -C 时本就是 undefined 行为不变；-C 时交给
  //   caller 做 realPath + external_directory 分流（旧窄桩下七子命令路径对 -C 不可达，
  //   return undefined 恰好正确——扩容后这里是外部目录授权的唯一入口）。
  return directory
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

// A quoted argument is data unless the command is a shell executing a script.
// Substitutions and pipelines already have their own command nodes.
function checkCommand(scan: Scan, node: Node, tokens: string[], depth = 0): Effect.Effect<void> {
  return Effect.gen(function* () {
    const cmd = path.basename(commandName(tokens[0]) ?? "").toLowerCase()
    if (process.platform === "win32" && cmd === "powershell")
      throw new Error('Windows PowerShell 5.1 is not supported. Use shell="powershell" (7+, UTF-8) with the command itself or & "./script.ps1".')
    if (process.platform === "win32" && cmd === "pwsh") scan.nestedPwsh = true
    const args = tokens.slice(1).map(unquote)
    if (cmd === "git") checkGit(scan, args)
    if (DESTRUCTIVE.has(cmd)) scan.destructive = true
    scan.redline ||= shellRedline(cmd, args)
    if (/^(?:set-content|add-content|out-file|tee-object)$/.test(cmd)) {
      const utf8 = args.some((s, i) => /^-encoding$/i.test(s) && /^utf-?8(?:nobom|bom)?$/i.test(args[i + 1]))
      if (!utf8) {
        const parent = node.parent
        checkEncoding(parent?.type === "pipeline" || parent?.type === "pipeline_chain" ? parent.text : node.text)
      }
    }
    if (cmd === "echo") {
      const statement = node.parent?.type === "redirected_statement" ? node.parent : node
      const redirects = statement.descendantsOfType(["file_redirect", "redirection"])
      if (redirects.some((item) => item && /^1?>>?(?![>&])/.test(item.text))) checkEncoding(statement.text)
    }

    const ps = cmd === "powershell" || cmd === "pwsh"
    if (!ps && !/^(?:sh|bash|zsh|cmd)$/.test(cmd)) return
    const flag = args.findIndex((arg) => ps ? /^-(?:c|command)$/i.test(arg) : cmd === "cmd" ? /^\/c$/i.test(arg) : /^-[a-z]*c$/.test(arg))
    if (flag < 0 || !args[flag + 1]) return
    const script = ps || cmd === "cmd" ? args.slice(flag + 1).join(" ") : args[flag + 1]
    if (depth >= 4) {
      scan.redline = true
      return
    }
    yield* Effect.acquireUseRelease(parse(script, ps), (tree) => Effect.gen(function* () {
      if (ps) checkDotNetWrites(tree.rootNode)
      const nested = commands(tree.rootNode)
      if (!nested.length) scan.redline = true
      for (const child of nested) yield* checkCommand(scan, child, parts(child).map((part) => part.text), depth + 1)
    }), (tree) => Effect.sync(() => tree.delete()))
  })
}

function checkDotNetWrites(root: Node) {
  for (const call of root.descendantsOfType("invokation_expression")) {
    if (!call || !/^\[(?:System\.)?IO\.File\]::Write/i.test(call.text)) continue
    if (!/\[(?:System\.)?Text\.Encoding\]::UTF8\b/i.test(call.text)) checkEncoding(call.text)
  }
}

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan) {
  if (scan.dirs.size > 0) {
    const globs = Array.from(scan.dirs).map((dir) => {
      if (process.platform === "win32") return AppFileSystem.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {},
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: scan.destructive ? "destructive" : ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: scan.redline ? [] : Array.from(scan.always),
    metadata: scan.redline ? { redline: true } : {},
  })
})

// 260728 Karina 输出按 UTF-8 解（shell.ts 里 Stream.decodeText 默认就是 UTF-8），但
// Windows PowerShell 5.1 默认按系统 ANSI 代码页写 stdout/stderr —— 中文 Windows 上是
// GBK(936)。结果任何带中文的输出、以及 PowerShell 自己的报错信息，到工具输出里全是乱码，
// 模型读到的就是 "����λ�� ��:1 �ַ�"。发现于 shell abort 测试的报错内容。
// clipboard.ts:129 早就单独这么干过一次，这里补上通用的：进命令前先把控制台输出编码
// 和 $OutputEncoding 都置成 UTF-8。$OutputEncoding 管的是管道传给下游原生程序的编码。
const PS_UTF8 =
  "if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7+ required' }; " +
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding; "

// 260730 Karina 上面那行只管输出，读侧还漏着：Get-Content 在 Windows PowerShell 5.1
// 里默认按系统 ANSI 代码页解码（中文 Windows = GBK 936），读一个 UTF-8 中文文件进来
// 就已经是乱码了 —— "中文测试" 读成 "涓枃娴嬭瘯"。之后不管怎么写回都是在写乱码，
// 写入侧的 detectGarbled 护栏也拦不住（PUA/FFFD 占比不够）。07-30 dossier 的
// index.html 就是这么被 Get-Content + WriteAllLines 毁掉的。
//
// 只改读侧：5.1 里给写侧 cmdlet 指定 utf8 会强制写出 BOM，代价大于收益；写文件本来就
// 该走 write/edit 工具（shell/prompt.ts 已经这么要求）。显式带了 -Encoding 的命令不受
// 影响（PSDefaultParameterValues 只在参数缺省时生效），Env:/Function: 等非文件系统
// provider 实测也不报错。PS 7+ 本来就是 UTF-8，这几行是无害的空操作。
const PS_READ_UTF8 = [
  "$PSDefaultParameterValues['Get-Content:Encoding']='utf8'",
  "$PSDefaultParameterValues['Import-Csv:Encoding']='utf8'",
  "$PSDefaultParameterValues['Select-String:Encoding']='utf8'",
  "",
].join("; ")

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32" && Shell.ps(shell)) {
    return ChildProcess.make(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_UTF8 + PS_READ_UTF8 + command],
      {
        cwd,
        env,
        stdin: "ignore",
        detached: false,
      },
    )
  }

  return ChildProcess.make(command, [], {
    shell,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}

// 261124 Red 后台模式直接走 node:child_process：stdout/stderr 指向日志文件、detached +
// unref，工具返回后子进程继续跑，也不把 stdio 管道留给宿主（正是前台挂住的根源）。
function backgroundArgv(shell: string, command: string) {
  if (process.platform === "win32" && Shell.ps(shell))
    return {
      file: shell,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_UTF8 + PS_READ_UTF8 + command],
    }
  if (Shell.name(shell) === "cmd") return { file: shell, args: ["/d", "/s", "/c", command] }
  return { file: shell, args: ["-c", command] }
}

const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* AppFileSystem.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const defaultTimeout = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000
    const maxTimeout = flags.bashMaxTimeoutMs ?? 10 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return AppFileSystem.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && AppFileSystem.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return AppFileSystem.normalizePath(path.resolve(root, AppFileSystem.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
        destructive: false,
        redline: false,
      }
      const shellKind = ShellID.toKind(Shell.name(shell))
      let seen = 0
      if (ps) checkDotNetWrites(root)

      for (const node of commands(root)) {
        seen++
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const rawCmd = tokens[0]
        const cmd = ps || shellKind === "cmd" ? commandName(rawCmd)?.toLowerCase() : commandName(rawCmd)
        // 260913 Red 带引号的 "cd.exe" 也要认出是外部可执行文件，不能享受 CWD 内建豁免。
        const isWindowsExe = isWindowsExecutable(rawCmd)

        yield* checkCommand(scan, node, tokens)

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            log.info("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !(CWD.has(cmd) && !isWindowsExe))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      // 260730 Karina 一个命令都解析不出来时不能静默放行。ask() 里 `patterns.size === 0`
      // 就直接 return，本意是给 cd 这类纯导航命令留口子（它们被 CWD 拦在 patterns 之外），
      // 但 tree-sitter 解析失败时 patterns 同样是空的 —— 于是**任何解析不了的写法都绕过了
      // 整个授权门**。实测 PowerShell 下 `git checkout -- .` 就解析不出命令节点，一路直接执行。
      // 解析不出来 = 不知道它要干什么，那就更该问。回退成拿整条原始命令去要授权。
      if (seen === 0) {
        const raw = source(root).trim()
        if (raw) {
          scan.patterns.add(raw)
          scan.always.add(raw)
          // 结构解析不出来，至少按空白切一遍跑同样的破坏性判定 —— 否则 `git checkout -- .`
          // 这种真该拦的命令，会因为"解析失败"反而降级成最轻的授权。
          yield* checkCommand(scan, root, raw.split(/\s+/))
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      // 260913 Red 隔离 run 里把 git 钉在被分配的 worktree 上：GIT_DIR 指向 worktree 的 .git
      // gitfile、GIT_WORK_TREE 指向 worktree 根。实测 GIT_DIR 会压过命令行的 git -C <父仓库>，
      // 所以 add/commit 落不到主仓库 index，并行子代理的提交不会再互相污染。
      const boundary = yield* IsolationBoundaryRef
      const isolation =
        boundary === undefined
          ? {}
          : {
              GIT_DIR: path.join(boundary, ".git"),
              GIT_WORK_TREE: boundary,
            }
      // 261105 Red 会话上下文随每次 Bash 调用注入：命令模板的 shell 块已改为转交 Bash 工具
      // 执行（解析期不再代跑），脚本靠这组变量区分会话/定位项目。PROJECT_ROOT 是会话创建
      // 目录，不随 cd 漂移。见 docs/notes/implemented/feature/2026-11-05-zcode-v3.17.2-absorption.md
      // 261105 Red 审计 RC-015-06：保留变量最后赋值——shell.env 插件返回同名键时不能
      // 覆盖会话上下文与 worktree 隔离边界，否则脚本会定位到错误会话/仓库。
      const instance = yield* InstanceState.context
      return {
        ...process.env,
        ...extra.env,
        ...isolation,
        REDCODE_SESSION_ID: ctx.sessionID,
        REDCODE_PROJECT_ROOT: projectRoot(instance),
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        description: string
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const capture = ShellOutput.capture(
        limits,
        trunc,
        (output) => ctx.metadata({ metadata: { output, description: input.description } }),
        input.command,
        ctx.extra?.programmatic ? "program" : "model",
      )
      yield* ctx.metadata({
        metadata: {
          output: "",
          description: input.description,
        },
      })

      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(cmd(input.shell, input.command, input.cwd, input.env))

          const reader = yield* Effect.forkScoped(capture.read(Stream.decodeText(handle.all)))

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          // A signal is a terminal status. A failed status read must also end the wait.
          const exit = yield* Effect.raceAllFirst([
            handle.exitStatus,
            Effect.as(abort, { _tag: "abort" } as const),
            Effect.as(Effect.sleep(input.timeout + 100), { _tag: "timeout" } as const),
          ])

          if (exit._tag === "abort" || exit._tag === "timeout") {
            // 261119 Red kill 失败只是「没能确认终止」，不能把整个工具变成 defect 而吞掉
            // 已产出的输出与中断语义；进程可能仍在运行，文案里已提示先验证。
            yield* handle
              .kill({ forceKillAfter: "3 seconds" })
              .pipe(Effect.catch((error) => Effect.sync(() => log.warn("kill.failed", { reason: exit._tag, error }))))
          }

          // 261124 Red 后台子进程继承 stdout 句柄时 pipe 不随宿主退出关闭（Start-Process
          //   实测：pwsh 已 exit，流仍被孙进程持有到它跑完）。spawn 侧已改为以 exit 收口，
          //   reader 这里同步处理：先给正常进程 1s 把管道里剩余输出读完，再中断；
          //   scope 收尾会主动中断 reader，先让它刷完已收到的尾批，再生成最终记录。
          yield* Fiber.await(reader).pipe(Effect.timeout("1 second"), Effect.ignore)

          return exit
        }),
      ).pipe(Effect.orDie)

      const code = outcome._tag === "Exited" ? outcome.code : null
      const meta = outcomeNotes({
        aborted: outcome._tag === "abort",
        expired: outcome._tag === "timeout",
        timeout: input.timeout,
      })
      if (outcome._tag === "Signaled") meta.push(`Terminated by signal ${outcome.signal}`)
      if (code !== null && code !== 0) meta.push(`Exit code ${code}`)
      yield* capture.publish()
      const captured = yield* capture.finish(code)
      let output = captured.output || "(no output)"

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      const result: ShellResult = {
        title: input.description,
        metadata: {
          ...captured.metadata,
          output: captured.metadata.output || output,
          exit: code,
          ...(outcome._tag === "Signaled" ? { signal: outcome.signal } : {}),
          // 261010 Red 双 Shell 后实际执行者不再必然等于工具默认，GUI 与诊断需要真实选择。
          shell: Shell.name(input.shell),
          description: input.description,
        },
        output,
      }
      return result
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const { shell, name } = Shell.agentDefault(cfg)
        const limits = yield* trunc.limits()
        // 260803 Red workspace temp: point ${tmp} at the workspace's own
        // .redcode/temp instead of the global C-drive temp dir
        const instanceCtx = yield* InstanceState.context
        const tmpDir = path.join(instanceCtx.directory, profileDirectory(), "temp")
        mkdirSync(tmpDir, { recursive: true })
        const prompt = ShellPrompt.render(name, process.platform, limits, tmpDir)
        log.info("shell tool using shell", { shell })

        const runBackground = (input: {
          shell: string
          selector: Parameters["shell"]
          command: string
          cwd: string
          env: NodeJS.ProcessEnv
          description: string
          sessionID: string
          keep?: boolean
          trackExit: Tool.Context["trackBackgroundShell"]
        }) =>
          Effect.gen(function* () {
            const owner = yield* TaskOwner
            const task = owner?.sessionID === input.sessionID ? owner : undefined
            if (task?.closed) return yield* Effect.interrupt
            const keep = input.keep ?? !task
            const jobDir = mkdtempSync(path.join(tmpDir, "background-"))
            const logPath = path.join(jobDir, ShellPoll.LOG)
            const statusPath = path.join(jobDir, ShellPoll.STATUS)
            const argv = backgroundArgv(input.shell, input.command)
            const { pid, receipt, completion } = yield* Effect.promise(() =>
              ShellJobs.start(
                {
                  directory: instanceCtx.directory,
                  sessionID: input.sessionID,
                  dir: jobDir,
                  keep,
                  taskOwner: task?.owner,
                  description: input.description,
                },
                (managed) => launch({ ...argv, cwd: input.cwd, env: input.env, logPath, statusPath, managed }),
              ),
            )
            input.trackExit?.(receipt())
            const receipts = yield* CurrentShellReceipts
            const notify = !task && receipts?.sessionID === input.sessionID
            if (receipts?.sessionID === input.sessionID) receipts.track(jobDir, completion, notify)
            if (task && !keep) {
              task.pending.set(
                jobDir,
                completion.completed.pipe(Effect.map((status) => `bash ${path.basename(jobDir)}: ${status}`)),
              )
            }
            const result: ShellResult = {
              title: input.description,
              metadata: {
                output: `Started in background (pid=${pid}). Log: ${logPath}`,
                exit: null,
                backgroundJob: { dir: jobDir, pid, keep_alive_on_exit: keep },
                shell: Shell.name(input.shell),
                description: input.description,
                truncated: false,
              },
              output: [
                "Started in background; this tool call returned without waiting.",
                `pid: ${pid}`,
                `job dir: ${jobDir}`,
                `log: ${logPath}`,
                `status: ${statusPath}`,
                `keep_alive_on_exit: ${keep}`,
                `Use ${ShellJobs.LIST} to list jobs. To stop this job, use ${ShellJobs.STOP} with the same workdir below.`,
                "",
                ...(notify
                  ? ["Continue independent work. Recent exits accompany active steps this turn; they do not wake an idle session."]
                  : []),
                "Launch is not success. Poll for logs; add timeout: 60000 to wait up to 60s for exit if blocked on this result:",
                `  shell: ${input.selector ?? "default"}`,
                `  workdir: ${jobDir}`,
                `  command: ${ShellPoll.COMMAND}`,
              ].join("\n"),
            }
            return result
          })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              // 261010 Red 单次显式选择：参数 > shellRouting.agentDefault > 工具默认。
              // 请求的 Shell 解析不到时明确报错，绝不静默换解释器；选中的值贯穿
              // 路径解析、语法解析、权限扫描与执行，保证「描述/解析器/执行同源」。
              const resolved = Shell.choose(params.shell, cfg.shellRouting?.agentDefault, shell, cfg.shell)
              if (!resolved) {
                throw new Error(
                  `Shell "${params.shell}" is not available on this machine. Install Git for Windows (bash) or PowerShell 7 (pwsh), or omit the shell parameter to use ${name}.`,
                )
              }
              if (startsWithLongSleep(params.command, resolved) && !params.background) {
                throw new Error(
                  `Foreground sleep of ${LONG_SLEEP_SECONDS} seconds or more is not allowed. ` +
                    "Use background: true for long waits, or check the condition directly.",
                )
              }
              const instanceCtx = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, resolved)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = Math.min(params.timeout ?? defaultTimeout, maxTimeout)
              const management = params.command === ShellJobs.LIST || params.command === ShellJobs.STOP
              if ((management || params.command === ShellPoll.COMMAND) && params.background)
                throw new Error("Job management commands cannot run in the background.")
              if (params.keep_alive_on_exit !== undefined && !params.background)
                throw new Error("keep_alive_on_exit requires background: true.")
              const outputs = ShellDelivery.resolve(cwd, params.deliver)
              if (outputs.length && (params.background || management || params.command === ShellPoll.COMMAND))
                throw new Error("deliver requires a foreground command.")
              const ps = Shell.ps(resolved)
              const nestedPwsh = yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  if (ctx.agent === "explore" && Shell.name(resolved) === "cmd")
                    throw new Error("Explore Git queries require bash or PowerShell, not cmd.")
                  const gitDirectory = ctx.agent === "explore" ? exploreGitDirectory(tree.rootNode) : undefined
                  const scan = yield* collect(tree.rootNode, cwd, ps, resolved, instanceCtx)
                  if (gitDirectory !== undefined) {
                    const directory = yield* fs
                      .realPath(yield* resolvePath(gitDirectory, cwd, resolved))
                      .pipe(Effect.orDie)
                    if (!containsPath(directory, instanceCtx)) scan.dirs.add(directory)
                  }
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  for (const file of ShellDelivery.paths(outputs)) {
                    if (!containsPath(file, instanceCtx)) scan.dirs.add(path.dirname(file))
                  }
                  if (params.command === ShellJobs.STOP) {
                    scan.destructive = true
                    scan.patterns = new Set([ShellJobs.STOP + " " + path.basename(cwd)])
                  }
                  yield* ask(ctx, scan)
                  return !ps && scan.nestedPwsh
                }),
              )

              // Built-ins must pass the usual tool and directory checks. Never forward them to a shell.
              if (management) {
                const owner = { sessionID: ctx.sessionID, directory: instanceCtx.directory }
                const output =
                  params.command === ShellJobs.LIST
                    ? ShellJobs.list(owner)
                    : yield* Effect.promise(() => ShellJobs.stop(owner, cwd))
                return {
                  title: params.description,
                  output,
                  metadata: {
                    output,
                    exit: 0,
                    shell: Shell.name(resolved),
                    description: params.description,
                    truncated: false,
                  },
                } satisfies ShellResult
              }
              if (params.command === ShellPoll.COMMAND) {
                const turn = yield* CurrentShellReceipts
                const receipts = turn?.sessionID === ctx.sessionID ? turn : undefined
                const host = receipts?.get(cwd) ??
                  ShellJobs.completion({ directory: instanceCtx.directory, sessionID: ctx.sessionID }, cwd)
                if (host && params.timeout !== undefined && !host.status) yield* host.wait(timeout, ctx.abort)
                const { exit, ...result } = yield* ShellPoll.read(tmpDir, cwd, ctx.sessionID, limits, host)
                if (host && exit) receipts?.polled(host)
                // exit: 0 belongs to the reader, not to the job it inspected.
                const status = /^(?:exit (-?\d{1,10})|signal (SIG[A-Z0-9]{1,24}))$/.exec(exit ?? "")
                const task = yield* TaskOwner
                if (exit && task?.sessionID === ctx.sessionID && task.pending.has(cwd))
                  task.polled.set(cwd, `bash ${path.basename(cwd)}: ${exit}`)
                return {
                  title: params.description,
                  output: result.output,
                  metadata: {
                    ...result,
                    output: ShellOutput.suffix(result.output, ShellOutput.PREVIEW_BYTES),
                    exit: 0,
                    polledExit: status?.[1] ? Number(status[1]) : status?.[2] ?? null,
                    ...(host && exit?.startsWith("stopped: ") && { polledStopped: true }),
                    shell: Shell.name(resolved),
                    description: params.description,
                  },
                } satisfies ShellResult
              }
              const advise = (result: ShellResult) => nestedPwsh
                ? { ...result, output: result.output + '\nNested pwsh can garble output. Next time use shell="powershell" directly for UTF-8.' }
                : result
              if (params.background) {
                return advise(yield* runBackground({
                  shell: resolved,
                  selector: params.shell,
                  sessionID: ctx.sessionID,
                  keep: params.keep_alive_on_exit,
                  trackExit: ctx.trackBackgroundShell,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  description: params.description,
                }))
              }

              const finish = outputs.length ? yield* Effect.promise(() => ShellDelivery.watch(outputs)) : undefined
              const result = yield* run(
                {
                  shell: resolved,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  description: params.description,
                },
                ctx,
              )
              if (!finish || result.metadata.exit !== 0) return advise(result)
              const deliveries = yield* Effect.promise(finish)
              const summary = deliveries.map((item) => item.path + " (" + item.bytes + " B)").join("\n")
              return advise({
                ...result,
                metadata: { ...result.metadata, deliveries },
                output: result.output + "\nVerified outputs: " + (summary || "none"),
              })
            }),
        }
      })
  }),
)
