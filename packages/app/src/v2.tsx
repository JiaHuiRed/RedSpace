import { render } from "solid-js/web"
import { createSignal, Match, onCleanup, onMount, Switch } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { GuiV2Shell } from "@/gui-v2"
import { t } from "@/gui-v2/strings"
import { responseStatus, workspaceHref } from "@/gui-v2/workspace-sessions"
import { resolveBrowserConnection } from "@/utils/browser-server"
import { pathKey } from "@/utils/path-key"
import { createSdkForServer } from "@/utils/server"
import { legacySessionPath, WEB_V1_BASE } from "@/utils/web-paths"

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
  // 不把已从地址栏移除的 token 重新拼进 URL，也不写入 session/localStorage。
  // 边界：若服务端只通过一次性 auth_token 认证，V1 会在这次整页导航后要求重新认证。
  location.assign(WEB_V1_BASE)
}

function replaceLegacyPath(href: string) {
  history.replaceState(history.state, "", `/${location.search}${href}`)
}

if (/^\/chat\/?$/.test(location.pathname)) {
  const companion = new URLSearchParams(location.search).get("companion")
  replaceLegacyPath(companion ? workspaceHref("chat", companion) : workspaceHref("chat"))
}

function WebWorkspace(props: { connect: () => Promise<OpencodeClient> }) {
  return (
    <GuiV2Shell
      serverKey={server ? server.origin + server.pathname : ""}
      serverUrl={target.url}
      connect={props.connect}
      signIn={signIn}
      browseServer
      onReturn={returnToV1}
    />
  )
}

function directoryKey(value: string) {
  const path = pathKey(value)
  return /^(?:[A-Za-z]:\/|\/\/)/.test(path) ? path.toLowerCase() : path
}

function LegacySession(props: { link: NonNullable<ReturnType<typeof legacySessionPath>> }) {
  const [state, setState] = createSignal<"loading" | "unauthorized" | "missing" | "error">("loading")
  const [connected, setConnected] = createSignal<OpencodeClient>()
  const fallback = `${WEB_V1_BASE}${location.pathname}${location.search}`
  let current = createSdkForServer({ server: target })
  let request: AbortController | undefined
  onCleanup(() => request?.abort())

  async function open(client: OpencodeClient) {
    const link = props.link
    if ("invalid" in link) return void setState("missing")
    request?.abort()
    const run = new AbortController()
    request = run
    current = client
    setState("loading")
    try {
      const { data } = await client.session.get(link, { signal: run.signal, throwOnError: true })
      if (run.signal.aborted) return
      // Session lookup is global by ID. The old URL's directory is part of its identity.
      if (data.id !== link.sessionID || directoryKey(data.directory) !== directoryKey(link.directory))
        return void setState("missing")
      const owner = data.mode === "chat" ? data.companionID : data.projectID
      if (!owner) return void setState("missing")
      replaceLegacyPath(workspaceHref(data.mode === "chat" ? "chat" : "code", owner, data.id))
      setConnected(client)
    } catch (error) {
      if (run.signal.aborted) return
      const code = responseStatus(error)
      setState(code === 401 ? "unauthorized" : code === 404 ? "missing" : "error")
    }
  }

  const start = () => open(current)
  onMount(() => void start())
  return (
    <Switch>
      <Match when={connected()} keyed>
        {(client) => <WebWorkspace connect={() => Promise.resolve(client)} />}
      </Match>
      <Match when={true}>
        <main class="gui-v2-state" data-component="gui-v2" data-state={state()}>
          <Switch>
            <Match when={state() === "loading"}>
              <p role="status">{t("loading")}</p>
            </Match>
            <Match when={state() === "unauthorized"}>{signIn((client) => void open(client))}</Match>
            <Match when={state() === "missing" || state() === "error"}>
              <p role="alert">{t(state() === "missing" ? "sessions.missing" : "link.failed")}</p>
              {state() === "error" && (
                <button class="gui-v2-button" type="button" onClick={() => void start()}>
                  {t("retry")}
                </button>
              )}
              <a class="gui-v2-button" href={fallback}>{t("return")}</a>
              <a class="gui-v2-button" href="/">{t("mode.code")}</a>
            </Match>
          </Switch>
        </main>
      </Match>
    </Switch>
  )
}

const root = document.getElementById("root")
if (root instanceof HTMLElement) {
  const legacy = legacySessionPath(location.pathname)
  render(() => (legacy ? <LegacySession link={legacy} /> : <WebWorkspace connect={connect} />), root)
}
