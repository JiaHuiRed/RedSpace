import type { Locator, Page, TestInfo } from "@playwright/test"

// Manual review only. Playwright captures failures independently.
export async function captureVisual(target: Page | Locator, info: TestInfo, filename: string) {
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL !== "1") return
  await target.screenshot({ path: info.outputPath(filename), animations: "disabled" })
}
