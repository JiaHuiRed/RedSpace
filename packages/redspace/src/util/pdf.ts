import { attachmentInlineBytesExceeded, PDF_PAGE_LIMIT } from "@/session/image-tokens"
import { fileURLToPath } from "node:url"
import { DOCUMENT_REFERENCE_NAME_BYTES, DOCUMENT_REFERENCE_PATH_BYTES } from "@redcode-ai/core/util/document-reference"

export { PDF_PAGE_LIMIT }
// Explicit page reads can open a larger source, never return a larger attachment.
export const PDF_SOURCE_BYTES = 32 * 1024 * 1024

export function pdfRange(pages: string) {
  const match = /^([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?$/.exec(pages)
  if (!match) return
  const start = Number(match[1])
  const end = Number(match[2] ?? match[1])
  if (end >= start && end - start < PDF_PAGE_LIMIT) return { start, end }
}

async function open(bytes: Uint8Array) {
  try {
    const { PDFDocument } = await import("pdf-lib")
    const source = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true })
    const count = source.getPageCount()
    if (count) return { source, count }
  } catch {
    // Unknown count keeps the old inline policy, but never substitute the whole file for a page request.
  }
}

export async function pdfCount(bytes: Uint8Array) {
  return (await open(bytes))?.count
}

export function pdfUpload(url: string) {
  const marker = url.slice(0, 256).match(/^data:[^,]*;base64,/i)
  if (!marker || url.length - marker[0].length > Math.ceil(PDF_SOURCE_BYTES / 3) * 4) return
  const bytes = Buffer.from(url.slice(marker[0].length), "base64")
  if (bytes.length <= PDF_SOURCE_BYTES) return bytes
}

// Return the known page count for inline PDFs, or a short reference instead of the file.
// Never dereference a file URL while replaying history.
export async function pdfReference(part: { id: string; url: string; filename?: string; metadata?: Record<string, unknown> }) {
  const invalid = "[PDF unavailable: invalid reference or source exceeds 32 MiB.]"
  if (part.url.startsWith("file:")) {
    try {
      if (part.url.length > DOCUMENT_REFERENCE_PATH_BYTES * 3 + 16) return invalid
      const url = new URL(part.url)
      if (url.host || url.search || url.hash) return invalid
      const filePath = fileURLToPath(url)
      if (/^[\\/]{2}|[\0\r\n]/.test(filePath) || Buffer.byteLength(filePath) > DOCUMENT_REFERENCE_PATH_BYTES)
        return invalid
      const count = part.metadata?.pdfPages
      const pages = typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined
      return `[Local PDF: ${JSON.stringify({ filePath, pages })}. Use read with pages, up to ${PDF_PAGE_LIMIT} at a time.]`
    } catch {
      return invalid
    }
  }
  if (!part.url.startsWith("data:")) return invalid
  const bytes = pdfUpload(part.url)
  if (!bytes) return invalid
  const pages = await pdfCount(bytes)
  if ((!pages || pages <= PDF_PAGE_LIMIT) && !attachmentInlineBytesExceeded(bytes.length)) return pages
  if (!/^prt[\w-]{1,96}$/.test(part.id)) return invalid
  const name = part.filename && Buffer.byteLength(part.filename) <= DOCUMENT_REFERENCE_NAME_BYTES ? part.filename : undefined
  return `[PDF: ${JSON.stringify({ name, filePath: `pdf:${part.id}`, pages })}. Use read with pages, up to ${PDF_PAGE_LIMIT} at a time.]`
}

export async function readPdf(bytes: Uint8Array, range?: ReturnType<typeof pdfRange>) {
  const document = await open(bytes)
  if (!range && (!document || document.count <= PDF_PAGE_LIMIT))
    return { bytes, pages: document?.count, message: "PDF read successfully" }
  if (!document) throw new Error("Cannot extract PDF pages: unreadable or encrypted document.")
  const { source, count } = document
  const { start, end } = range ?? { start: 1, end: PDF_PAGE_LIMIT }
  if (end > count) throw new Error(`PDF has ${count} pages. Choose pages within 1-${count}.`)
  const { PDFDocument, PDFName } = await import("pdf-lib")
  const output = await PDFDocument.create({ updateMetadata: false })
  const indices = Array.from({ length: end - start + 1 }, (_, i) => start + i - 1)
  // Link annotations may pull other pages (and their contents) into the copied object graph.
  for (const i of indices) source.getPage(i).node.delete(PDFName.of("Annots"))
  for (const page of await output.copyPages(source, indices)) output.addPage(page)
  const selected = await output.save()
  if (attachmentInlineBytesExceeded(selected.byteLength))
    throw new Error("Selected PDF pages exceed the attachment byte budget. Request fewer pages.")
  return { bytes: selected, pages: indices.length, message: `PDF pages ${start}-${end} of ${count}.` }
}
