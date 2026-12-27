export function isWindowsRoot(input: string): boolean {
  return /^[A-Za-z]:/.test(input) || input.startsWith("\\\\")
}

// Windows 的 file.list 和 watcher 使用原生分隔符，Git 使用 /。POSIX 文件名允许字面反斜杠。
export function canonicalizeTreePath(path: string, windows: boolean): string {
  return windows ? path.replaceAll("\\", "/") : path
}

export function encodeFilePath(filepath: string) {
  let normalized = filepath.replace(/\\/g, "/")
  if (/^[A-Za-z]:/.test(normalized)) normalized = "/" + normalized

  // 保留 file:///C:/... 的盘符冒号；路径中的 #、?、% 仍然要编码。
  return normalized
    .split("/")
    .map((segment, index) => {
      if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment
      return encodeURIComponent(segment)
    })
    .join("/")
}
