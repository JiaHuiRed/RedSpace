// 服务器连接列表的纯逻辑：归一化、键与不可变列表操作。
// 设置页只负责展示和收集输入；真实切换、持久化与默认地址桥由宿主接线。
import { normalizeServerUrl, ServerConnection } from "@/context/server"

// V1 的 server.v3 条目可以是纯 URL 字符串、HttpBase 或 ServerConnection.Http，
// 因此宿主解出的列表可能包含桌面专属类型；default 标记由宿主根据默认地址桥补齐。
export type ServerConnectionEntry = ServerConnection.Any & { default?: boolean }

export type ServerConnectionInput = {
  url: string
  name?: string
  username?: string
  password?: string
}

export function connectionKey(conn: ServerConnection.Any): ServerConnection.Key {
  return ServerConnection.key(conn)
}

// 旧配置可能只有空白显示名，此时回退到地址。
export function serverConnectionName(conn: ServerConnection.Any): string {
  const name = conn.displayName?.trim()
  if (name) return name
  return conn.http.url.replace(/^https?:\/\//, "").replace(/\/+$/, "")
}

export function normalizeServerConnection(input: ServerConnectionInput): ServerConnection.Http | undefined {
  const url = normalizeServerUrl(input.url)
  if (!url) return
  const conn: ServerConnection.Http = { type: "http", http: { url } }
  const name = input.name?.trim()
  if (name) conn.displayName = name
  const username = input.username?.trim()
  if (username) conn.http.username = username
  // 密码不 trim：空格也是密码的一部分。没有密码时不生成 Authorization。
  if (input.password) conn.http.password = input.password
  return conn
}

// 同 URL 的条目原位替换（默认标记跟随原条目），其余情况追加。
export function addServerConnection(
  list: readonly ServerConnectionEntry[],
  next: ServerConnection.Http,
): ServerConnectionEntry[] {
  const key = connectionKey(next)
  const index = list.findIndex((entry) => connectionKey(entry) === key)
  if (index === -1) return [...list, next]
  const current = list[index]
  return list.map((entry, at) => {
    if (at !== index) return entry
    const replacement: ServerConnectionEntry = { ...next }
    if (current?.default) replacement.default = true
    return replacement
  })
}

// 按原键定位并替换；地址变化时键随之变化，默认标记仍留在这一条上。
// 新地址与已有条目撞车时按 V1 的替换语义合并：保留一条，默认标记不丢。
export function updateServerConnection(
  list: readonly ServerConnectionEntry[],
  key: string,
  next: ServerConnection.Http,
): ServerConnectionEntry[] {
  const index = list.findIndex((entry) => connectionKey(entry) === key)
  if (index === -1) return [...list]
  const nextKey = connectionKey(next)
  const replaced = list[index]
  const keepDefault =
    !!replaced?.default || list.some((entry, at) => at !== index && connectionKey(entry) === nextKey && entry.default)
  return list.flatMap((entry, at) => {
    if (at !== index) {
      if (connectionKey(entry) === nextKey) return []
      return [entry]
    }
    const replacement: ServerConnectionEntry = { ...next }
    if (keepDefault) replacement.default = true
    return [replacement]
  })
}

export function removeServerConnection(list: readonly ServerConnectionEntry[], key: string): ServerConnectionEntry[] {
  return list.filter((entry) => connectionKey(entry) !== key)
}

// 默认项同一时间只有一个；传 null 清空。未变化的条目保持原引用。
export function setDefaultServerConnection(
  list: readonly ServerConnectionEntry[],
  key: string | null,
): ServerConnectionEntry[] {
  return list.map((entry) => {
    const isDefault = key !== null && connectionKey(entry) === key
    if (!!entry.default === isDefault) return entry
    const next: ServerConnectionEntry = { ...entry }
    next.default = isDefault
    return next
  })
}

export const SERVER_HEALTH_POLL_INTERVAL_MS = 10_000
