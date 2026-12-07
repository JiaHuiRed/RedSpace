import { getFilename } from "@redcode-ai/core/util/path"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { LanguageProvider, useLanguage } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import {
  FlightRecorderGlobalPanel,
  type FlightRecorderGlobalFilters,
  type FlightRecorderGlobalRowsInput,
} from "@/components/flight-recorder/flight-recorder-global"
import {
  loadFlightRecorderGlobalRows,
  loadFlightRecorderGlobalSummary,
  loadFlightRecorderGlobalWorkspaces,
} from "@/components/flight-recorder/flight-recorder-global-api"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { flightRecorderPaneT } from "./flight-recorder-pane.strings"
import "./flight-recorder-pane.css"

// GUI V2 右栏的飞行记录仪：作用域固定为「当前服务器 + 当前项目」，与 V1 全局面板同一份实现，
// 只在入口打开时挂载、关闭即卸载，全程不轮询。面板正文、筛选与详情都复用 V1，
// 这里只补右栏外壳、目录作用域和跳会话的目录解析。

export type FlightRecorderPaneProps = {
  client: OpencodeClient
  directory: string
  onClose: () => void
  onOpenSession: (directory: string, sessionID: string) => void
}

type FlightRecorderSummaryParameters = NonNullable<
  Parameters<OpencodeClient["session"]["flightRecorderSummary"]>[0]
>
type FlightRecorderRowsParameters = NonNullable<
  Parameters<OpencodeClient["session"]["flightRecorderRows"]>[0]
>
type FlightRecorderWorkspacesParameters = NonNullable<
  Parameters<OpencodeClient["experimental"]["workspace"]["list"]>[0]
>
type FlightRecorderRequestOptions = Parameters<OpencodeClient["session"]["flightRecorderSummary"]>[1]

// V1 加载器假设当前目录已经固定在建好的 client 上（dialog-flight-recorder.tsx 用
// createClient({ directory })）。V2 的 client 是连接级共享实例，目录按调用传入，
// 所以这里只给加载器实际使用的三个查询接口补上 directory。其余方法不暴露：
// 加载器将来若新增调用，单测会立刻失败，而不是悄悄打到别的目录。
function directoryClient(client: OpencodeClient, directory: string): OpencodeClient {
  const session = {
    flightRecorderSummary: (parameters?: FlightRecorderSummaryParameters, options?: FlightRecorderRequestOptions) =>
      client.session.flightRecorderSummary({ ...parameters, directory }, options),
    flightRecorderRows: (parameters?: FlightRecorderRowsParameters, options?: FlightRecorderRequestOptions) =>
      client.session.flightRecorderRows({ ...parameters, directory }, options),
  }
  const experimental = {
    workspace: {
      list: (parameters?: FlightRecorderWorkspacesParameters, options?: FlightRecorderRequestOptions) =>
        client.experimental.workspace.list({ ...parameters, directory }, options),
    },
  }
  return { session, experimental } as unknown as OpencodeClient
}

export function FlightRecorderPane(props: FlightRecorderPaneProps) {
  // V2 外壳不挂 V1 的 Platform/Language 上下文；V1 面板的文案全部来自 app 字典，
  // 因此按 workspace-rail.tsx 的做法在面板内部自带 provider，不依赖外层装配。
  return (
    <PlatformProvider value={workspaceSettingsPlatform()}>
      <LanguageProvider>
        <FlightRecorderPaneBody {...props} />
      </LanguageProvider>
    </PlatformProvider>
  )
}

function FlightRecorderPaneBody(props: FlightRecorderPaneProps) {
  const language = useLanguage()
  const t = (key: string, values?: Record<string, string | number | boolean>) =>
    language.t(key as Parameters<typeof language.t>[0], values)
  const title = () => language.t("flightRecorder.global.title")
  const scoped = () => directoryClient(props.client, props.directory)

  // 全局行只带 sessionID/workspaceID，没有目录；直接按当前项目根跳转会把子工作区里的
  // 会话送错实例。先按 ID 取会话真实目录，取不到就抛给面板的行内详情显示失败，不猜目录。
  const openSession = async (sessionID: string) => {
    const response = await props.client.session.get({ directory: props.directory, sessionID }, { throwOnError: true })
    const directory = response.data?.directory
    if (!directory) throw new Error(language.t("flightRecorder.global.detail.jumpMissing"))
    props.onOpenSession(directory, sessionID)
  }

  return (
    <section data-component="flight-recorder-pane" aria-label={title()}>
      <header class="gui-v2-flight-recorder-head">
        <h2 class="gui-v2-flight-recorder-title">{title()}</h2>
        <button
          type="button"
          class="gui-v2-flight-recorder-close"
          data-action="close-flight-recorder"
          aria-label={flightRecorderPaneT("pane.close")}
          title={flightRecorderPaneT("pane.close")}
          onClick={() => props.onClose()}
        >
          <Icon name="close-small" />
        </button>
      </header>
      <div class="gui-v2-flight-recorder-body" data-slot="flight-recorder-scroll">
        <FlightRecorderGlobalPanel
          serverName={props.directory}
          projectName={getFilename(props.directory)}
          locale={() => language.intl()}
          t={t}
          loadSummary={(filters: FlightRecorderGlobalFilters) => loadFlightRecorderGlobalSummary(scoped(), filters)}
          loadRows={(input: FlightRecorderGlobalRowsInput) => loadFlightRecorderGlobalRows(scoped(), input)}
          loadWorkspaces={() => loadFlightRecorderGlobalWorkspaces(scoped())}
          onOpenSession={openSession}
        />
      </div>
    </section>
  )
}
