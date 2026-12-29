import { DOMParser, XMLSerializer, type Document, type Element } from "@xmldom/xmldom"
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate"
import { createHash } from "node:crypto"
import path from "node:path"

export const extensions = /\.(docx|pptx|xlsx)$/i
export type Selection = { page?: number; sheet?: string; offset?: number; limit?: number }
export type Change = { location: string; before: string; after: string }

function elements(parent: Document | Element, tag: string) {
  return Array.from(parent.getElementsByTagNameNS("*", tag))
}

function parse(bytes: Uint8Array | undefined, part: string) {
  if (!bytes) throw new Error("Missing Office part: " + part)
  const text = strFromU8(bytes)
  if (/<!DOCTYPE/i.test(text)) throw new Error("Unsupported Office XML")
  return new DOMParser({ onError: (level, message) => {
    if (level !== "warning") throw new Error(message)
  } }).parseFromString(text, "application/xml")
}

function links(doc: Document, root: string) {
  const result = new Map<string, string>()
  for (const ref of elements(doc, "Relationship")) {
    if (ref.getAttribute("TargetMode") === "External") continue
    const target = ref.getAttribute("Target")
    const id = ref.getAttribute("Id")
    if (target && id) result.set(id, path.posix.resolve("/", root, target).slice(1))
  }
  return result
}

function content(node: Element) {
  return elements(node, "t").map((part) => part.textContent).join("")
}

function paragraph(node: Element, location: string) {
  const text = content(node).slice(0, 1600)
  const style = elements(node, "pStyle")[0]?.getAttribute("w:val") ?? undefined
  for (let parent = node.parentNode; parent?.nodeType === 1; parent = parent.parentNode) {
    const element = parent as Element
    if (element.localName === "tc") return { location, text, style, tableCell: true }
    if (element.localName === "sp") {
      const shape = elements(element, "cNvPr")[0]
      return { location, text, object: shape?.getAttribute("name"), objectID: shape?.getAttribute("id") }
    }
  }
  return { location, text, style }
}

function replaceText(node: Element, change: Change) {
  const original = content(node)
  const start = original.indexOf(change.before)
  if (!change.before || start < 0 || original.lastIndexOf(change.before) !== start)
    throw new Error("Expected one matching text span at " + change.location)
  const end = start + change.before.length
  let cursor = 0
  for (const part of elements(node, "t")) {
    const text = part.textContent ?? ""
    const from = cursor
    cursor += text.length
    if (cursor <= start || from >= end) continue
    const left = text.slice(0, Math.max(0, start - from))
    const right = text.slice(Math.max(0, end - from))
    part.textContent = left + (from <= start ? change.after : "") + right
    if (/^\s|\s$/.test(part.textContent)) part.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
  }
}

export function fingerprint(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

// Read just the presentation index, slide relationships and notes for a script receipt.
export function presentation(bytes: Uint8Array) {
  try {
    const doc = archive(bytes, "report.pptx", true)
    let characters = 0
    let han = 0
    for (const slide of doc.pages) {
      const text = doc.notes(slide.file)
      characters += text.replace(/\s/g, "").length
      han += text.match(/\p{Script=Han}/gu)?.length ?? 0
    }
    if (doc.pages.length) return { slides: doc.pages.length, noteChars: characters, chinese: han > characters / 2 }
  } catch {
    // An unavailable summary does not invalidate a successful file write.
  }
}

export function open(bytes: Uint8Array, filename: string) {
  return archive(bytes, filename, false)
}

function archive(bytes: Uint8Array, filename: string, summary: boolean) {
  const kind = extensions.exec(filename)?.[1]?.toLowerCase()
  if (!kind || bytes.length > 64 * 1024 * 1024) throw new Error("Expected a DOCX, PPTX or XLSX up to 64 MiB")
  let total = 0
  const files = unzipSync(bytes, { filter(entry) {
    if (summary && !/^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/_rels\/[^/]+\.rels|notesSlides\/[^/]+\.xml)$/.test(entry.name)) return false
    total += entry.originalSize
    if (total > (summary ? 12 : 192) * 1024 * 1024) throw new Error("Office package is too large to expand")
    return true
  } })
  const get = (part: string) => parse(files[part], part)
  function save(part: string, doc: Document) {
    files[part] = strToU8(new XMLSerializer().serializeToString(doc))
  }
  const version = summary ? "" : fingerprint(bytes)
  const source = { kind, version }
  const index = kind === "pptx" ? "ppt/presentation.xml" : kind === "xlsx" ? "xl/workbook.xml" : "word/document.xml"
  const book = get(index)
  const root = path.posix.dirname(index)
  const targets = kind !== "docx" ? links(get(root + "/_rels/" + path.posix.basename(index) + ".rels"), root) : undefined
  const sections = elements(book, kind === "pptx" ? "sldId" : "sheet").flatMap((node) => {
    const ref = node.getAttribute("r:id")
    const file = ref && targets?.get(ref)
    return file ? [{ file, name: node.getAttribute("name") }] : []
  })

  function notes(slide: string) {
    const dir = path.posix.dirname(slide)
    const rel = dir + "/_rels/" + path.posix.basename(slide) + ".rels"
    if (!files[rel]) return ""
    const targets = links(get(rel), dir)
    const part = [...targets.values()].find((file) => file.startsWith("ppt/notesSlides/"))
    if (!part || !files[part]) return ""
    return elements(get(part), "sp")
      .filter((shape) => elements(shape, "ph")[0]?.getAttribute("type") === "body")
      .flatMap((shape) => elements(shape, "p").map(content)).join("\n").trim()
  }

  function locate(options: Selection) {
    if (kind === "docx") return { file: index, where: {} }
    const section = kind === "pptx" ? sections[(options.page ?? 1) - 1]
      : options.sheet ? sections.find((item) => item.name === options.sheet) : sections[0]
    if (!section) throw new Error("Unknown slide or sheet")
    const where = kind === "pptx" ? { page: options.page ?? 1, pages: sections.length }
      : { sheet: section.name, sheets: sections.slice(0, 100).map((item) => item.name) }
    return { file: section.file, where }
  }

  function select(options: Selection) {
    const target = locate(options)
    return { ...target, doc: kind === "docx" ? book : get(target.file) }
  }

  function inspect(options: Selection = {}) {
    const { doc, where, file } = select(options)
    const nodes = elements(doc, kind === "xlsx" ? "c" : "p")
    const from = (options.offset ?? 1) - 1
    const limit = options.limit ?? 60
    const shared = kind === "xlsx" && files["xl/sharedStrings.xml"] ? elements(get("xl/sharedStrings.xml"), "si") : []
    const rows = nodes.slice(from, from + limit).map((node, i) => {
      if (kind !== "xlsx") return paragraph(node, "p" + (from + i + 1))
      const formula = elements(node, "f")[0]?.textContent
      const raw = elements(node, "v")[0]?.textContent || null
      const type = node.getAttribute("t")
      const value = type === "s" && raw !== null ? shared[Number(raw)]?.textContent : type === "inlineStr" ? content(node) : raw
      const location = node.getAttribute("r")
      return formula != null
        ? { location, formula: formula.slice(0, 1200), cached: raw, recalculated: false }
        : { location, type: type ?? "n", value: value?.slice(0, 1600) }
    })
    const comments = kind === "docx" && files["word/comments.xml"] ?
      elements(get("word/comments.xml"), "comment").slice(0, 30).map((c) => {
        const id = c.getAttribute("w:id")
        const pos = nodes.findIndex((p) => elements(p, "commentRangeStart").some((r) => r.getAttribute("w:id") === id))
        return { id, text: content(c).slice(0, 480), location: pos >= 0 ? "p" + (pos + 1) : undefined }
      }) : undefined
    const speakerNotes = kind === "pptx" ? notes(file).slice(0, 3200) || undefined : undefined
    return { ...source, ...where, rows, comments, speakerNotes, next: from + rows.length < nodes.length ? from + rows.length + 1 : undefined }
  }

  function edit(options: Selection, changes: readonly Change[]) {
    const { file, doc } = select(options)
    const nodes = elements(doc, kind === "xlsx" ? "c" : "p")
    for (const change of changes) {
      if (kind !== "xlsx") {
        const node = /^p[1-9]\d*$/.test(change.location) && nodes[Number(change.location.slice(1)) - 1]
        if (!node) throw new Error("Unknown paragraph " + change.location)
        replaceText(node, change)
        continue
      }
      const cell = nodes.find((node) => node.getAttribute("r") === change.location)
      const value = cell && elements(cell, "v")[0]
      if (!cell || !value || elements(cell, "f").length || (cell.getAttribute("t") || "n") !== "n" ||
          value.textContent !== change.before || !/^-?\d+(?:\.\d+)?$/.test(change.after) || !Number.isFinite(Number(change.after)))
        throw new Error("Expected a matching numeric input cell at " + change.location)
      value.textContent = change.after
    }
    save(file, doc)
    if (kind === "xlsx") {
      // A value on another sheet can also depend on this input. Never publish stale cached totals.
      for (const section of sections) {
        const current = get(section.file)
        const formulas = elements(current, "f")
        if (!formulas.length) continue
        for (const formula of formulas) {
          const cell = formula.parentNode as Element
          const cache = elements(cell, "v")[0]
          if (cache) cell.removeChild(cache)
        }
        save(section.file, current)
      }
      const root = book.documentElement!
      const calc = elements(book, "calcPr")[0] ?? root.appendChild(book.createElementNS(root.namespaceURI, "calcPr"))
      calc.setAttribute("fullCalcOnLoad", "1")
      save(index, book)
    }
    return zipSync(files, { level: 4 })
  }
  return { inspect, edit, version, notes, pages: sections, location: (options: Selection) => locate(options).where }
}

export * as OfficeFile from "./office-file"
