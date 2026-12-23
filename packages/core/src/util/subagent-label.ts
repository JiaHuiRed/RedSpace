import { getFilename } from "./path"

type Source = { id: string; title?: string; agent?: string; directory?: string }

function clean(value = "") {
  return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
}

function short(value: string, limit: number) {
  const chars = Array.from(value)
  return chars.length <= limit ? value : chars.slice(0, limit - 1).join("") + "…"
}

function directoryKey(path: string) {
  const key = path.replaceAll("\\", "/").replace(/\/+$/, "")
  return /^[A-Za-z]:/.test(key) ? key.toLowerCase() : key
}

// 仅作显示。调用方先校验归属，再传入发起请求的叶会话。并发任务可同名，保留 ID 的随机尾部。
export function subagentLabel(source: Source, parentDirectory?: string) {
  const title = clean(source.title)
  const suffix = / ?\(@([^()]+) subagent\)$/.exec(title)
  const task = short(suffix ? title.slice(0, suffix.index).trim() : title, 32)
  const agent = short(clean(source.agent) || clean(suffix?.[1]), 18)
  const dir = source.directory
  const worktree =
    dir && parentDirectory && directoryKey(dir) !== directoryKey(parentDirectory)
      ? short(clean(getFilename(dir)), 20)
      : ""
  const id = clean(source.id).replace(/^ses_/, "").slice(-8)
  return [task, agent && "@" + agent, worktree, "#" + id].filter(Boolean).join(" · ")
}
