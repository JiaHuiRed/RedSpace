import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("context card uses loaded turns, clears the transcript, and preserves confirmation", async ({page}) => {
  await page.setViewportSize({width:2560,height:900})
  await page.emulateMedia({colorScheme:"light",reducedMotion:"reduce"})
  await page.addInitScript(()=>localStorage.setItem("RedCode.global.dat:language",JSON.stringify({locale:"zh"})))
  const [user, assistant] = fixture.messages[fixture.sourceID]!.slice(-2)
  const contexts = [258000, 291000, 330000, 393000, 219000, 275000, 350000]
  const rows = contexts.flatMap((n,i)=>{
    const u='msg_context_u_'+i
    const a='msg_context_a_'+i
    const t=1700000000000+i*10000
    return [
      {...user!,info:{...user!.info,id:u,time:{created:t}},parts:[{...user!.parts[0]!,id:'prt_u_'+i,messageID:u,text:["先核对上下文占用的口径。","继续。","也看看长对话的表现。","保留压缩前的读数。","这轮压缩后继续。","看看底部入口的位置。","看一下会话用量环展开后的效果。"][i]}, ...(i===4 ? [{id:"prt_compact",sessionID:fixture.sourceID,messageID:u,type:"compaction",auto:true,tokens_before:393000,tokens_after:218000}] : [])]},
      {...assistant!,info:{...assistant!.info,id:a,parentID:u,time:{created:t+50,firstChunk:t+1290,completed:t+7290},tokens:{input:n/100,context:n,output:432,reasoning:0,cache:{read:n*.99,write:0}}},parts:[{...assistant!.parts[0]!,type:"text",id:'prt_a_'+i,messageID:a,text:i===6?"上下文占用与会话累计用量是两回事。点开输入框上方的小环，就能查看当前窗口。":"已核对这一轮的窗口占用。"}]},
    ]
  })
  const f = structuredClone(fixture)
  f.provider.all[0]!.models["claude-opus-4-6"]!.limit.context = 1000000
  await mockRedCodeServer(page,{...f,pageMessages:(id,limit,before)=>id===f.sourceID ? {items:rows} : pageMessages(id,limit,before)})
  await page.goto(`/v2.html#code/${f.project.id}/${f.sourceID}`)
  const ring=page.locator('main [data-action="open-context-usage"]')
  const popup=page.locator('main .reader-context-popover')
  const input=page.locator('main textarea[data-slot="draft"]')
  await expect(ring).toHaveAttribute("data-window","350000")
  await expect(ring).toHaveAttribute("data-limit","1000000")
  await expect(ring.locator("[data-slot=reader-context-value]")).toHaveText("350k")
  await expect(ring.locator(".reader-context-limit")).toHaveText("/ 1M")
  await input.fill("先看看预览，确认后再提交。")
  let extraHistory = 0
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/session/${f.sourceID}/message`) extraHistory++
  })
  await ring.click()
  await expect(popup.locator("[data-slot=context-window-value]")).toHaveText("350k")
  await expect(popup.locator(".reader-weather-bar span")).toHaveText(contexts.map(n=>n/1000+"k"))
  await expect(popup.locator(".reader-weather-bar[data-compacted]")).toHaveText("219k")
  for (const width of [2560, 1920, 390]) {
    await page.setViewportSize({width,height:900})
    await expect.poll(async () => {
      const card = (await popup.boundingBox())!
      const button = (await ring.boundingBox())!
      return card.x >= 0 && card.x + card.width <= width
        && card.y + card.height <= button.y + 1
        && (width < 1920 || card.x + card.width <= button.x - 8)
    }).toBe(true)
    expect(await popup.locator(".reader-weather-bar span").evaluateAll(nodes => {
      const boxes=nodes.map(node=>node.getBoundingClientRect())
      return boxes.every((box,i)=>i===0 || box.left>=boxes[i-1]!.right)
    })).toBe(true)
    expect(await popup.locator("[data-slot=context-window-value]").evaluate((node) => {
      const area = node.getBoundingClientRect()
      return area.height <= parseFloat(getComputedStyle(node).lineHeight) + 1 &&
        area.right <= node.parentElement!.getBoundingClientRect().right + 1
    })).toBe(true)
  }
  if (process.env.WEATHER_CARD_CAPTURE) {
    await page.setViewportSize({width:2560,height:900})
    await page.mouse.move(6,80)
    await expect(popup).toBeVisible()
    await popup.screenshot({path: process.env.WEATHER_CARD_CAPTURE,animations:"disabled"})
  }
  await popup.locator('[data-action="compact-context"]').click()
  await expect(popup.locator('[data-action="confirm-compact-context"]')).toBeVisible()
  await popup.locator('[data-action="cancel-compact-context"]').click()
  await expect(input).toHaveValue("先看看预览，确认后再提交。")
  await page.keyboard.press("Escape")
  await expect(popup).toBeHidden()
  expect(extraHistory).toBe(0)

  // Switch through the live theme picker, not a hard-coded colour override.
  await page.setViewportSize({width:1920,height:900})
  await ring.click()
  const usagePaint = () => popup.locator(".reader-weather-brief").evaluate(el => [
    getComputedStyle(el).backgroundImage,
    getComputedStyle(el.querySelector(".reader-weather-meter i")!).backgroundColor,
    getComputedStyle(el.querySelector(".reader-weather-bar:last-child")!, "::after").backgroundImage,
  ])
  const original = await usagePaint()
  await page.keyboard.press("Escape")
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('.gui-v2-settings [data-section="appearance"]').click()
  const theme = page.locator('[data-theme-choice="eye-green"]')
  if (await theme.getAttribute("aria-pressed") === "true") {
    await page.locator('[data-theme-choice="oc-2"]').click()
    await expect(page.locator("html")).toHaveAttribute("data-theme", "oc-2")
  } else {
    await theme.click()
    await expect(page.locator("html")).toHaveAttribute("data-theme", "eye-green")
  }
  await page.keyboard.press("Escape")
  await ring.click()
  expect((await usagePaint()).every((paint,i)=>paint!==original[i])).toBe(true)
  await expect(popup.locator("[data-slot=context-window-value]")).toHaveText("350k")
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"})
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await expect(popup.locator(".reader-weather-bar span")).toHaveText(contexts.map(n=>n/1000+"k"))
})
