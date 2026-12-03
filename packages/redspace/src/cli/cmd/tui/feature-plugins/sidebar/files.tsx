import type { TuiPlugin, TuiPluginApi } from "@redcode-ai/plugin/tui"
import type { InternalTuiPlugin } from "../../plugin/internal"
import { createMemo, createResource, For, Show, createSignal } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Locale } from "@/util/locale"
import { getScrollAcceleration } from "@tui/util/scroll"

const id = "internal:sidebar-files"

function View(props: { api: TuiPluginApi; session_id: string }) {
  const [open, setOpen] = createSignal(true)
  const theme = () => props.api.theme.current
  const list = createMemo(() => props.api.state.session.diff(props.session_id))
  const total = createMemo(() => props.api.state.session.get(props.session_id)?.summary?.files ?? list().length)

  // 261203 YuQi 点击文件看具体 diff：复用会话级 session.diff（含 patch 正文）。
  // replace 会把弹窗尺寸重置回 medium，必须在它之后 setSize。
  const showDiff = (file: string) => {
    props.api.ui.dialog.replace(() => (
      <FileDiffView api={props.api} sessionID={props.session_id} file={file} />
    ))
    props.api.ui.dialog.setSize("xlarge")
  }
  // 261203 YuQi 侧栏主界面入口：不再只靠命令面板 /diff 才能发现。
  const showAll = () => {
    props.api.route.navigate("diff", {
      mode: "last-turn",
      sessionID: props.session_id,
      returnRoute: props.api.route.current,
    })
  }

  return (
    <Show when={list().length > 0}>
      {/* 260615 Red section with border title */}
      <box
        border={["top"]}
        borderColor={theme().borderSubtle ?? theme().textMuted}
        title={` Files ${total()} `}
        titleAlignment="left"
        paddingTop={0}
      >
        <box flexDirection="row" gap={1} onMouseDown={() => list().length > 2 && setOpen((x) => !x)}>
          <Show when={list().length > 2}>
            <text fg={theme().textMuted}>{open() ? "▾" : "▸"}</text>
          </Show>
        </box>
        <Show when={list().length <= 2 || open()}>
          <box flexDirection="row" justifyContent="space-between" gap={1}>
            <text fg={theme().textMuted} wrapMode="none">
              点击文件看 diff
            </text>
            <text fg={theme().textMuted} flexShrink={0} onMouseUp={showAll}>
              全部 ›
            </text>
          </box>
          <Show when={list().length < total()}>
            <text fg={theme().textMuted}>Showing {list().length} recent files</text>
          </Show>
          <For each={list()}>
            {(item) => (
              <box
                flexDirection="row"
                gap={1}
                justifyContent="space-between"
                onMouseUp={() => showDiff(item.file)}
              >
                <text fg={theme().textMuted} wrapMode="none">
                  {item.file}
                </text>
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <Show when={item.additions}>
                    <text fg={theme().diffAdded}>+{item.additions}</text>
                  </Show>
                  <Show when={item.deletions}>
                    <text fg={theme().diffRemoved}>-{item.deletions}</text>
                  </Show>
                </box>
              </box>
            )}
          </For>
        </Show>
      </box>
    </Show>
  )
}

function FileDiffView(props: { api: TuiPluginApi; sessionID: string; file: string }) {
  const theme = () => props.api.theme.current
  const dimensions = useTerminalDimensions()
  const scrollAcceleration = createMemo(() => getScrollAcceleration(props.api.tuiConfig))
  // 只看一个文件也走会话级 diff：服务端已在 capPatches 里限定正文总量（4MB）。
  const [diff] = createResource(
    () => props.sessionID,
    async (sessionID) => {
      const result = await props.api.client.session.diff({ sessionID }, { throwOnError: true })
      return result.data ?? []
    },
  )
  const entry = createMemo(() => diff()?.find((item) => item.file === props.file))
  const lines = createMemo(() => {
    const patch = entry()?.patch
    if (!patch) return []
    return patch.split("\n").map((line) => ({
      text: line,
      fg: line.startsWith("@@")
        ? theme().diffHunkHeader
        : line.startsWith("+")
          ? theme().diffAdded
          : line.startsWith("-")
            ? theme().diffRemoved
            : theme().textMuted,
    }))
  })
  const height = createMemo(() => Math.max(8, Math.floor(dimensions().height * 0.6)))

  return (
    <box gap={1}>
      <box flexDirection="row" justifyContent="space-between" paddingLeft={2} paddingRight={2} gap={2}>
        <box flexDirection="row" gap={1} minWidth={0}>
          <text attributes={TextAttributes.BOLD} fg={theme().text} wrapMode="none">
            {Locale.truncateLeft(props.file, Math.max(20, dimensions().width - 32))}
          </text>
          <Show when={entry()}>
            <text fg={theme().diffAdded}>+{entry()!.additions}</text>
            <text fg={theme().diffRemoved}>-{entry()!.deletions}</text>
          </Show>
        </box>
        <text fg={theme().textMuted} onMouseUp={() => props.api.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <Show when={!diff.loading} fallback={<text fg={theme().textMuted}>loading diff…</text>}>
        <Show
          when={diff.error || lines().length > 0}
          fallback={<text fg={theme().textMuted}>没有可显示的 diff 正文（可能超出摘要上限或尚未生成）</text>}
        >
          <Show
            when={!diff.error}
            fallback={<text fg={theme().diffRemoved}>{`读取 diff 失败：${String(diff.error)}`}</text>}
          >
            <scrollbox
              height={height()}
              scrollbarOptions={{ visible: true }}
              scrollAcceleration={scrollAcceleration()}
            >
              <For each={lines()}>
                {(line) => (
                  <text fg={line.fg} wrapMode="none">
                    {line.text || " "}
                  </text>
                )}
              </For>
            </scrollbox>
          </Show>
        </Show>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 300,
    slots: {
      sidebar_content(_ctx, props) {
        return <View api={api} session_id={props.session_id} />
      },
    },
  })
}

const plugin: InternalTuiPlugin = {
  id,
  tui,
}

export default plugin
