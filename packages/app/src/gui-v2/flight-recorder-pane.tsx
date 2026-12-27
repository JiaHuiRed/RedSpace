import { FlightExport } from "./flight-export"
import { getFilename } from "@redcode-ai/core/util/path"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createMemo, createSignal, onCleanup, Show } from "solid-js"
import type { DesktopSampler } from "./flight-runtime"
import { FlightRuntime } from "./flight-runtime-panel"
import { runtimeT } from "./flight-runtime.strings"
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

// 历史记录跟随项目，运行快照跟随连接。两个视图只在首次访问时取数，不做后台轮询。
export type FlightRecorderPaneProps = {
  client: OpencodeClient
  desktopSampler?: DesktopSampler
  directory: string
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
function directoryClient(client: OpencodeClient, directory: string, signal: AbortSignal): OpencodeClient {
  const request = (options?: FlightRecorderRequestOptions) => ({
    ...options,
    signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal,
  })
  const session = {
    flightRecorderSummary: (parameters?: FlightRecorderSummaryParameters, options?: FlightRecorderRequestOptions) =>
      client.session.flightRecorderSummary({ ...parameters, directory }, request(options)),
    flightRecorderRows: (parameters?: FlightRecorderRowsParameters, options?: FlightRecorderRequestOptions) =>
      client.session.flightRecorderRows({ ...parameters, directory }, request(options)),
  }
  const experimental = {
    workspace: {
      list: (parameters?: FlightRecorderWorkspacesParameters, options?: FlightRecorderRequestOptions) =>
        client.experimental.workspace.list({ ...parameters, directory }, request(options)),
    },
  }
  return { session, experimental } as unknown as OpencodeClient
}

export function FlightRecorderPane(props: FlightRecorderPaneProps) {
  return (
    <PlatformProvider value={workspaceSettingsPlatform()}>
      <LanguageProvider>
        <Show when={props.client} keyed>
          {(client) => <FlightViews {...props} client={client} />}
        </Show>
      </LanguageProvider>
    </PlatformProvider>
  )
}

function FlightViews(props: FlightRecorderPaneProps) {
  // Keep the filters and the two snapshots when switching views. A new connection discards both.
  const [view, setView] = createSignal<"initial" | "history" | "runtime">("initial")
  const runtime = () => view() === "runtime"
  // Drop the old rows and pending jumps on navigation. Do not load the next project's history
  // behind the runtime view, since doing that could initialize the instance we are measuring.
  const directory = createMemo<string | undefined>((previous) => {
    if (!props.directory.trim() || (runtime() && previous !== props.directory)) return
    return props.directory
  })
  return (
    <div class="gui-v2-flight-recorder-body" data-component="flight-recorder-pane" data-slot="flight-recorder-scroll">
      <div class="flight-views">
        <button type="button" data-action="flight-history" aria-pressed={!runtime()} onClick={() => runtime() && setView("history")}>
          {runtimeT("history")}
        </button>
        <button type="button" data-action="flight-runtime" aria-pressed={runtime()} onClick={() => setView("runtime")}>
          {runtimeT("runtime")}
        </button>
      </div>
      <div hidden={runtime()}>
        <Show
          when={directory()}
          keyed
          fallback={<div class="flight-empty" role="status" data-slot="flight-recorder-empty">{flightRecorderPaneT("pane.empty")}</div>}
        >
          {(target) => <FlightRecorderPaneBody {...props} directory={target} />}
        </Show>
      </div>
      <Show when={view() !== "initial"}>
        <div hidden={!runtime()}>
          <FlightRuntime client={props.client} desktopSampler={props.desktopSampler} />
        </div>
      </Show>
    </div>
  )
}

function FlightRecorderPaneBody(props: FlightRecorderPaneProps) {
  const language = useLanguage()
  const t = (key: string, values?: Record<string, string | number | boolean>) =>
    language.t(key as Parameters<typeof language.t>[0], values)
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const scoped = directoryClient(props.client, props.directory, controller.signal)

  // 全局行只带 sessionID/workspaceID，没有目录；直接按当前项目根跳转会把子工作区里的
  // 会话送错实例。先按 ID 取会话真实目录，取不到就抛给面板的行内详情显示失败，不猜目录。
  const openSession = async (sessionID: string) => {
    const response = await props.client.session.get(
      { directory: props.directory, sessionID },
      { signal: controller.signal, throwOnError: true },
    )
    if (controller.signal.aborted) return
    const directory = response.data?.directory
    if (!directory) throw new Error(language.t("flightRecorder.global.detail.jumpMissing"))
    props.onOpenSession(directory, sessionID)
  }

  return (
    <FlightRecorderGlobalPanel
      exportControl={(read) => <FlightExport read={read} client={props.client} directory={props.directory} />}
      inspectorLabels={{
        filters: flightRecorderPaneT("pane.filters"),
        metrics: flightRecorderPaneT("pane.metrics"),
        notes: flightRecorderPaneT("pane.notes"),
      }}
      serverName={props.directory}
      projectName={getFilename(props.directory)}
      locale={() => language.intl()}
      t={t}
      loadSummary={(filters: FlightRecorderGlobalFilters) => loadFlightRecorderGlobalSummary(scoped, filters)}
      loadRows={(input: FlightRecorderGlobalRowsInput) => loadFlightRecorderGlobalRows(scoped, input)}
      loadWorkspaces={() => loadFlightRecorderGlobalWorkspaces(scoped)}
      onOpenSession={openSession}
    />
  )
}
