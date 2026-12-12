import type { Options } from "electron-context-menu"

// Chromium omits long data: URLs from the context menu. Passing "" to
// electron-dl starts a download without a WebContents and crashes its listener.
export const imageSaveMenu: NonNullable<Options["prepend"]> = (_, params, win) => {
  if (params.mediaType !== "image" || !("webContents" in win)) return []
  const contents = win.webContents
  const { srcURL, frame } = params
  const inPage = frame === contents.mainFrame && (!srcURL || /^(data:image\/|blob:)/i.test(srcURL))
  return [
    {
      label: "图片另存为…",
      enabled: params.hasImageContents && (inPage || !!srcURL),
      click() {
        if (contents.isDestroyed()) return
        if (inPage) {
          if (frame === contents.mainFrame) frame.send("save-context-image")
        } else if (srcURL) contents.downloadURL(srcURL)
      },
    },
  ]
}
