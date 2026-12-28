import { expect, test } from "bun:test"
import { terminalWebSocketURL } from "./terminal-websocket-url"

const pty = { id: "pty_test", directory: "/tmp/project #1 & 2", cursor: 42 }

test("the secure terminal URL carries the ticket and resume position", () => {
  const url = terminalWebSocketURL({ ...pty, url: "https://app.example.test", ticket: "abc+/=" })
  expect(url.protocol).toBe("wss:")
  expect(url.pathname).toBe("/pty/pty_test/connect")
  expect(Object.fromEntries(url.searchParams)).toEqual({ directory: pty.directory, cursor: "42", ticket: "abc+/=" })
})

test("local PTYs can start at cursor zero without a ticket", () => {
  const url = terminalWebSocketURL({ ...pty, url: "http://127.0.0.1:49365", cursor: 0 })
  expect(url.origin).toBe("ws://127.0.0.1:49365")
  expect(Object.fromEntries(url.searchParams)).toEqual({ directory: pty.directory, cursor: "0" })
})
