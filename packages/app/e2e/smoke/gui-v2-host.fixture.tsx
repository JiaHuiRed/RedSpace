import { render } from "solid-js/web"
import { createSdkForServer, GuiV2Shell, type GuiV2ShellProps, LocalDocumentReferenceContext } from "../../src/gui-v2"
import { resolveBrowserConnection } from "../../src/utils/browser-server"

const host = window as Window & {
  firstDeepLink?: string
  notifyTask?: GuiV2ShellProps["notifyTask"]
  voice?: GuiV2ShellProps["voice"]
  computerUse?: GuiV2ShellProps["computerUse"]
  projectBrowser?: GuiV2ShellProps["projectBrowser"]
}
const { target } = resolveBrowserConnection()
const localMedia = new URLSearchParams(location.search).has("local-media")
render(
  () => (
    <LocalDocumentReferenceContext.Provider value={() => new URLSearchParams(location.search).has("local-docs")}>
    <GuiV2Shell
      serverKey={localMedia ? "desktop:local" : "desktop:test"}
      serverUrl={target.url}
      connect={async () => createSdkForServer({ server: target })}
      writeAttachment={async (directory, filename) => `${directory}/.attachments/${filename}`}
      pathForSelectedFile={localMedia ? (file) => `C:/Clips/${file.name}` : undefined}
      chooseDirectory={async () => undefined}
      notifyTask={host.notifyTask}
      voice={host.voice}
      computerUse={host.computerUse}
      projectBrowser={host.projectBrowser}
      subscribeDeepLinks={(receive) => {
        if (host.firstDeepLink) receive([host.firstDeepLink])
        const listener = (event: Event) => receive((event as CustomEvent<string[]>).detail)
        host.addEventListener("fixture:deep-link", listener)
        return () => host.removeEventListener("fixture:deep-link", listener)
      }}
    />
    </LocalDocumentReferenceContext.Provider>
  ),
  document.getElementById("root")!,
)
