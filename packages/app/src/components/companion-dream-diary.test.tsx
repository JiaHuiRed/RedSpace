import { expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import { DialogProvider, useDialog } from "@redcode-ai/ui/context/dialog"
import { I18nProvider } from "@redcode-ai/ui/context/i18n"
import { onMount } from "solid-js"
import { render } from "solid-js/web"
import type { CompanionInfo } from "@redcode-ai/sdk/v2/client"
import { GlobalSDKProvider } from "@/context/global-sdk"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { ServerConnection, ServerProvider } from "@/context/server"
import { CompanionDreamDiary } from "./companion-dream-diary"

// 261203 Red 梦境日记：默认最新一篇、最早一键直达、月份跳转、Markdown 正文与远程图片不外发。
// 用假 platform.fetch 充当 SDK 桥：真实 Solid Query + 解析器 + 渲染，不依赖 Electron。

const profile: CompanionInfo = {
  id: "qiuqiu",
  name: "Qiuqiu",
  soulID: "qiuqiu",
  directory: "D:/companions/qiuqiu",
  createdAt: 1,
  files: 1,
  warnings: [],
  timezone: "Asia/Shanghai",
}

const FIXTURE = [
  "<!-- openclaw:dreaming:diary:start -->",
  "# Dream Diary",
  "",
  "*September 29, 2026 at 10:05 PM GMT+8*",
  "",
  "The oldest dream: a silver boat drifting past the pier.",
  "",
  "---",
  "",
  "*October 12, 2026 at 3:20 AM GMT+8*",
  "",
  "A lantern festival under two moons.",
  "",
  "---",
  "",
  "## 2026-12-03 21:40",
  "",
  "Two dreams share this day. The later one remembers a **red kite**.",
  "",
  "```ts",
  'const memory = "kite"',
  "```",
  "",
  "<!-- private note that must never reach the DOM -->",
  "",
  "![tracker](https://cdn.example.test/pixel.png)",
  "",
  "---",
  "",
  "## 2026-12-03 07:10",
  "",
  "An earlier dream the same day: cold tea on the windowsill.",
  "",
  "<!-- openclaw:dreaming:diary:end -->",
].join("\n")

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } })

function mount() {
  const calls: string[] = []
  const writes: unknown[] = []
  const server: ServerConnection.Http = {
    type: "http",
    http: { url: `http://dreams-${crypto.randomUUID()}.invalid` },
  }
  const platform: Platform = {
    platform: "desktop",
    openLink: () => {},
    restart: async () => {},
    back: () => {},
    forward: () => {},
    notify: async () => {},
    fetch: (async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === "/global/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              if (request.signal.aborted) controller.close()
              else request.signal.addEventListener("abort", () => controller.close(), { once: true })
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        )
      }
      calls.push(`${request.method} ${url.pathname}`)
      if (url.pathname === "/companion/qiuqiu/dreams") return json({ content: FIXTURE })
      if (url.pathname === "/config/providers") {
        return json({
          providers: [
            {
              id: "test",
              name: "Test",
              models: {
                dreamer: { id: "dreamer", name: "Dreamer" },
                other: { id: "other", name: "Other" },
              },
            },
          ],
          default: {},
        })
      }
      if (url.pathname === "/companion/qiuqiu") {
        const body =
          request.method === "PATCH"
            ? ((await request.json()) as { dreamModel?: { providerID: string; modelID: string } })
            : undefined
        if (body) writes.push(body)
        return json({
          profile,
          paths: { directory: profile.directory },
          dream: body?.dreamModel ? { phase: "awake", model: body.dreamModel } : { phase: "off" },
        })
      }
      throw new Error(`Unexpected request: ${request.method} ${url.pathname}`)
    }) as typeof fetch,
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const host = document.createElement("div")
  document.body.append(host)
  function Opener() {
    const dialog = useDialog()
    onMount(() => {
      dialog.show(() => <CompanionDreamDiary profile={profile} model={{ providerID: "test", modelID: "dreamer" }} />)
    })
    return null
  }
  const dispose = render(
    () => (
      <PlatformProvider value={platform}>
        <LanguageProvider locale="en">
          <I18nProvider value={{ locale: () => "en", t: (key) => String(key) }}>
            <ServerProvider defaultServer={ServerConnection.key(server)} servers={[server]} disableHealthCheck>
              <GlobalSDKProvider>
                <QueryClientProvider client={queryClient}>
                  <MarkedProvider>
                    <DialogProvider>
                      <Opener />
                    </DialogProvider>
                  </MarkedProvider>
                </QueryClientProvider>
              </GlobalSDKProvider>
            </ServerProvider>
          </I18nProvider>
        </LanguageProvider>
      </PlatformProvider>
    ),
    host,
  )
  return {
    calls,
    writes,
    dispose: () => {
      dispose()
      host.remove()
      queryClient.clear()
      document.querySelectorAll('[data-component="dialog-overlay"], [data-dialog-layer]').forEach((node) => node.remove())
    },
  }
}

const article = () => document.querySelector<HTMLElement>('[data-testid="dream-entry"]')

async function until(check: () => boolean, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("condition timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function button(label: string) {
  const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === label,
  )
  if (!match) throw new Error(`button ${label} not found`)
  return match
}

test("reads dreams newest first, jumps to oldest, pages and never auto-loads remote images", async () => {
  const mounted = mount()
  try {
    // 等 Markdown 异步解析完成（初始帧是纯文本兜底）。
    await until(() => article()?.querySelector('a[href="https://cdn.example.test/pixel.png"]') != null)

    // 默认最新一篇（2026-12-03 21:40），标题与时间来自条目本身。
    expect(document.querySelector('[data-testid="dream-entry-date"]')?.textContent).toContain("December 3, 2026")
    expect(document.querySelector('[data-testid="dream-entry-date"]')?.textContent).toContain("21:40")
    expect(document.querySelector('[data-testid="dream-position"]')?.textContent).toBe("Dream 1 of 4")
    expect(article()!.textContent).toContain("const memory")

    // 不显示原始注释、OpenClaw 包装或 # Dream Diary。
    const html = article()!.innerHTML
    expect(html).not.toContain("<!--")
    expect(article()!.textContent).not.toContain("Dream Diary")
    expect(article()!.textContent).not.toContain("openclaw")

    // 远程图片降级为链接：不向外部地址自动取图。
    expect(article()!.querySelector('img[src^="http"]')).toBeNull()
    expect(article()!.querySelector<HTMLAnchorElement>('a[href="https://cdn.example.test/pixel.png"]')).toBeTruthy()

    // 上一篇 = 更早，仍是同一天的另一场梦（正文异步重渲染，以正文为准再断言日期）。
    button("Previous").click()
    await until(() => article()!.textContent?.includes("cold tea") === true)
    expect(document.querySelector('[data-testid="dream-entry-date"]')?.textContent).toContain("07:10")
    expect(document.querySelector('[data-testid="dream-position"]')?.textContent).toBe("Dream 2 of 4")

    // 下一篇回到更新的那条。
    button("Next").click()
    await until(() => article()!.textContent?.includes("red kite") === true)
    expect(document.querySelector('[data-testid="dream-entry-date"]')?.textContent).toContain("21:40")

    // 最早一键直达，不依赖滚动位置。
    button("Oldest").click()
    await until(() => article()!.textContent?.includes("silver boat") === true)
    expect(document.querySelector('[data-testid="dream-position"]')?.textContent).toBe("Dream 4 of 4")
    expect(article()!.scrollTop).toBe(0)

    // 最新一键回到第一篇。
    button("Newest").click()
    await until(() => article()!.textContent?.includes("red kite") === true)

    // 月份跳转：三个月，选中未来月份回到该月最新一篇。
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Jump to month"]')
    expect(select).toBeTruthy()
    expect(select!.options.length).toBe(3)
    select!.value = "2026-09"
    select!.dispatchEvent(new Event("change", { bubbles: true }))
    await until(() => article()!.textContent?.includes("silver boat") === true)
    expect(document.querySelector('[data-testid="dream-entry-date"]')?.textContent).toContain("September 29, 2026")

    // 详情与正文各取一次，正文取完即止，没有轮询。
    expect(mounted.calls.filter((call) => call === "GET /companion/qiuqiu/dreams").length).toBe(1)

    // 独立的做梦模型选择：选中的瞬间就落盘并开启，不依赖弹窗重建或手动点开启。
    await until(() => (document.querySelector<HTMLSelectElement>('select[aria-label="Dream model"]')?.options.length ?? 0) >= 2)
    const dreamModel = document.querySelector<HTMLSelectElement>('select[aria-label="Dream model"]')!
    dreamModel.value = "test:other"
    dreamModel.dispatchEvent(new Event("change", { bubbles: true }))
    await until(() => mounted.writes.length === 1)
    expect(mounted.writes[0]).toEqual({ dreamModel: { providerID: "test", modelID: "other" } })
    // 服务端确认后梦境随之开启，下拉保持新选择而不是被会话模型顶回去。
    await until(() => dreamModel.value === "test:other")
    expect(dreamModel.value).toBe("test:other")
  } finally {
    mounted.dispose()
  }
})
