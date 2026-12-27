// V2 设置里的服务页：服务端版本与健康、升级、释放当前目录实例，以及只读诊断。
// 升级和重启都会影响正在跑的会话，所以都做成显式操作：升级点一次，重启要二次确认。
import { createResource, createSignal, Show } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { readList, safeRead } from "./workspace-settings-resource"
import { settingsServiceT } from "./workspace-settings-service.strings"
import { SettingsButton, SettingsGroup, SettingsInventory, SettingsPanel, SettingsRow } from "./workspace-settings-ui"

export function SettingsService(props: { client: OpencodeClient; directory?: string }) {
  const scope = () => (props.directory ? { directory: props.directory } : undefined)
  const [health, { refetch }] = createResource(async () => (await props.client.global.health({ throwOnError: true })).data)
  const [lsp] = createResource(() => readList(() => props.client.lsp.status(scope(), { throwOnError: true })))
  const [formatters] = createResource(
    () => readList(() => props.client.formatter.status(scope(), { throwOnError: true })),
  )
  const [busy, setBusy] = createSignal<"upgrade" | "restart">()
  const [note, setNote] = createSignal<{ tone: "ok" | "warn"; text: string }>()
  const [confirmRestart, setConfirmRestart] = createSignal(false)

  async function upgrade() {
    if (busy()) return
    setBusy("upgrade")
    setNote(undefined)
    try {
      // 升级失败时服务端用 400/500 带 { success: false, error }，SDK 会把它放进 error。
      const result = await props.client.global.upgrade({})
      const payload = (result.data ?? result.error) as { success?: boolean; version?: string; error?: string } | undefined
      if (payload?.success && payload.version) {
        setNote({ tone: "ok", text: settingsServiceT("upgrade.done", { version: payload.version }) })
      } else {
        setNote({
          tone: "warn",
          text: payload?.error
            ? settingsServiceT("upgrade.failed", { error: payload.error })
            : settingsServiceT("upgrade.failedUnknown"),
        })
      }
    } catch {
      setNote({ tone: "warn", text: settingsServiceT("upgrade.failedUnknown") })
    } finally {
      try {
        await refetch()
      } catch {
        // 升级/重启后读不到状态不算失败，保留上一次的版本显示。
      }
      setBusy(undefined)
    }
  }

  async function restart() {
    if (busy()) return
    if (!confirmRestart()) {
      setConfirmRestart(true)
      return
    }
    setConfirmRestart(false)
    setBusy("restart")
    setNote(undefined)
    try {
      await props.client.instance.dispose(scope() ?? {}, { throwOnError: true })
      setNote({ tone: "ok", text: settingsServiceT("restart.done") })
    } catch {
      setNote({ tone: "warn", text: settingsServiceT("restart.failed") })
    } finally {
      try {
        await refetch()
      } catch {
        // 升级/重启后读不到状态不算失败，保留上一次的版本显示。
      }
      setBusy(undefined)
    }
  }

  return (
    <SettingsPanel slot="settings-service" title={settingsServiceT("title")} description={settingsServiceT("hint")}>
      <SettingsGroup scope="server" title={settingsServiceT("status.title")}>
        <SettingsRow
          label={settingsServiceT("status.version")}
          item={{ "data-service": "version" }}
          value={safeRead(health)?.version ?? (health.loading ? t("loading") : undefined)}
        />
        <SettingsRow
          label={settingsServiceT("status.health")}
          item={{ "data-service": "health" }}
          value={
            health.error
              ? settingsServiceT("status.unavailable")
              : safeRead(health)?.healthy
                ? settingsServiceT("status.healthy")
                : safeRead(health)
                  ? settingsServiceT("status.unhealthy")
                  : undefined
          }
        >
          <SettingsButton action="refresh-service-status" disabled={!!busy() || health.loading} onClick={() => void refetch()}>
            {settingsServiceT("status.refresh")}
          </SettingsButton>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup scope="server" title={settingsServiceT("maintenance.title")}>
        <SettingsRow label={settingsServiceT("upgrade.label")} hint={settingsServiceT("upgrade.hint")} item={{ "data-service": "upgrade" }}>
          <SettingsButton action="upgrade-server" disabled={!!busy()} onClick={() => void upgrade()}>
            {busy() === "upgrade" ? settingsServiceT("upgrade.busy") : settingsServiceT("upgrade.action")}
          </SettingsButton>
        </SettingsRow>
        <SettingsRow label={settingsServiceT("restart.label")} hint={settingsServiceT("restart.hint")} item={{ "data-service": "restart" }}>
          <SettingsButton
            action={confirmRestart() ? "confirm-restart-instance" : "restart-instance"}
            tone={confirmRestart() ? "danger" : "default"}
            disabled={!!busy()}
            onClick={() => void restart()}
          >
            {busy() === "restart"
              ? settingsServiceT("restart.busy")
              : confirmRestart()
                ? settingsServiceT("restart.confirm")
                : settingsServiceT("restart.action")}
          </SettingsButton>
        </SettingsRow>
        <Show when={note()}>
          {(value) => (
            <p class="gui-v2-settings-note" data-tone={value().tone} role={value().tone === "warn" ? "alert" : "status"} data-slot="service-note">
              {value().text}
            </p>
          )}
        </Show>
      </SettingsGroup>

      <SettingsGroup scope="server" title={settingsServiceT("diagnostics.title")} description={settingsServiceT("diagnostics.hint")}>
        <SettingsInventory
          slot="diagnostics"
          kind="lsp"
          title={settingsServiceT("diagnostics.lsp")}
          resource={lsp}
          items={safeRead(lsp)}
          name={(server) => server.name}
          detail={(server) => [
            settingsServiceT(server.status === "connected" ? "lsp.connected" : "lsp.error"),
            server.root,
          ].filter(Boolean).join(" · ")}
        />
        <SettingsInventory
          slot="diagnostics"
          kind="formatter"
          title={settingsServiceT("diagnostics.formatter")}
          resource={formatters}
          items={safeRead(formatters)}
          name={(formatter) => formatter.name}
          detail={(formatter) => [
            settingsServiceT(formatter.enabled ? "formatter.enabled" : "formatter.disabled"),
            formatter.extensions.join(" "),
          ].filter(Boolean).join(" · ")}
        />
      </SettingsGroup>
    </SettingsPanel>
  )
}
