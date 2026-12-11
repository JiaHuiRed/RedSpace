import type { TuiPlugin, TuiPluginApi } from "@redcode-ai/plugin/tui"
import type { InternalTuiPlugin } from "../../plugin/internal"
import { createMemo, createResource, For, Show, createSignal } from "solid-js"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { Locale } from "@/util/locale"
import { getScrollAcceleration } from "@tui/util/scroll"
import { compactDiffLines } from "@tui/util/compact-diff"

const id = "internal:sidebar-files"

function View(props: { api: TuiPluginApi; session_id: string }) {
  const [open, setOpen] = createSignal(true)
  const theme = () => props.api.theme.current
  const list = createMemo(() => props.api.state.session.diff(props.session_id))
  const total = createMemo(() => props.api.state.session.get(props.session_id)?.summary?.files ?? list().length)

  // 261203 YuQi 点击文件看具体 diff：复用会话级 session.diff（含 patch 正文）。
  // replace 会把弹窗尺寸重置回 medium，必须在它之后 setSize。
  const showDiff = (file: string) => {
    props.api.ui.dialog.replace(() => <FileDiffView api={props.api} sessionID={props.session_id} file={file} />)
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
              <box flexDirection="row" gap={1} justifyContent="space-between" onMouseUp={() => showDiff(item.file)}>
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
  // The detail view only needs this file; changing the selection must refetch it.
  const [diff] = createResource(
    () => ({ sessionID: props.sessionID, file: props.file }),
    async (input) => {
      const result = await props.api.client.session.diff(input, { throwOnError: true })
      return result.data ?? []
    },
  )
  const entry = createMemo(() => (diff.error ? undefined : diff()?.find((item) => item.file === props.file)))
  const patch = () => entry()?.patch
  const compact = createMemo(() => {
    const value = patch()
    return value ? compactDiffLines(value) : undefined
  })
  const [fullContext, setFullContext] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined
  const toggleContext = () => {
    setFullContext((value) => !value)
    scroll?.scrollTo(0)
  }
  useKeyboard((event) => {
    if (event.name !== "tab" || event.shift || event.ctrl || event.meta || event.defaultPrevented || !compact()) return
    event.preventDefault()
    event.stopPropagation()
    toggleContext()
  })
  const lines = createMemo(() => {
    const value = patch()
    if (!value) return []
    return ((!fullContext() && compact()) || value.split("\n")).map((line) => ({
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
        <box flexDirection="row" gap={1} minWidth={0} flexShrink={1}>
          <text attributes={TextAttributes.BOLD} fg={theme().text} wrapMode="none" flexShrink={1}>
            {Locale.truncateLeft(props.file, Math.max(12, Math.min(116, dimensions().width) - 40))}
          </text>
          <Show when={entry()}>
            <text fg={theme().diffAdded}>+{entry()!.additions}</text>
            <text fg={theme().diffRemoved}>-{entry()!.deletions}</text>
          </Show>
        </box>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={compact()}>
            <text fg={theme().text} onMouseUp={toggleContext}>
              {fullContext() ? "[ 只看改动 ] Tab" : "[ 查看全文 ] Tab"}
            </text>
          </Show>
          <text fg={theme().textMuted} onMouseUp={() => props.api.ui.dialog.clear()}>
            esc
          </text>
        </box>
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
              ref={(node) => (scroll = node)}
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
