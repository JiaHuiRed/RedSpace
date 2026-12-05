// GUI V2 desktop entry. The shell and its providers live in
// `@redcode-ai/app/gui-v2`; this file only supplies desktop wiring:
//   - connect: authenticated SDK client over the existing preload contract
//     (`awaitInitialization` -> sidecar URL/credentials) and platform fetch.
//   - onReturn: same-window navigation back to the trusted V1 entry.
//   - windowControls: Windows chrome only; macOS keeps its native traffic
//     lights (header inset below), Linux keeps its native frame.
// Credentials are passed to the SDK Authorization header and never logged.
import { createSdkForServer, GuiV2Shell } from "@redcode-ai/app/gui-v2"
import { render } from "solid-js/web"
import { platformFetch } from "./fetch"

const root = document.getElementById("root")

async function connect() {
  const { url, username, password } = await window.api.awaitInitialization(() => undefined)
  return createSdkForServer({
    server: { url, username: username ?? undefined, password: password ?? undefined },
    fetch: platformFetch,
  })
}

// Relative target keeps the same origin in both modes:
// packaged oc://renderer/v2.html -> oc://renderer/index.html, dev stays on the
// Vite origin. The main-process navigation policy already trusts both pages.
function returnToV1() {
  window.location.assign("./index.html")
}

async function chooseDirectory() {
  const directory = await window.api.openDirectoryPicker({ multiple: false })
  return typeof directory === "string" ? directory : undefined
}

function WindowControls() {
  if (!navigator.userAgent.includes("Windows")) return
  return (
    <div class="rc-v2-window-controls">
      <button class="rc-tl rc-tc" title="关闭" onClick={() => window.api.runDesktopMenuAction("window.close")} />
      <button class="rc-tl rc-tm" title="最小化" onClick={() => window.api.runDesktopMenuAction("window.minimize")} />
      <button
        class="rc-tl rc-tx"
        title="最大化"
        onClick={() => window.api.runDesktopMenuAction("window.toggleMaximize")}
      />
    </div>
  )
}

// macOS draws its traffic lights inside the window; the shell header is the
// drag surface and starts at x=0, so mark the OS and let v2.html reserve the
// same 84px V1 leaves. Linux and Windows need no inset.
if (navigator.userAgent.includes("Mac")) {
  document.documentElement.dataset.os = "macos"
  // V1 scales its titlebar inset with zoom (84 / zoom); keep the same contract.
  const inset = (factor: number) => {
    document.documentElement.style.setProperty("--rc-v2-mac-inset", `${84 / (factor || 1)}px`)
  }
  void window.api
    .getZoomFactor()
    .then(inset)
    .catch(() => undefined)
  window.api.onZoomFactorChanged(inset)
}

render(
  () => (
    <GuiV2Shell
      serverKey="desktop:local"
      connect={connect}
      onReturn={returnToV1}
      chooseDirectory={chooseDirectory}
      writeAttachment={(directory, filename, data) => window.api.writeAttachment(directory, filename, data)}
      windowControls={<WindowControls />}
    />
  ),
  root!,
)
