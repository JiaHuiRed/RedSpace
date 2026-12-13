/**
 * PtyManager — PTY 会话管理（bun-pty 后端）。
 * 与 TerminalManager（pipe stdio）并存：PTY 适合交互式程序（REPL、全屏 TUI、需 stdin 的进程）。
 * 输出按行级 ring buffer 滚动（PTY_MAX_BUFFER_LINES），支持 regex 过滤与行号分页。
 */

import { spawn, type IPty } from "bun-pty"
import { randomUUID } from "node:crypto"
import { DEFAULT_COMMAND_TIMEOUT, PTY_MAX_BUFFER_LINES } from "./config"

export interface PtySession {
  id: string
  pid: number
  pty: IPty
  command: string
  args: string[]
  title?: string
  startTime: number
  /** 行级 ring buffer（不含换行符） */
  lines: string[]
  /** 未完成行（chunk 尾部无换行的残段，跨 chunk 拼接） */
  pendingLine: string
  /** 内部游标用累计行号，避免滚动后失效。对外 offset 仍从当前缓冲区的第 0 行起算。 */
  firstLine: number
  readCursor: number
  /** 条件等待独立记住上次命中位置，不消费 read 的日志。 */
  waitCursor: number
  waiters: Set<() => void>
  exited: boolean
  exitCode: number | null
  error?: string
  /** 超时自毁定时器 */
  timeoutTimer?: ReturnType<typeof setTimeout>
}

export interface PtySpawnOptions {
  cwd?: string
  title?: string
  cols?: number
  rows?: number
  env?: Record<string, string>
  timeoutSeconds?: number
}

export interface PtyReadOptions {
  offset?: number
  limit?: number
  pattern?: string
  ignoreCase?: boolean
  /** 剥除 ANSI 转义序列（终端初始化/颜色码），默认 true——agent 读的是文本不是控制码 */
  stripAnsi?: boolean
}

export interface PtyReadResult {
  output: string
  offset: number
  nextOffset: number
  droppedLines: number
  totalLines: number
  matched: number
  exited: boolean
  exitCode: number | null
}

export interface PtyWaitResult {
  output: string
  reason: "matched" | "exited" | "timeout"
  cursor: number
  truncated: boolean
  exited: boolean
  exitCode: number | null
  ok: boolean
}

/** 解码 `\xNN` 转义序列（agent 在 JSON 里写 "\\x03" → 运行时 "\x03" → Ctrl+C）。 */
function decodeEscapes(data: string): string {
  return data.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
}

/** 剥除 ANSI CSI/OSC 转义序列（终端初始化、颜色码、标题设置等）。 */
function stripAnsiSeq(line: string): string {
  return line
    .replace(/\u001b\][^\u0007]*\u0007/g, "") // OSC: ESC ] ... BEL
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "") // CSI: ESC [ ... letter
    .replace(/\u001b[()][0-9A-B]/g, "") // charset select
}

// 条件等待只回传命中行或最近几行诊断，完整日志仍可用 pty_read 读取。
const WAIT_PREVIEW_BYTES = 4096

function waitPreview(text: string, matchIndex?: number) {
  if (Buffer.byteLength(text) <= WAIT_PREVIEW_BYTES) return { output: text, truncated: false }
  if (matchIndex === undefined) {
    // 诊断保留结尾，跳过截断点处不完整的 UTF-8 字符。
    const tail = Buffer.from(text.slice(-WAIT_PREVIEW_BYTES))
    let start = tail.length - WAIT_PREVIEW_BYTES
    while ((tail[start] & 0xc0) === 0x80) start++
    return { output: tail.toString("utf8", start), truncated: true }
  }
  // 命中行保留匹配点前后的文本。Buffer.write 不会写入半个 UTF-8 字符。
  let start = Math.max(0, matchIndex - 128)
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--
  const buffer = Buffer.alloc(WAIT_PREVIEW_BYTES)
  const length = buffer.write(text.slice(start))
  return { output: buffer.toString("utf8", 0, length), truncated: true }
}

export class PtyManager {
  private sessions = new Map<string, PtySession>()

  // -- lifecycle ---------------------------------------------------------

  async spawnPty(
    command: string,
    args: string[] = [],
    options: PtySpawnOptions = {},
  ): Promise<{ sessionId: string; pid: number; initialOutput: string }> {
    if (!command) throw new Error("command is required")
    const sessionId = randomUUID()

    // bun-pty 的 env 要求 Record<string, string>；process.env 允许 undefined，过滤掉
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<
      string,
      string
    >

    const pty = spawn(command, args, {
      name: options.title ?? "redcode-pty",
      cols: options.cols ?? 100,
      rows: options.rows ?? 30,
      cwd: options.cwd,
      env: options.env ? { ...baseEnv, ...options.env } : baseEnv,
    })

    const session: PtySession = {
      id: sessionId,
      pid: pty.pid,
      pty,
      command,
      args,
      title: options.title,
      startTime: Date.now(),
      lines: [],
      pendingLine: "",
      firstLine: 0,
      readCursor: 0,
      waitCursor: 0,
      waiters: new Set(),
      exited: false,
      exitCode: null,
    }

    pty.onData((chunk) => this.handleData(session, chunk))
    pty.onExit(({ exitCode }) => this.finishSession(session, exitCode))

    if (options.timeoutSeconds && options.timeoutSeconds > 0) {
      session.timeoutTimer = setTimeout(() => {
        if (!session.exited) {
          session.error = `Timed out after ${options.timeoutSeconds}s`
          this.killSession(session)
        }
      }, options.timeoutSeconds * 1000)
    }

    this.sessions.set(sessionId, session)

    // 给进程一点时间产出初始输出（对齐 TerminalManager.startProcess 行为——
    // 否则 agent 在 spawn 返回后立即 write 会被启动中的 REPL 吞掉输入）
    await this.sleep(200)
    const initialOutput = session.lines.join("\n")

    return { sessionId, pid: pty.pid, initialOutput }
  }

  // -- I/O ---------------------------------------------------------------

  write(sessionId: string, data: string): void {
    const session = this.require(sessionId)
    if (session.exited) throw new Error(`PTY session ${sessionId} has already exited`)
    session.pty.write(decodeEscapes(data))
  }

  read(sessionId: string, options: PtyReadOptions = {}): PtyReadResult {
    const session = this.require(sessionId)
    const { lines, firstLine, readCursor } = session
    const offset = options.offset ?? Math.max(0, readCursor - firstLine)
    const limit = options.limit ?? 200
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer")
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer")

    // offset 与游标都指向原始行。过滤时保留 matched 总数，下一页从第一个未返回的匹配行起读。
    const regex = options.pattern ? new RegExp(options.pattern, options.ignoreCase ? "i" : "") : null
    const page: string[] = []
    const end = regex ? lines.length : Math.min(lines.length, offset + limit)
    let matched = 0
    let nextOffset = end
    for (let i = offset; i < end; i++) {
      const line = options.stripAnsi === false ? lines[i] : stripAnsiSeq(lines[i])
      if (regex && !regex.test(line)) continue
      matched++
      if (matched <= limit) page.push(line)
      else if (matched === limit + 1) nextOffset = i
    }
    if (options.offset === undefined) session.readCursor = firstLine + nextOffset

    return {
      output: page.join("\n"),
      offset,
      nextOffset,
      droppedLines: options.offset === undefined ? Math.max(0, firstLine - readCursor) : 0,
      totalLines: lines.length,
      matched: regex ? matched : Math.max(0, lines.length - offset),
      exited: session.exited,
      exitCode: session.exitCode,
    }
  }

  /** 默认等待退出；传 pattern 时也检查启动期间已写入、尚未读过的完整行。 */
  async wait(
    sessionId: string,
    options: { timeout?: number; pattern?: string; signal?: AbortSignal } = {},
  ): Promise<PtyWaitResult> {
    const session = this.require(sessionId)
    const { pattern, signal } = options
    // 条件等待须在 MCP 默认的 30s 请求期限前返回诊断。纯退出等待沿用原默认值。
    const timeout = options.timeout ?? (pattern ? 10_000 : DEFAULT_COMMAND_TIMEOUT)
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 2_147_483_647) throw new Error("Invalid timeout in ms")
    if (pattern !== undefined && (typeof pattern !== "string" || !pattern))
      throw new Error("Expected non-empty pattern")
    const regex = pattern ? new RegExp(pattern) : null
    const start = regex ? Math.max(session.readCursor, session.waitCursor) : session.firstLine + session.lines.length
    let next = start
    signal?.throwIfAborted()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish("timeout"), timeout)
      const cleanup = () => {
        clearTimeout(timer)
        session.waiters.delete(check)
        signal?.removeEventListener("abort", cancel)
      }
      const cancel = () => {
        cleanup()
        reject(signal?.reason)
      }
      const finish = (reason: PtyWaitResult["reason"], match?: RegExpExecArray) => {
        cleanup()
        const { firstLine, lines, exited, exitCode } = session
        const from = Math.max(0, start - firstLine)
        const tail = Math.max(from, lines.length - 10)
        const preview = match
          ? waitPreview(match.input, match.index)
          : regex
            ? waitPreview(lines.slice(tail).map(stripAnsiSeq).join("\n"))
            : { output: lines.slice(from).join("\n"), truncated: false }
        resolve({
          reason,
          output: preview.output,
          truncated: preview.truncated || start < firstLine || (!!regex && !match && tail > from),
          cursor: match ? next - firstLine : lines.length,
          exited,
          exitCode,
          ok: regex ? reason === "matched" : exited,
        })
      }
      const check = () => {
        if (regex) {
          next = Math.max(next, session.firstLine)
          while (next < session.firstLine + session.lines.length) {
            const match = regex.exec(stripAnsiSeq(session.lines[next - session.firstLine]))
            next++
            if (!match) continue
            session.waitCursor = Math.max(session.waitCursor, next)
            return finish("matched", match)
          }
        }
        if (session.exited) finish("exited")
      }
      session.waiters.add(check)
      signal?.addEventListener("abort", cancel, { once: true })
      check()
    })
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.require(sessionId)
    if (session.exited) throw new Error(`PTY session ${sessionId} has already exited`)
    session.pty.resize(cols, rows)
  }

  // -- termination -------------------------------------------------------

  kill(sessionId: string, cleanup = false): { exited: boolean; exitCode: number | null } {
    const session = this.require(sessionId)
    const result = this.killSession(session)
    if (cleanup) this.sessions.delete(sessionId)
    return result
  }

  // -- listing -----------------------------------------------------------

  list(): Array<{
    id: string
    pid: number
    command: string
    title?: string
    startedAt: number
    running: boolean
    lineCount: number
    exitCode: number | null
  }> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      pid: s.pid,
      command: s.command,
      title: s.title,
      startedAt: s.startTime,
      running: !s.exited,
      lineCount: s.lines.length,
      exitCode: s.exitCode,
    }))
  }

  // -- internal helpers --------------------------------------------------

  private require(sessionId: string): PtySession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`PTY session ${sessionId} not found`)
    return session
  }

  private handleData(session: PtySession, chunk: string): void {
    const combined = session.pendingLine + chunk
    const parts = combined.split(/\r\n|\n/)
    // 最后一段无换行 → 留给下一个 chunk
    session.pendingLine = parts.pop() ?? ""
    if (!parts.length) return
    for (const part of parts) {
      session.lines.push(part.replace(/\r$/, ""))
    }
    this.publish(session)
  }

  private publish(session: PtySession): void {
    const excess = session.lines.length - PTY_MAX_BUFFER_LINES
    if (excess > 0) {
      session.lines.splice(0, excess)
      session.firstLine += excess
    }
    for (const check of session.waiters) check()
  }

  private finishSession(session: PtySession, exitCode: number | null): void {
    if (session.exited) return
    if (session.timeoutTimer) clearTimeout(session.timeoutTimer)
    session.exited = true
    session.exitCode = exitCode
    if (session.pendingLine) {
      session.lines.push(session.pendingLine)
      session.pendingLine = ""
    }
    this.publish(session)
  }

  private killSession(session: PtySession): { exited: boolean; exitCode: number | null } {
    if (!session.exited) {
      this.finishSession(session, null)
      try {
        session.pty.kill()
      } catch {
        // best-effort
      }
      // Windows 兜底：ConPTY 树杀（bun-pty kill 只发信号，可能留子进程）
      if (process.platform === "win32") {
        try {
          const { spawn } = require("node:child_process") as typeof import("node:child_process")
          spawn("taskkill", ["/PID", String(session.pid), "/F", "/T"])
        } catch {
          // best-effort
        }
      }
    }
    return { exited: true, exitCode: session.exitCode }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }
}
