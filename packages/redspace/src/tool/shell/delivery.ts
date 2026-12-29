import { OfficeFile } from "../office-file"
import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import type { Parameters } from "./prompt"

export type Receipt = {
  path: string
  request: string
  change: "created" | "updated"
  bytes: number
  modified: number
  version?: string
  presentation?: ReturnType<typeof OfficeFile.presentation>
  pages?: { number: number; path: string }[]
  attachment?: boolean
}

export function resolve(cwd: string, outputs: Parameters["deliver"]) {
  return outputs?.map((entry) => ({
    path: path.resolve(cwd, entry.file),
    request: entry.file,
    attachment: entry.attachment,
    pages: entry.pages?.map((file) => path.resolve(cwd, file)) ?? [],
  })) ?? []
}

type Outputs = ReturnType<typeof resolve>
export function paths(outputs: Outputs) {
  return [...new Set(outputs.flatMap((entry) => [entry.path, ...entry.pages]))]
}

async function snapshot(files: string[]) {
  return new Map(await Promise.all(files.map(async (file) => {
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : null)
    return [file, stat] as const
  })))
}

// Capture only explicit files. Console text, old files and background launches are not receipts.
export async function watch(outputs: Outputs) {
  const files = paths(outputs)
  const before = await snapshot(files)
  return async () => {
    const after = await snapshot(files)
    const changed = new Set<string>()
    await Promise.all(files.map(async (file) => {
      const old = before.get(file)
      const current = after.get(file)
      if (old === null || !current?.isFile() || !current.size) return
      if (old && old.size === current.size && old.mtimeMs === current.mtimeMs && old.ino === current.ino) return
      const actual = await realpath(file).catch(() => undefined)
      if (actual && !path.relative(file, actual)) changed.add(file)
    }))
    const receipts: Receipt[] = []
    for (const entry of outputs) {
      if (!changed.has(entry.path) || !/\.(?:pptx|docx|xlsx|pdf|csv|md|txt|png|jpe?g|webp)$/i.test(entry.path)) continue
      const current = after.get(entry.path)!
      const pages = entry.pages.flatMap((file, index) =>
        changed.has(file) && /\.(?:png|jpe?g|webp)$/i.test(file) ? [{ number: index + 1, path: file }] : [])
      // Hash only declared Office outputs that the editor can subsequently inspect.
      const bytes = OfficeFile.extensions.test(entry.path) && current.size <= 64 * 1024 * 1024
        ? await readFile(entry.path).catch(() => undefined)
        : undefined
      receipts.push({
        path: entry.path,
        request: entry.request,
        change: before.get(entry.path) ? "updated" : "created",
        bytes: current.size,
        modified: current.mtimeMs,
        ...(bytes && { version: OfficeFile.fingerprint(bytes) }),
        ...(bytes && /\.pptx$/i.test(entry.path) && { presentation: OfficeFile.presentation(bytes) }),
        ...(entry.attachment && { attachment: true }),
        ...(pages.length && { pages }),
      })
    }
    return receipts
  }
}

export * as ShellDelivery from "./delivery"
