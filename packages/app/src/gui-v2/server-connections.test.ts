import { describe, expect, test } from "bun:test"
import { normalizeServerUrl as v1NormalizeServerUrl, ServerConnection } from "@/context/server"
import {
  addServerConnection,
  connectionKey,
  normalizeServerConnection,
  normalizeServerUrl,
  removeServerConnection,
  serverConnectionName,
  setDefaultServerConnection,
  updateServerConnection,
  type ServerConnectionEntry,
} from "./server-connections"

function http(url: string, extra: Partial<ServerConnection.Http> = {}): ServerConnection.Http {
  return { type: "http", http: { url }, ...extra }
}

function entries(): ServerConnectionEntry[] {
  return [
    { ...http("https://a.example.test"), default: true },
    {
      ...http("https://b.example.test"),
      http: { url: "https://b.example.test", username: "kit", password: "b-secret" },
    },
  ]
}

describe("normalizeServerUrl", () => {
  test("fills in the protocol and strips trailing slashes like V1", () => {
    const samples = [
      "https://server.example.test/",
      "http://server.example.test///",
      "server.example.test:4097/",
      "localhost:4097",
      "  http://127.0.0.1:4097/  ",
      "",
      "   ",
    ]
    for (const sample of samples) expect(normalizeServerUrl(sample)).toBe(v1NormalizeServerUrl(sample))
    expect(normalizeServerUrl("localhost:4097/")).toBe("http://localhost:4097")
    expect(normalizeServerUrl("https://server.example.test///")).toBe("https://server.example.test")
    expect(normalizeServerUrl("")).toBeUndefined()
  })
})

describe("normalizeServerConnection", () => {
  test("trims the name and omits an empty one", () => {
    expect(normalizeServerConnection({ url: "localhost:4097/", name: "  Build box  " })).toEqual({
      type: "http",
      displayName: "Build box",
      http: { url: "http://localhost:4097" },
    })
    expect(normalizeServerConnection({ url: "localhost:4097", name: "   " })).toEqual({
      type: "http",
      http: { url: "http://localhost:4097" },
    })
  })

  test("keeps credentials, including a password with surrounding spaces", () => {
    expect(
      normalizeServerConnection({
        url: "https://server.example.test/",
        username: " kit ",
        password: " secret ",
      }),
    ).toEqual({
      type: "http",
      http: { url: "https://server.example.test", username: "kit", password: " secret " },
    })
  })

  test("rejects an empty address", () => {
    expect(normalizeServerConnection({ url: " " })).toBeUndefined()
  })

  test("shows the trimmed display name, otherwise the address without its protocol", () => {
    expect(serverConnectionName({ ...http("https://a.example.test/"), displayName: " Box " })).toBe("Box")
    expect(serverConnectionName(http("https://a.example.test/"))).toBe("a.example.test")
  })
})

describe("connectionKey", () => {
  test("matches V1 ServerConnection.key, including desktop-only connections", () => {
    const remote = http("https://server.example.test")
    const sidecar: ServerConnection.Sidecar = {
      type: "sidecar",
      variant: "base",
      http: { url: "http://127.0.0.1:4096" },
    }
    const wsl: ServerConnection.Sidecar = {
      type: "sidecar",
      variant: "wsl",
      distro: "Ubuntu",
      http: { url: "http://127.0.0.1:4096" },
    }
    const ssh: ServerConnection.Ssh = {
      type: "ssh",
      host: "build.example.test",
      http: { url: "http://127.0.0.1:5000" },
    }

    for (const conn of [remote, sidecar, wsl, ssh])
      expect(connectionKey(conn) as string).toBe(ServerConnection.key(conn))
    expect(connectionKey(remote) as string).toBe("https://server.example.test")
    expect(connectionKey(sidecar) as string).toBe("sidecar")
    expect(connectionKey(wsl) as string).toBe("wsl:Ubuntu")
    expect(connectionKey(ssh) as string).toBe("ssh:build.example.test")
  })
})

describe("list operations", () => {
  test("add appends without mutating the input", () => {
    const list = entries()
    const next = addServerConnection(list, http("https://c.example.test"))
    expect(next).not.toBe(list)
    expect(next).toHaveLength(3)
    expect(list).toHaveLength(2)
    expect(next[2]).toEqual(http("https://c.example.test"))
  })

  test("add replaces the same URL in place and keeps the default flag", () => {
    const list = entries()
    const next = addServerConnection(list, { ...http("https://a.example.test"), displayName: "Renamed" })
    expect(next).toHaveLength(2)
    expect(next[0]?.displayName).toBe("Renamed")
    expect(next[0]?.default).toBe(true)
    expect(list[0]?.displayName).toBeUndefined()
  })

  test("update replaces by key and keeps the default flag", () => {
    const list = entries()
    const next = updateServerConnection(list, "https://a.example.test", {
      ...http("https://new.example.test"),
      displayName: "Moved",
    })
    expect(next).not.toBe(list)
    expect(next).toHaveLength(2)
    expect(next[0]).toMatchObject({ displayName: "Moved", default: true })
    expect(next[0]?.http.url).toBe("https://new.example.test")
    expect(list[0]?.http.url).toBe("https://a.example.test")
  })

  test("update merges into an existing address and keeps the default flag", () => {
    const list = entries()
    const next = updateServerConnection(list, "https://a.example.test", http("https://b.example.test"))
    expect(next).toHaveLength(1)
    expect(String(connectionKey(next[0]!))).toBe("https://b.example.test")
    expect(next[0]?.default).toBe(true)
    expect(list).toHaveLength(2)
    expect(list[0]?.http.url).toBe("https://a.example.test")
  })

  test("update with an unknown key returns a new array without changes", () => {
    const list = entries()
    const next = updateServerConnection(list, "https://missing.example.test", http("https://c.example.test"))
    expect(next).not.toBe(list)
    expect(next).toEqual(list)
  })

  test("remove returns a new list and leaves the input untouched", () => {
    const list = entries()
    const next = removeServerConnection(list, "https://b.example.test")
    expect(next).not.toBe(list)
    expect(next).toHaveLength(1)
    expect(list).toHaveLength(2)
  })

  test("set default marks one entry, clears with null, and never mutates the input", () => {
    const list = entries()
    const next = setDefaultServerConnection(list, "https://b.example.test")
    expect(next).not.toBe(list)
    expect(next[0]?.default).toBe(false)
    expect(next[1]?.default).toBe(true)
    expect(list[0]?.default).toBe(true)
    expect(list[1]?.default).toBeUndefined()

    const cleared = setDefaultServerConnection(next, null)
    expect(cleared.every((entry) => !entry.default)).toBe(true)
    expect(next[1]?.default).toBe(true)
  })

  test("set default with an unknown key clears the current default without touching the input", () => {
    const list = entries()
    const next = setDefaultServerConnection(list, "https://missing.example.test")
    expect(next).not.toBe(list)
    expect(next.every((entry) => !entry.default)).toBe(true)
    expect(list[0]?.default).toBe(true)
  })
})
