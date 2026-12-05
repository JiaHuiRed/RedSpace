import type { ServerConnection } from "@/context/server"
import { authFromToken } from "@/utils/server"

// 浏览器入口（V1 entry.tsx 与 V2 v2.tsx）共用的连接解析：地址来源、默认服务器和
// 一次性 URL 凭据都只在这里拥有，避免两个入口各拷一份后漂移。
const DEFAULT_SERVER_URL_KEY = "RedCode.settings.dat:defaultServerUrl"

function readStorage(key: string) {
  if (typeof localStorage === "undefined") return null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string | null) {
  if (typeof localStorage === "undefined") return
  try {
    if (value !== null) {
      localStorage.setItem(key, value)
      return
    }
    localStorage.removeItem(key)
  } catch {
    return
  }
}

export function readDefaultServerUrl() {
  return readStorage(DEFAULT_SERVER_URL_KEY)
}

export function writeDefaultServerUrl(url: string | null) {
  writeStorage(DEFAULT_SERVER_URL_KEY, url)
}

export function getCurrentServerUrl() {
  if (location.hostname.includes("redcode.dev")) return "http://localhost:4096"
  if (import.meta.env.DEV)
    return `http://${import.meta.env.VITE_REDCODE_SERVER_HOST ?? "localhost"}:${import.meta.env.VITE_REDCODE_SERVER_PORT ?? "4096"}`
  return location.origin
}

export function takeAuthToken() {
  const params = new URLSearchParams(location.search)
  const token = params.get("auth_token")
  if (token === null) return null
  params.delete("auth_token")
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash)
  return token
}

function sameServer(left: string, right: string) {
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return left === right
  }
}

/**
 * 解析当前页面对应的服务器与默认连接目标。
 *
 * `page` 持有本次 URL 提供的一次性凭据；`target` 是实际要连的默认服务器。
 * 凭据只会附着在同一个服务器上，不会因为默认服务器指向其他 origin 而跟着发过去。
 * 调用方应在入口启动时调用一次，重试复用返回值，不要再次从地址栏取 token。
 */
export function resolveBrowserConnection() {
  const pageUrl = getCurrentServerUrl()
  const auth = authFromToken(takeAuthToken())
  const page: ServerConnection.Http = {
    type: "http",
    authToken: !!auth,
    http: { url: pageUrl, ...auth },
  }
  const defaultUrl = readDefaultServerUrl() || pageUrl
  const target: ServerConnection.HttpBase = {
    url: defaultUrl,
    ...(sameServer(defaultUrl, pageUrl) ? auth : undefined),
  }
  return { page, defaultUrl, target }
}
