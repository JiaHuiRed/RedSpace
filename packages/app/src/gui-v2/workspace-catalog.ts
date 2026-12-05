import type { OpencodeClient, Project } from "@redcode-ai/sdk/v2/client"
import type { WorkspaceEntry } from "./workspace-sessions"
import { t } from "./strings"

const GLOBAL = "global"

const basename = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path
const fold = (value: string) => value.trim().toLowerCase().replaceAll("\\", "/")

// project.list 已按 worktree 去重、id 是主键，且没有分页/上限，所以这里只做投影：
// - 标题用服务端 name，否则目录名；global sentinel 用现有文案并固定排最后。
// - 顺序按服务端 time.updated（目录真正被打开/实例化时更新），再按 created/id 破平；
//   project.list 的数组顺序只是 SQLite 插入序，V1 的 server.projects touch 顺序则只在个人 localStorage 里。
export function buildWorkspaceCatalog(projects: readonly Project[] | null | undefined): WorkspaceEntry[] {
  return (projects ?? [])
    .filter((project) => !!project?.id && !!project.worktree)
    .sort((a, b) => {
      const sentinel = Number(a.id === GLOBAL) - Number(b.id === GLOBAL)
      if (sentinel !== 0) return sentinel
      const time = (b.time?.updated ?? 0) - (a.time?.updated ?? 0) || (b.time?.created ?? 0) - (a.time?.created ?? 0)
      return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })
    .map((project) => ({
      id: project.id,
      title: project.id === GLOBAL ? t("sessions.otherFolders") : project.name?.trim() || basename(project.worktree),
      directory: project.worktree,
      ...(project.sandboxes?.length ? { sandboxes: project.sandboxes } : {}),
      detail: project.id === GLOBAL ? t("sessions.otherFoldersHint") : project.worktree,
    }))
}

export async function loadWorkspaceCatalog(client: OpencodeClient, signal: AbortSignal) {
  const result = await client.project.list({ names: "manifest" }, { signal, throwOnError: true })
  return buildWorkspaceCatalog(result.data)
}

// 与目录 UI 的「按名称或路径查找」同口径：标题、目录、详情都参与，分隔符统一为 "/"，多词全部命中。
// 只过滤当前已加载的列表，不是服务端全库搜索。
export function filterWorkspaceCatalog(entries: WorkspaceEntry[], query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return entries
  return entries.filter((entry) => {
    const text = fold(`${entry.title} ${entry.directory} ${entry.detail}`)
    return words.every((word) => text.includes(word))
  })
}
