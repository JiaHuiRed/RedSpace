import { render } from "solid-js/web"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { GuiV2Shell } from "@/gui-v2"
import { t } from "@/gui-v2/strings"
import { resolveBrowserConnection } from "@/utils/browser-server"
import { createSdkForServer } from "@/utils/server"

// 连接解析只发生一次：URL 里的 auth_token 在这里被移除，之后的重试复用同一份内存凭据。
// 服务器地址、默认服务器和跨 origin 凭据规则由 utils/browser-server 与 V1 入口共用。
const { target } = resolveBrowserConnection()

function connect(): Promise<OpencodeClient> {
  return Promise.resolve(createSdkForServer({ server: target }))
}

const server = URL.parse(target.url)
let username = target.username ?? "redcode"
let rejected = !!target.password

function signIn(accept: (client: OpencodeClient) => void) {
  const safeTransport =
    server?.protocol === "https:" ||
    (server?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname))
  if (!server || !window.isSecureContext || !safeTransport) {
    return (
      <p class="gui-v2-message" role="status">
        {t("auth.secure")}
      </p>
    )
  }

  return (
    <form
      class="gui-v2-login"
      method="post"
      onSubmit={(event) => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        username = String(fields.get("username"))
        const password = String(fields.get("password"))
        event.currentTarget.reset()
        rejected = true
        accept(createSdkForServer({ server: { url: target.url, username, password } }))
      }}
    >
      <p class="gui-v2-message" role="status">
        {rejected ? t("auth.rejected") : t("auth.required")} <bdi>{server.origin}</bdi>
      </p>
      <label>
        {t("auth.username")}
        <input name="username" autocomplete="username" value={username} required />
      </label>
      <label>
        {t("auth.password")}
        <input type="password" name="password" autocomplete="current-password" required />
      </label>
      <button type="submit" class="gui-v2-button">
        {t("auth.signIn")}
      </button>
    </form>
  )
}

function returnToV1() {
  // 回归 V1 默认页。不把已从地址栏移除的 token 重新拼进 URL，也不写入 session/localStorage。
  // 边界：若服务端只通过一次性 auth_token 认证，V1 会在这次整页导航后要求重新认证。
  location.assign("/")
}

const root = document.getElementById("root")
if (root instanceof HTMLElement) {
  render(
    () => (
      <GuiV2Shell
        serverKey={server ? server.origin + server.pathname : ""}
        serverUrl={target.url}
        connect={connect}
        signIn={signIn}
        onReturn={returnToV1}
      />
    ),
    root,
  )
}
