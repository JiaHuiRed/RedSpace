import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js"

const version = "15.1.0"
const stem = `ripgrep-${version}-x86_64-pc-windows-msvc`
const digest = "124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a"
const cache = path.resolve(import.meta.dirname, "../node_modules/.cache/redspace-release")
const archive = process.env.REDSPACE_RG_ARCHIVE ?? path.join(cache, `${stem}.zip`)
await mkdir(cache, { recursive: true })
const bytes = await readFile(archive).catch(async (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" || process.env.REDSPACE_RG_ARCHIVE) throw error
  const url = `https://github.com/BurntSushi/ripgrep/releases/download/${version}/${stem}.zip`
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) })
  if (!response.ok) throw new Error(`ripgrep download failed: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
})
if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("ripgrep archive checksum mismatch")
if (!process.env.REDSPACE_RG_ARCHIVE) await writeFile(archive, bytes)
const destination = path.join(cache, "bin")
await mkdir(destination, { recursive: true })
const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)))
try {
  const entries = await reader.getEntries()
  for (const name of ["rg.exe", "LICENSE-MIT", "UNLICENSE"]) {
    const file = entries.find((entry) => entry.filename === `${stem}/${name}`)
    if (!file?.getData) throw new Error(`Missing ripgrep archive entry: ${name}`)
    await writeFile(path.join(destination, name), await file.getData(new Uint8ArrayWriter()))
  }
} finally {
  await reader.close()
}
