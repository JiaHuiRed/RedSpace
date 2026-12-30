import { expect, test } from "bun:test"
import { fitBrowser, localPage, pageKey, pageLocation } from "./project-browser"

test("only project loopback web addresses are accepted and annotations omit credentials", () => {
  for (const value of [
    "file:///tmp/a",
    "https://outside.example",
    "http://localhost.site/",
    "http://localhost@site.com",
    "http://a:b@127.0.0.1",
    "javascript:alert(1)",
    "http://127.0.0.1:0",
    "http://[::]",
    "http://0.0.0.0",
  ])
    expect(localPage(value)).toBeUndefined()
  expect(localPage("localhost:5173", true)?.href).toBe("http://localhost:5173/")
  expect(localPage("http://0.0.0.0:4200", true)?.href).toBe("http://127.0.0.1:4200/")
  expect(pageLocation("https://[::1]:345/page?pass=secret#sid")).toBe("https://[::1]:345/page")
})

test("native child bounds stay within the workbench even after zoom and clipping", () => {
  const size = { width: 810, height: 620 }
  expect(fitBrowser({ x: 400, y: -10, width: 600, height: 500 }, 1.25, size)).toEqual({
    x: 500,
    y: 0,
    width: 310,
    height: 612,
  })
  expect(fitBrowser({ x: NaN, y: 0, width: 600, height: 380 }, 1, size)).toBeUndefined()
  expect(fitBrowser({ x: 800, y: 0, width: 600, height: 380 }, 1, size)).toBeUndefined()
})

test("project page ownership includes the session, preserving case on Unix", () => {
  const key = (directory: string, sessionID = "ses_1") => pageKey({ directory, sessionID })
  expect(key("C:\\Source\\App")).toBe(key("c:/source/app/"))
  expect(key("/tmp/X")).not.toBe(key("/tmp/x"))
  expect(key("/tmp/x")).not.toBe(key("/tmp/x", "ses_2"))
})
