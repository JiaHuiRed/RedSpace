import { expect, test } from "bun:test"
import {
  getWorkspaceRouteSessionID,
  isLocalWorkspaceRoute,
  workspaceProxyURL,
} from "../../src/server/shared/workspace-routing"
import { SessionID } from "../../src/session/schema"

test.each([
  ["GET", "/session", true],
  ["GET", "/session/ses_abc", true],
  ["POST", "/session", false],
  ["GET", "/session/status", false],
  ["POST", "/session/status", false],
  ["GET", "/config", false],
  ["POST", "/session/ses_abc/message", false],
] as const)("isLocalWorkspaceRoute(%s %s)", (method, path, local) => {
  expect(isLocalWorkspaceRoute(method, path)).toBe(local)
})

test.each([
  ["/session/ses_abc123/message", SessionID.make("ses_abc123")],
  ["/session/ses_xyz", SessionID.make("ses_xyz")],
  ["/session/status", null],
  ["/session/tts", null],
  ["/session", null],
  ["/config", null],
] as const)("getWorkspaceRouteSessionID(%s)", (path, id) => {
  expect(getWorkspaceRouteSessionID(new URL(path, "http://localhost"))).toBe(id)
})

test("workspaceProxyURL joins the base path and removes only the workspace parameter", () => {
  const request = new URL("http://localhost/config?workspace=ws_123&keep=yes#section")
  for (const target of ["http://remote:8080/base", new URL("http://remote:8080/base/")]) {
    expect(workspaceProxyURL(target, request).href).toBe("http://remote:8080/base/config?keep=yes#section")
  }
  expect(workspaceProxyURL("http://remote:8080", request).href).toBe("http://remote:8080/config?keep=yes#section")
})
