import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"
import { describe, expect, test } from "bun:test"
import { createSystemProxyCache, parseDefaultConnectionSettings } from "../../src/util/proxy"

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
    const resolve = createSystemProxyCache(
      () => {
        calls += 1
        return "http://127.0.0.1:7897"
      },
      () => 0,
    )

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

describe("parseDefaultConnectionSettings", () => {
  // blob 布局：0x46 | counter | flags | proxyLen | proxy | bypassLen | bypass | pacLen | pac
  const u32 = (value: number) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32LE(value)
    return bytes
  }
  const buildBlob = (flags: number, proxy: string, bypass = "", pac = "") =>
    Buffer.concat([
      Buffer.from([0x46, 0, 0, 0, 0xce, 0x04, 0, 0]),
      u32(flags),
      u32(proxy.length),
      Buffer.from(proxy, "latin1"),
      u32(bypass.length),
      Buffer.from(bypass, "latin1"),
      u32(pac.length),
      Buffer.from(pac, "latin1"),
    ]).toString("hex")

  const proxy = "127.0.0.1:7897"
  const bypass = "localhost;127.*;192.168.*;10.*;172.16.*;<local>"
  // WinINET flags are a bit field. Even PAC mode may store an explicit proxy.
  for (const [flags, expected] of [
    [0x3, `http://${proxy}`],
    [0x5, `http://${proxy}`],
    [0x1, undefined],
    [0x0, undefined],
  ] as const) {
    test(`reads proxy settings with flags=${flags}`, () => {
      expect(parseDefaultConnectionSettings(buildBlob(flags, proxy, bypass))).toBe(expected)
    })
  }

  test("falls back to a local PAC when proxyServer is empty", async () => {
    await using tmp = await tmpdir()
    const path = join(tmp.path, "local proxy #1.pac")
    await Bun.write(path, 'function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:7898; DIRECT" }')
    expect(parseDefaultConnectionSettings(buildBlob(0x5, "", bypass, pathToFileURL(path).href))).toBe(
      "http://127.0.0.1:7898",
    )
  })

  test("returns undefined for garbage", () => {
    expect(parseDefaultConnectionSettings("zzzz")).toBeUndefined()
    expect(parseDefaultConnectionSettings("00")).toBeUndefined()
    expect(parseDefaultConnectionSettings(buildBlob(0x5, "invalid").slice(0, 40))).toBeUndefined()
  })
})
