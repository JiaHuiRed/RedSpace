const isDriveRoot = (value: string) => /^[A-Za-z]:[\\/]$/.test(value)
const isUncShareRoot = (value: string) => /^\\\\[^\\/]+[\\/][^\\/]+$/.test(value)
const isDrivePrefix = (value: string) => /^[A-Za-z]:$/.test(value)

function trimTrailingSeparators(value: string) {
  let end = value.length
  while (end > 1) {
    const head = value.slice(0, end)
    if (isDriveRoot(head)) break
    if (value[end - 1] !== "/" && value[end - 1] !== "\\") break
    end--
  }
  return value.slice(0, end)
}

export function lastSegment(value: string) {
  const trimmed = trimTrailingSeparators(value)
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return trimmed.slice(index + 1)
}

/** 服务端可解析的绝对路径：POSIX `/`、Windows 盘符 `C:\` / `C:/`、UNC `\\server\share`。 */
export function isAbsoluteServerPath(value: string) {
  const input = value.trim()
  if (!input) return false
  if (input.startsWith("/") || input.startsWith("\\\\")) return true
  return /^[A-Za-z]:[\\/]/.test(input)
}

/** 文件系统根（POSIX `/`、盘符根、UNC 共享根）只用于浏览，不作为项目目录。 */
export function isServerRoot(value: string) {
  const directory = trimTrailingSeparators(value.trim())
  return directory === "/" || isDriveRoot(directory) || isUncShareRoot(directory)
}

function separatorFor(directory: string) {
  if (/^[A-Za-z]:/.test(directory) || directory.startsWith("\\\\")) {
    return directory.includes("\\") ? "\\" : "/"
  }
  return "/"
}

/** 把子目录名接到当前目录；分隔符跟当前目录的写法走（POSIX /、Windows \ 或 /、UNC \）。 */
export function childDirectory(directory: string, name: string) {
  const base = trimTrailingSeparators(directory.trim())
  if (base === "/" || isDriveRoot(base)) return base + name
  return base + separatorFor(base) + name
}

/** 上一级目录；到达文件系统根或无法解析时返回 undefined。 */
export function parentDirectory(directory: string) {
  const value = trimTrailingSeparators(directory.trim())
  if (!value || value === "/" || isDriveRoot(value) || isUncShareRoot(value)) return undefined
  const index = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"))
  if (index < 0) return undefined
  if (index === 0) return "/"
  const parent = value.slice(0, index)
  // `C:\Users` 的上一级是盘符根 `C:\`，不能落成 drive-relative 的 `C:`。
  if (isDrivePrefix(parent)) return parent + value[index]
  return parent
}
