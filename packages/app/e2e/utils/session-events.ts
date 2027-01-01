import type { Page } from "@playwright/test"

// Keep the real SSE parser and session routing; supply only the server end of the stream.
export async function sessionEvents(page: Page, directory: string) {
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetch(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitSessionEvent: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  return async (payload: unknown) => {
    await page.waitForFunction(() => Object.hasOwn(window, "emitSessionEvent"))
    await page.evaluate((event) => {
      const target = window as unknown as { emitSessionEvent: (event: unknown) => void }
      target.emitSessionEvent(event)
    }, { directory, payload })
  }
}
