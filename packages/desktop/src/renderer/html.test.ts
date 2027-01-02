import { expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { existsSync } from "node:fs"

const root = resolve(import.meta.dir, "../..")

// Packaged windows load via oc://. Root-relative references bypass the renderer directory.
for (const name of ["v2.html", "pet.html"]) {
  test(name + " uses relative local assets and no web manifest", async () => {
    const html = await Bun.file(join(import.meta.dir, name)).text()
    for (const [, url] of html.matchAll(/(?:\bsrc|<link[^>]+href)=["']([^"']+)["']/g)) {
      expect(url).not.toMatch(/^\/[^/]/)
    }
    expect(html).not.toContain('rel="manifest"')
  })
}

test("the frameless window declares a native drag region on the workbench header", async () => {
  // Electron 45.8.2 computes var(--region, drag) as none even when Playwright Chromium returns drag.
  const css = await Bun.file(join(root, "../app/src/gui-v2/gui-v2.css")).text()
  const region = css.match(/^\.gui-v2-header\s*\{[^}]*\bapp-region:\s*([^;}]+)/m)
  expect(region?.[1]?.trim()).toBe("drag")
})

test("renderer publicDir resolves to the theme preload script", async () => {
  const config = await Bun.file(join(root, "electron.vite.config.ts")).text()
  const pub = config.match(/publicDir:\s*["']([^"']+)["']/)
  const rendererRoot = config.match(/root:\s*["']([^"']+)["']/)
  const resolved = resolve(root, rendererRoot![1]!, pub![1]!)
  expect(existsSync(join(resolved, "oc-theme-preload.js"))).toBe(true)
})
