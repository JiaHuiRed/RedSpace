import { createEffect, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { MobileGatewayBridge, MobileGatewayStartInfo, MobileGatewayStatus } from "@/context/platform"
import { guiV2Locale } from "./strings"
import { useLanguage } from "@/context/language"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"
import "./workspace-settings-mobile.css"

const labels =
  guiV2Locale === "zh"
    ? {
        off: "已关闭",
        live: "正在接力",
        expired: "配对码已过期，请刷新",
        scope: "本次授权的工作区与会话",
        none: "没有可用的私人 IPv4 网卡",
        failed: "局域网接力操作失败",
        select: "选择私人 IPv4 网卡",
      }
    : {
        off: "Off",
        live: "Relaying",
        expired: "Code expired. Refresh to pair.",
        scope: "Authorized workspace and session",
        none: "No private IPv4 interface available",
        failed: "LAN relay request failed",
        select: "Choose a private IPv4 interface",
      }

export function mobilePairingPayload(info: Pick<MobileGatewayStartInfo, "url" | "pairingCode" | "fingerprint">) {
  return JSON.stringify({
    type: "redcode-mobile-pairing",
    version: 1,
    url: info.url,
    fingerprint: info.fingerprint,
    code: info.pairingCode,
  })
}

export function SettingsMobileGateway(props: { bridge: MobileGatewayBridge; directory?: string; sessionID?: string }) {
  const { t } = useLanguage()
  const [status, setStatus] = createSignal<MobileGatewayStatus>()
  const [host, setHost] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [delegate, setDelegate] = createSignal<string>()
  const [clock, setClock] = createSignal(Date.now())
  const info = () => status()?.info
  const hosts = () => status()?.hosts.filter((item) => item.address !== "127.0.0.1") ?? []
  const selected = () => props.directory && /^ses_[A-Za-z0-9_-]{1,128}$/.test(props.sessionID ?? "")
  const delegated = () => {
    const grant = status()?.approval
    return grant && clock() < grant.expiresAt ? grant : undefined
  }
  const canDelegate = () =>
    info()?.sourceApproval === true &&
    !!props.sessionID &&
    info()?.sessionID === props.sessionID &&
    info()?.directory === props.directory
  const validInfo = () => {
    const active = info()
    return active && clock() < active.pairingExpiresAt ? active : undefined
  }
  const [qr] = createResource(
    () => {
      const current = validInfo()
      return current ? mobilePairingPayload(current) : undefined
    },
    async (payload) => {
      try {
        return await (await import("qrcode")).toDataURL(payload, { margin: 4, width: 256, errorCorrectionLevel: "M" })
      } catch {
        return undefined
      }
    },
  )
  let disposed = false
  onMount(() => void run())
  onCleanup(() => {
    disposed = true
  })
  createEffect(() => {
    if (!info()) return
    setClock(Date.now())
    const timer = setInterval(() => setClock(Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  })
  async function run(action?: () => Promise<unknown>) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await action?.()
      const next = await props.bridge.getMobileGatewayStatus()
      if (disposed) return
      setClock(Date.now())
      setStatus(next)
      if (!next.hosts.some((item) => item.address === host())) setHost("")
    } catch (reason) {
      if (!disposed) setError(reason instanceof Error ? reason.message.slice(0, 240) : labels.failed)
    } finally {
      if (!disposed) setBusy(false)
    }
  }
  const approvalText =
    guiV2Locale === "zh"
      ? {
          title: "手机审批 · 默认关闭",
          grant: "委托此设备 5 分钟",
          stop: "停止手机审批",
          help: "仅当前会话的工作区源码读取。每条单独允许或拒绝，命令、写入、外部文件和电脑操作继续留在电脑。",
          ineligible: "仅 Code 主会话可以委托手机审批。当前会话仍可使用手机接力。",
          confirm: "确认委托",
          cancel: "取消",
          active: "审批委托有效至",
        }
      : {
          title: "Phone approvals · off by default",
          grant: "Delegate to this device for 5 minutes",
          stop: "Stop phone approvals",
          help: "Only workspace source reads in this session. Decide each request once. Commands, edits, external files and desktop control remain on the computer.",
          ineligible: "Only a top-level Code session can delegate approvals. You can still use phone relay here.",
          confirm: "Confirm delegation",
          cancel: "Cancel",
          active: "Delegated until",
        }
  function start() {
    if (!selected() || !props.directory || !props.sessionID || !hosts().some((item) => item.address === host())) return
    const directory = props.directory
    const sessionID = props.sessionID
    const address = host()
    void run(() => props.bridge.startMobileGateway(address, directory, sessionID))
  }
  return (
    <SettingsPanel
      title={t("settings.mobileGateway.title")}
      description={t("settings.mobileGateway.sessionScope")}
      slot="lan-relay"
    >
      <p class="gui-v2-settings-note" role="status">
        {status() ? (status()!.running ? labels.live : labels.off) : t("common.loading")}
      </p>
      <p class="gui-v2-settings-note">{t("settings.mobileGateway.networkWarning")}</p>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <Show
        when={status()?.running}
        fallback={
          <SettingsGroup title={labels.scope}>
            <Show
              when={selected()}
              fallback={<p class="gui-v2-settings-note">{t("settings.mobileGateway.sessionRequired")}</p>}
            >
              <p class="lan-scope">
                <bdi>{props.directory}</bdi>
                <code>{props.sessionID}</code>
              </p>
            </Show>
            <SettingsRow
              label={t("settings.mobileGateway.host")}
              hint={!hosts().length && status() ? labels.none : undefined}
            >
              <SettingsSelect
                label={t("settings.mobileGateway.host")}
                value={host()}
                disabled={busy()}
                options={[
                  { value: "", label: labels.select, disabled: true },
                  ...hosts().map((row) => ({ value: row.address, label: row.name + " · " + row.address })),
                ]}
                onChange={setHost}
              />
            </SettingsRow>
            <SettingsRow label={t("settings.mobileGateway.start")}>
              <SettingsButton action="lan-refresh" disabled={busy()} onClick={() => void run()}>
                {t("settings.mobileGateway.refreshDevices")}
              </SettingsButton>
              <SettingsButton
                action="lan-start"
                tone="primary"
                disabled={busy() || !host() || !selected()}
                onClick={start}
              >
                {t("settings.mobileGateway.start")}
              </SettingsButton>
            </SettingsRow>
          </SettingsGroup>
        }
      >
        <Show when={info()}>
          {(active) => (
            <SettingsGroup title={labels.scope}>
              <p class="lan-scope">
                <bdi>{active().directory}</bdi>
                <code>{active().sessionID}</code>
              </p>
              <SettingsRow label={t("settings.mobileGateway.url")}>
                <code>{active().url}</code>
              </SettingsRow>
              <SettingsRow
                label={t("settings.mobileGateway.refreshCode")}
                hint={t("settings.mobileGateway.refreshCodeDescription")}
              >
                <SettingsButton
                  action="lan-rotate"
                  disabled={busy()}
                  onClick={() => void run(() => props.bridge.refreshMobileGatewayPairingCode())}
                >
                  {t("settings.mobileGateway.refreshCode")}
                </SettingsButton>
              </SettingsRow>
            </SettingsGroup>
          )}
        </Show>
        <Show when={validInfo()} fallback={<p class="gui-v2-settings-note">{labels.expired}</p>}>
          {(active) => (
            <SettingsGroup
              title={t("settings.mobileGateway.qrTitle")}
              description={t("settings.mobileGateway.qrDescription")}
            >
              <div class="lan-qr">
                <Show when={!qr.loading && qr()}>
                  {(image) => <img src={image()} width={190} height={190} alt={t("settings.mobileGateway.qrAlt")} />}
                </Show>
                <dl>
                  <dt>{t("settings.mobileGateway.code")}</dt>
                  <dd>
                    <code>{active().pairingCode}</code>
                  </dd>
                  <dt>{t("settings.mobileGateway.fingerprint")}</dt>
                  <dd class="lan-pin">
                    <code>{active().fingerprint}</code>
                  </dd>
                  <dt>
                    {t("settings.mobileGateway.expires", {
                      time: new Date(active().pairingExpiresAt).toLocaleTimeString(),
                    })}
                  </dt>
                </dl>
              </div>
            </SettingsGroup>
          )}
        </Show>
        <SettingsGroup
          title={approvalText.title}
          description={info()?.sourceApproval === true ? approvalText.help : approvalText.ineligible}
        >
          <Show when={delegated()}>
            {(grant) => (
              <SettingsRow label={approvalText.active} value={new Date(grant().expiresAt).toLocaleTimeString()}>
                <SettingsButton
                  action="lan-approval-stop"
                  tone="danger"
                  disabled={busy()}
                  onClick={() => void run(() => props.bridge.stopMobileGatewayApproval())}
                >
                  {approvalText.stop}
                </SettingsButton>
              </SettingsRow>
            )}
          </Show>
        </SettingsGroup>
        <SettingsGroup
          title={t("settings.mobileGateway.devices")}
          description={t("settings.mobileGateway.devicesDescription")}
        >
          <For
            each={status()?.devices}
            fallback={<p class="gui-v2-settings-note">{t("settings.mobileGateway.noDevices")}</p>}
          >
            {(device) => (
              <SettingsRow label={device.name} hint={new Date(device.pairedAt).toLocaleString()}>
                <Show
                  when={delegate() === device.id}
                  fallback={
                    <SettingsButton
                      action="lan-approval-delegate"
                      disabled={busy() || delegated()?.deviceID === device.id || !canDelegate()}
                      onClick={() => setDelegate(device.id)}
                    >
                      {approvalText.grant}
                    </SettingsButton>
                  }
                >
                  <SettingsButton
                    action="lan-approval-confirm"
                    tone="primary"
                    disabled={busy() || !canDelegate()}
                    onClick={() => {
                      const session = props.sessionID
                      setDelegate(undefined)
                      if (!session) return
                      void run(async () => {
                        if (!(await props.bridge.delegateMobileGatewayApproval(device.id, session)))
                          throw new Error(labels.failed)
                      })
                    }}
                  >
                    {approvalText.confirm}
                  </SettingsButton>
                  <SettingsButton action="lan-approval-cancel" disabled={busy()} onClick={() => setDelegate(undefined)}>
                    {approvalText.cancel}
                  </SettingsButton>
                </Show>
                <SettingsButton
                  action="lan-revoke"
                  tone="danger"
                  disabled={busy()}
                  onClick={() => void run(() => props.bridge.revokeMobileGatewayDevice(device.id))}
                >
                  {t("settings.mobileGateway.revoke")}
                </SettingsButton>
              </SettingsRow>
            )}
          </For>
          <SettingsRow label={t("settings.mobileGateway.stop")} hint={t("settings.mobileGateway.stopDescription")}>
            <SettingsButton action="lan-refresh-devices" disabled={busy()} onClick={() => void run()}>
              {t("settings.mobileGateway.refreshDevices")}
            </SettingsButton>
            <SettingsButton
              action="lan-stop"
              tone="danger"
              disabled={busy()}
              onClick={() => void run(() => props.bridge.stopMobileGateway())}
            >
              {t("settings.mobileGateway.stop")}
            </SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      </Show>
    </SettingsPanel>
  )
}
