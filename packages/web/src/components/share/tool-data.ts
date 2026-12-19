import { isArray, isPlainObject } from "remeda"

export function toolText(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function toolCount(value: unknown) {
  return isIndex(value) ? value : 0
}

const priority = { in_progress: 0, pending: 1, completed: 2, cancelled: 3 }

function isTodo(value: unknown): value is { content: string; status: keyof typeof priority } {
  return (
    isPlainObject(value) &&
    typeof value.content === "string" &&
    typeof value.status === "string" &&
    Object.hasOwn(priority, value.status)
  )
}

export function toolTodos(value: unknown) {
  if (!isArray(value)) return []
  return value.filter(isTodo).sort((a, b) => priority[a.status] - priority[b.status])
}

export function toolErrors(diagnostics: unknown, filePath: string | undefined) {
  if (!filePath || !isPlainObject(diagnostics)) return []
  const issues = diagnostics[filePath]
  if (!isArray(issues)) return []

  return issues.flatMap((issue) => {
    if (!isPlainObject(issue) || issue.severity !== 1 || typeof issue.message !== "string") return []
    if (!isPlainObject(issue.range) || !isPlainObject(issue.range.start)) return []
    const { line, character } = issue.range.start
    if (!isIndex(line) || !isIndex(character)) return []
    return [{ line: line + 1, column: character + 1, message: issue.message }]
  })
}
