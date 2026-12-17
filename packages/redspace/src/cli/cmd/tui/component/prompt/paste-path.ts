import { fileURLToPath } from "url"

// 261217 Red 粘贴路径解析（上游 codex 6056f59804）：只去掉成对的外层引号；非 Windows 才
// 走 POSIX shell 风格拆词与转义；引号不配对时保留原文（O'Brien.png 这类字面文件名不能被
// 截错）；多个词不算单一路径。Windows 路径保留反斜杠，不做 shell 解析。
export function normalizePastedPath(text: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const pasted = text.trim()
  if (!pasted) return undefined
  const quoted =
    pasted.length >= 2 &&
    ((pasted.startsWith('"') && pasted.endsWith('"')) || (pasted.startsWith("'") && pasted.endsWith("'")))
  const unquoted = quoted ? pasted.slice(1, -1) : pasted
  if (unquoted.startsWith("file://")) {
    try {
      return fileURLToPath(unquoted, { windows: platform === "win32" })
    } catch {
      // 畸形 file:// URI → 回流到下面的路径分支
    }
  }
  if (platform === "win32" || /^[A-Za-z]:[\\/]/.test(unquoted) || unquoted.startsWith("\\\\")) return unquoted
  const words = splitShellWords(pasted)
  if (words === undefined) return pasted
  if (words.length !== 1) return undefined
  return words[0]
}

// POSIX 风格拆词：单引号内全字面、双引号内仅 \" 与 \\ 转义、引号外反斜杠转义下一个字符、
// 空白分词。未闭合引号或结尾悬空转义视为解析错误（返回 undefined）。
function splitShellWords(input: string): string[] | undefined {
  const words: string[] = []
  let word = ""
  let hasWord = false
  let quote: "'" | '"' | undefined
  let escape = false
  for (const ch of input) {
    if (escape) {
      if (quote === '"' && ch !== '"' && ch !== "\\") word += "\\"
      word += ch
      escape = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined
      else word += ch
      continue
    }
    if (ch === "\\") {
      escape = true
      hasWord = true
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined
      else word += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasWord = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasWord) {
        words.push(word)
        word = ""
        hasWord = false
      }
      continue
    }
    word += ch
    hasWord = true
  }
  if (escape || quote) return undefined
  if (hasWord) words.push(word)
  return words
}
