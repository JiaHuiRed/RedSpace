import { describe, expect, test } from "bun:test"
import { createSystemProxyCache } from "../../src/util/proxy"

// 261129 Red 回归锚：GUI 启动时 Clash 没开，windowsSystemProxy 把 undefined 永久缓存，
// 用户随后打开 Clash 仍然一直直连（OpenAI / chatgpt.com Connect Timeout，直到重启 sidecar）。
// 这里锁死「失败只冷却、成功才永久缓存」这条契约。

describe("系统代理解析缓存", () => {
  test("失败只冷却，冷却结束后重新读取（开 Clash 后无需重启）", () => {
    let clock = 1_000
    let calls = 0
    const resolve = createSystemProxyCache(
      () => {
        calls += 1
        return calls === 1 ? undefined : "http://127.0.0.1:7897"
      },
      () => clock,
    )

    expect(resolve()).toBeUndefined()
    expect(calls).toBe(1)

    clock += 29_000
    expect(resolve()).toBeUndefined()
    expect(calls).toBe(1)

    clock += 2_000
    expect(resolve()).toBe("http://127.0.0.1:7897")
    expect(calls).toBe(2)
  })

  test("成功后永久缓存，不按请求重跑 reg.exe", () => {
    let calls = 0
    const resolve = createSystemProxyCache(() => {
      calls += 1
      return "http://127.0.0.1:7897"
    }, () => 0)

    expect(resolve()).toBe("http://127.0.0.1:7897")
    expect(resolve()).toBe("http://127.0.0.1:7897")
    expect(calls).toBe(1)
  })

  test("冷却期内连失败也不重复读取", () => {
    let clock = 0
    let calls = 0
    const resolve = createSystemProxyCache(
      () => {
        calls += 1
        return undefined
      },
      () => clock,
    )

    expect(resolve()).toBeUndefined()
    clock += 1_000
    expect(resolve()).toBeUndefined()
    expect(calls).toBe(1)
  })
})
