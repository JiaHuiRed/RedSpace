#!/usr/bin/env bun
/**
 * mcp-process-mgmt — MCP server for local process management.
 * Start, interact with, and terminate shell sessions via MCP tools.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { TerminalManager } from "./terminal-manager"
import { PtyManager } from "./pty-manager"

const manager = new TerminalManager()
const ptyManager = new PtyManager()

// -- Tool definitions -----------------------------------------------------

const TOOLS = [
  {
    name: "start_process",
    description:
      "Run shell command in a pipe session (omit for interactive shell). Returns session_id. Timeout ms, default 30000.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeout: { type: "number" },
      },
      required: [],
    },
  },
  {
    name: "list_processes",
    description: "List running and recent pipe sessions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "read_process_output",
    description: "Read pipe output by character offset and limit (default last 2000).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "send_input",
    description: "Write to pipe session stdin.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        input: { type: "string" },
      },
      required: ["session_id", "input"],
    },
  },
  {
    name: "wait_for_prompt",
    description: "Wait for REPL prompt or exit after input. Timeout ms, default 10000.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        timeout: { type: "number" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "stop_process",
    description: "Force-stop a pipe session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pty_spawn",
    description:
      "Run executable directly in PTY (REPL/TUI/dev server), no shell. Returns session_id. Default 100×30. Windows REPL Enter: \\r\\n.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        title: { type: "string" },
        cols: { type: "number" },
        rows: { type: "number" },
        timeoutSeconds: { type: "number", description: "Auto-kill after N seconds" },
      },
      required: ["command"],
    },
  },
  {
    name: "pty_write",
    description: "Send PTY text or escapes like \\x03 for Ctrl+C.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        data: { type: "string" },
      },
      required: ["session_id", "data"],
    },
  },
  {
    name: "pty_read",
    description:
      "Read PTY lines (default 200). Omit offset to continue, or page by zero-based raw line without advancing. Optional regex, ANSI stripped by default.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
        pattern: { type: "string" },
        ignoreCase: { type: "boolean" },
        strip_ansi: { type: "boolean" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pty_kill",
    description: "Terminate PTY. cleanup=true also forgets session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        cleanup: { type: "boolean" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pty_wait",
    description:
      "Wait for PTY exit (30000 ms) or regex on unread/new complete lines (10000 ms, ANSI stripped). Returns match, exit or timeout. Preserves pty_read cursor.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        timeout: { type: "number" },
        pattern: { type: "string" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pty_resize",
    description: "Resize PTY in columns and rows.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        cols: { type: "number" },
        rows: { type: "number" },
      },
      required: ["session_id", "cols", "rows"],
    },
  },
  {
    name: "pty_list",
    description: "List PTYs with status.",
    inputSchema: { type: "object", properties: {} },
  },
]

// -- Handlers -------------------------------------------------------------

function setupHandlers(srv: Server): void {
  srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

  srv.setRequestHandler(CallToolRequestSchema, async (request: any, { signal }) => {
    const { name, arguments: args } = request.params

    try {
      switch (name) {
        case "start_process": {
          const { command, cwd, timeout } = args as { command?: string; cwd?: string; timeout?: number }
          const result = await manager.startProcess(command, { cwd, timeout })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  session_id: result.sessionId,
                  pid: result.pid,
                  initial_output: result.initialOutput,
                }),
              },
            ],
          }
        }

        case "list_processes": {
          return { content: [{ type: "text", text: JSON.stringify(manager.listSessions(), null, 2) }] }
        }

        case "read_process_output": {
          const { session_id, offset, limit } = args as { session_id: string; offset?: number; limit?: number }
          const result = manager.readOutput(session_id, { offset, limit })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  output: result.output,
                  offset: result.offset,
                  total_length: result.totalLength,
                  exited: result.exited,
                  exit_code: result.exitCode,
                }),
              },
            ],
          }
        }

        case "send_input": {
          const { session_id, input } = args as { session_id: string; input: string }
          manager.sendInput(session_id, input)
          return { content: [{ type: "text", text: `Sent input to session ${session_id}` }] }
        }

        case "wait_for_prompt": {
          const { session_id, timeout } = args as { session_id: string; timeout?: number }
          const result = await manager.waitForPrompt(session_id, { timeout })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ output: result.output, prompt_detected: result.prompt, ok: result.ok }),
              },
            ],
          }
        }

        case "stop_process": {
          const { session_id } = args as { session_id: string }
          const result = manager.forceTerminate(session_id)
          return {
            content: [{ type: "text", text: JSON.stringify({ exited: result.exited, exit_code: result.exitCode }) }],
          }
        }

        case "pty_spawn": {
          const {
            command,
            args: ptyArgs,
            cwd,
            title,
            cols,
            rows,
            timeoutSeconds,
          } = args as {
            command: string
            args?: string[]
            cwd?: string
            title?: string
            cols?: number
            rows?: number
            timeoutSeconds?: number
          }
          const result = await ptyManager.spawnPty(command, ptyArgs ?? [], { cwd, title, cols, rows, timeoutSeconds })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  session_id: result.sessionId,
                  pid: result.pid,
                  initial_output: result.initialOutput,
                }),
              },
            ],
          }
        }

        case "pty_write": {
          const { session_id, data } = args as { session_id: string; data: string }
          ptyManager.write(session_id, data)
          return { content: [{ type: "text", text: `Sent input to PTY session ${session_id}` }] }
        }

        case "pty_read": {
          const { session_id, offset, limit, pattern, ignoreCase, strip_ansi } = args as {
            session_id: string
            offset?: number
            limit?: number
            pattern?: string
            ignoreCase?: boolean
            strip_ansi?: boolean
          }
          const result = ptyManager.read(session_id, { offset, limit, pattern, ignoreCase, stripAnsi: strip_ansi })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  output: result.output,
                  offset: result.offset,
                  next_offset: result.nextOffset,
                  has_more: result.nextOffset < result.totalLines,
                  dropped_lines: result.droppedLines,
                  total_lines: result.totalLines,
                  matched: result.matched,
                  exited: result.exited,
                  exit_code: result.exitCode,
                }),
              },
            ],
          }
        }

        case "pty_kill": {
          const { session_id, cleanup } = args as { session_id: string; cleanup?: boolean }
          const result = ptyManager.kill(session_id, cleanup)
          return {
            content: [{ type: "text", text: JSON.stringify({ exited: result.exited, exit_code: result.exitCode }) }],
          }
        }

        case "pty_wait": {
          const { session_id, timeout, pattern } = args as { session_id: string; timeout?: number; pattern?: string }
          const result = await ptyManager.wait(session_id, { timeout, pattern, signal })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  output: result.output,
                  reason: result.reason,
                  cursor: result.cursor,
                  truncated: result.truncated,
                  exited: result.exited,
                  exit_code: result.exitCode,
                  ok: result.ok,
                }),
              },
            ],
          }
        }

        case "pty_resize": {
          const { session_id, cols, rows } = args as { session_id: string; cols: number; rows: number }
          ptyManager.resize(session_id, cols, rows)
          return { content: [{ type: "text", text: `Resized PTY session ${session_id} to ${cols}x${rows}` }] }
        }

        case "pty_list": {
          return { content: [{ type: "text", text: JSON.stringify(ptyManager.list(), null, 2) }] }
        }

        default:
          throw new Error(`Unknown tool: ${name}`)
      }
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: String(err) }] }
    }
  })
}

// -- Entry points ---------------------------------------------------------

export function createServer(): Server {
  const srv = new Server({ name: "mcp-process-mgmt", version: "0.1.0" }, { capabilities: { tools: {} } })
  setupHandlers(srv)
  return srv
}

if (import.meta.main) {
  const server = createServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
