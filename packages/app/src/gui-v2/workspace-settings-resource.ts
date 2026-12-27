import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"

// Solid 读取出错的资源会抛异常，先看 error，避免单项失败打断整页渲染。
export function safeRead<T>(resource: { (): T | undefined; error: unknown }): T | undefined {
  return resource.error ? undefined : resource()
}

export async function readConfig(client: OpencodeClient): Promise<Config> {
  const { data } = await client.global.config.get({ throwOnError: true })
  return data ?? {}
}

// 旧服务端可能缺端点；同步抛错和异常响应都只让对应的清单显示读取失败。
export async function readList<T>(run: () => Promise<{ data?: T }>, valid: (value: T) => boolean = Array.isArray) {
  const { data } = await run()
  if (!data || !valid(data)) throw new Error("Unexpected inventory response")
  return data
}
