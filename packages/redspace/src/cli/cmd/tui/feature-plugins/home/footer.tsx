import type { TuiPlugin, TuiPluginApi } from "@redcode-ai/plugin/tui"
import { projectCostCNY } from "@redcode-ai/core/currency"
import { cacheHitPercent } from "@redcode-ai/core/util/cache-rate"
import type { InternalTuiPlugin } from "../../plugin/internal"
import { createMemo, createResource, Match, onCleanup, Show, Switch } from "solid-js"
import { Global } from "@redcode-ai/core/global"
import { useEvent } from "@tui/context/event"
import { useSDK } from "@tui/context/sdk"
import { useSync } from "@tui/context/sync"
import { useDialog } from "@tui/ui/dialog"
import { DialogMcp } from "@tui/component/dialog-mcp"

const id = "internal:home-footer"

// 与 GUI 首页共用记账币种和旧服务折算口径。
const money = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" })

function Directory(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current
  const dir = createMemo(() => {
    // 261110 Red 只显示所属项目目录；进程 cwd 是多项目切换前的启动目录，不代表当前项目
    const dir = props.api.state.path.directory
    const out = dir.replace(Global.Path.home, "~")
    const branch = props.api.state.vcs?.branch
    if (branch) return out + ":" + branch
    return out
  })

  return <text fg={theme().textMuted}>{dir()}</text>
}

function Mcp(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current
  const dialog = useDialog()
  const list = createMemo(() => props.api.state.mcp())
  const has = createMemo(() => list().length > 0)
  const err = createMemo(() => list().some((item) => item.status === "failed"))
  const count = createMemo(() => list().filter((item) => item.status === "connected").length)

  return (
    <Show when={has()}>
      <box gap={1} flexDirection="row" flexShrink={0}>
        <box onMouseUp={() => dialog.replace(() => <DialogMcp />)}>
          <text fg={theme().text}>
            <Switch>
              <Match when={err()}>
                <span style={{ fg: theme().error }}>⊙ </span>
              </Match>
              <Match when={true}>
                <span style={{ fg: count() > 0 ? theme().success : theme().textMuted }}>⊙ </span>
              </Match>
            </Switch>
            {`${count()} MCP`}
          </text>
        </box>
        <text fg={theme().textMuted}>/status</text>
      </box>
    </Show>
  )
}

// 261022 Red 会话列表只返回近期/有限条目，累计计费改读和 GUI 相同的全项目聚合
function Stats(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current
  const sync = useSync()
  const sdk = useSDK()
  const event = useEvent()
  const [usage, { refetch }] = createResource(async () => {
    const result = await sdk.client.session.usage({ range: "all" })
    return result.data
  })
  onCleanup(event.on("session.updated", () => void refetch()))

  const stats = createMemo(() => {
    const data = usage()
    if (!data) return { costCNY: 0, hitPct: null, count: 0 }

    const costCNY = projectCostCNY(data.models, data.cost, (providerID, modelID) => {
      const model = sync.data.provider.find((p) => p.id === providerID)?.models[modelID]
      return model && (model.cost?.currency ?? "USD")
    })
    const hitPct =
      cacheHitPercent({ read: data.tokens.cacheRead, miss: data.tokens.input, write: data.tokens.cacheWrite }, 0) ??
      null
    return { costCNY, hitPct, count: data.sessions }
  })

  return (
    <Show when={stats().count > 0}>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <text fg={theme().textMuted}>{stats().costCNY === undefined ? "—" : money.format(stats().costCNY!)}</text>
        <Show when={stats().hitPct !== null}>
          <text fg={theme().textMuted}>· cache hit {stats().hitPct}%</text>
        </Show>
      </box>
    </Show>
  )
}

function Version(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current

  return (
    <box flexShrink={0}>
      <text fg={theme().textMuted}>{props.api.app.version}</text>
    </box>
  )
}

function View(props: { api: TuiPluginApi }) {
  return (
    <box
      width="100%"
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      paddingRight={2}
      flexDirection="row"
      flexShrink={0}
      gap={2}
    >
      <Directory api={props.api} />
      <Mcp api={props.api} />
      <Stats api={props.api} />
      <box flexGrow={1} />
      <Version api={props.api} />
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      home_footer() {
        return <View api={api} />
      },
    },
  })
}

const plugin: InternalTuiPlugin = {
  id,
  tui,
}

export default plugin
