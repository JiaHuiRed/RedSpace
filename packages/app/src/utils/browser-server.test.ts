import { afterEach, describe, expect, test } from "bun:test"
import { readDefaultServerUrl, resolveBrowserConnection, takeAuthToken, writeDefaultServerUrl } from "./browser-server"

const TOKEN = btoa("redcode:secret")
const BASE = "http://localhost:3000"

function setLocation(path: string) {
  location.href = `${BASE}${path}`
}

afterEach(() => {
  localStorage.removeItem("RedCode.settings.dat:defaultServerUrl")
  setLocation("/")
})

describe("browser server connection", () => {
  test("takes the URL token out of the address bar and applies it to the page server", () => {
    setLocation(`/v2.html?auth_token=${encodeURIComponent(TOKEN)}&keep=1#chat`)

    const { page, defaultUrl, target } = resolveBrowserConnection()

    expect(location.pathname).toBe("/v2.html")
    expect(location.search).toBe("?keep=1")
    expect(location.hash).toBe("#chat")
    expect(page.http.url).toBe(BASE)
    expect(page.http.username).toBe("redcode")
    expect(page.http.password).toBe("secret")
    expect(defaultUrl).toBe(BASE)
    expect(target.url).toBe(BASE)
    expect(target.username).toBe("redcode")
    expect(target.password).toBe("secret")
    expect(takeAuthToken()).toBeNull()
  })

  test("never forwards page credentials to a default server on another origin", () => {
    localStorage.setItem("RedCode.settings.dat:defaultServerUrl", "http://remote.example:4096")
    setLocation(`/v2.html?auth_token=${encodeURIComponent(TOKEN)}`)

    const { page, defaultUrl, target } = resolveBrowserConnection()

    expect(page.http.password).toBe("secret")
    expect(defaultUrl).toBe("http://remote.example:4096")
    expect(target.url).toBe("http://remote.example:4096")
    expect(target.username).toBeUndefined()
    expect(target.password).toBeUndefined()
  })

  test("reuses the page credentials when the default server is the same origin", () => {
    setLocation("/")
    localStorage.setItem("RedCode.settings.dat:defaultServerUrl", `${location.origin}/`)
    setLocation(`/v2.html?auth_token=${encodeURIComponent(TOKEN)}`)

    const { target } = resolveBrowserConnection()

    expect(target.url).toBe(`${location.origin}/`)
    expect(target.password).toBe("secret")
  })

  test("round-trips the stored default server url", () => {
    expect(readDefaultServerUrl()).toBeNull()
    writeDefaultServerUrl("http://localhost:4096")
    expect(readDefaultServerUrl()).toBe("http://localhost:4096")
    writeDefaultServerUrl(null)
    expect(readDefaultServerUrl()).toBeNull()
  })
})
