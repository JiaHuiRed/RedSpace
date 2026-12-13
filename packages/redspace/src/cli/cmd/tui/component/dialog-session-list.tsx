import { useDialog, type DialogContext } from "@tui/ui/dialog"
import { DialogSelect, type DialogSelectRef } from "@tui/ui/dialog-select"
import { useRoute } from "@tui/context/route"
import { useSync } from "@tui/context/sync"
import { createMemo, createResource, createSignal, onMount, type JSX } from "solid-js"
import { Locale } from "@/util/locale"
import { useProject } from "@tui/context/project"
import { useTheme } from "../context/theme"
import { useSDK } from "../context/sdk"
import { useLocal } from "../context/local"
import { Flag } from "@redcode-ai/core/flag/flag"
import { DialogSessionRename } from "./dialog-session-rename"
import { createDebouncedSignal } from "../util/signal"
import { useToast } from "../ui/toast"
import { openWorkspaceSelect, type WorkspaceSelection, warpWorkspaceSession } from "./dialog-workspace-create"
import { Spinner } from "./spinner"
import { errorMessage } from "@/util/error"
import { DialogSessionDeleteFailed } from "./dialog-session-delete-failed"
import { WorkspaceLabel } from "./workspace-label"
import { useCommandShortcut } from "../keymap"
import { sessionsForMode } from "../companion"
import { Slot } from "../plugin/slots"
import { SessionPreviewPane } from "../feature-plugins/session/preview-pane"
import { relativeTime } from "../feature-plugins/session/util"

export function sessionListCommand(dialog: DialogContext, suggested: boolean) {
  return {
    name: "session.list",
    title: "切换会话",
    category: "Session",
    suggested,
    slashName: "sessions",
    slashAliases: ["resume", "continue"],
    run: () =>
      dialog.replace(() => (
        <Slot name="session_switcher" mode="single_winner">
          <DialogSessionList />
        </Slot>
      )),
  }
}

export function DialogSessionList(props: { preview?: boolean }) {
  const dialog = useDialog()
  const route = useRoute()
  const sync = useSync()
  const project = useProject()
  const { theme } = useTheme()
  const sdk = useSDK()
  const local = useLocal()
  const toast = useToast()
  const [toDelete, setToDelete] = createSignal<string>()
  const [search, setSearch] = createDebouncedSignal("", 150)
  const deleteHint = useCommandShortcut("session.delete")
  const quickSwitch1 = useCommandShortcut("session.quick_switch.1")
  const quickSwitch9 = useCommandShortcut("session.quick_switch.9")

  const [searchResults, { refetch }] = createResource(
    () => ({ query: search(), filter: sync.session.query() }),
    async (input) => {
      if (!input.query) return undefined
      const result = await sdk.client.session.list({ search: input.query, limit: 30, ...input.filter })
      return result.data ?? []
    },
  )

  const currentSessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))
  const owner = createMemo<{ companionID?: string } | undefined>(() => {
    if (route.data.type === "home") return route.data
    if (route.data.type !== "session") return {}
    const current = sync.session.get(route.data.sessionID)
    if (current?.mode === "chat" && !current.companionID) return
    return current
  })
  const companionID = () => owner()?.companionID
  // 全局查询也按当前模式和伙伴筛选。身份未到达时不能把会话当成 Code 提前预览。
  const roots = (rows: typeof sync.data.session) =>
    owner() ? sessionsForMode(rows, companionID()).filter((row) => row.parentID === undefined) : []
  const browsing = createMemo(() => roots(sync.data.session))
  const sessions = createMemo(() => {
    const result = searchResults()
    return result ? roots(result) : browsing()
  })
  const sessionMap = createMemo(() => new Map(sessions().map((row) => [row.id, row])))

  function recover(session: NonNullable<ReturnType<typeof sessions>[number]>) {
    const workspace = project.workspace.get(session.workspaceID!)
    const list = () => dialog.replace(() => <DialogSessionList preview={props.preview} />)
    const warp = async (selection: WorkspaceSelection) => {
      const workspaceID = await (async () => {
        if (selection.type === "none") return null
        if (selection.type === "existing") return selection.workspaceID
        const result = await sdk.client.experimental.workspace
          .create({ type: selection.workspaceType, branch: null })
          .catch(() => undefined)
        const workspace = result?.data
        if (!workspace) {
          toast.show({
            message: `Failed to create workspace: ${errorMessage(result?.error ?? "no response")}`,
            variant: "error",
          })
          return
        }
        await project.workspace.sync()
        return workspace.id
      })()
      if (workspaceID === undefined) return
      await warpWorkspaceSession({
        dialog,
        sdk,
        sync,
        project,
        toast,
        sourceWorkspaceID: session.workspaceID,
        workspaceID,
        sessionID: session.id,
        copyChanges: false,
        done: list,
      })
    }
    dialog.replace(() => (
      <DialogSessionDeleteFailed
        session={session.title}
        workspace={workspace?.name ?? session.workspaceID!}
        onDone={list}
        onDelete={async () => {
          const current = currentSessionID()
          const info = current ? sync.data.session.find((item) => item.id === current) : undefined
          const result = await sdk.client.experimental.workspace.remove({ id: session.workspaceID! })
          if (result.error) {
            toast.show({
              variant: "error",
              title: "删除工作区失败",
              message: errorMessage(result.error),
            })
            return false
          }
          await project.workspace.sync()
          await sync.session.refresh()
          if (search()) await refetch()
          if (info?.workspaceID === session.workspaceID) {
            route.navigate({
              type: "home",
              companionID: info?.companionID,
              companionName: local.companion.label(info?.companionID, info?.soul),
            })
          }
          return true
        }}
        onRestore={() => {
          void openWorkspaceSelect({
            dialog,
            sdk,
            sync,
            project,
            toast,
            onSelect: (selection) => {
              void warp(selection)
            },
          })
          return false
        }}
      />
    ))
  }

  function orderByRecency(sessionsList: NonNullable<ReturnType<typeof sessions>>) {
    return sessionsList.toSorted((a, b) => b.time.updated - a.time.updated).map((x) => x.id)
  }

  const browseOrder = createMemo<string[]>((previous) => {
    const current = new Set(orderByRecency(browsing()))
    const retained = previous.filter((id) => current.delete(id))
    return [...retained, ...current]
  }, [])

  const quickSwitchHint = createMemo(() => {
    const first = quickSwitch1()
    const last = quickSwitch9()
    if (!first || !last) return undefined
    return quickSwitchRange(first, last)
  })
  const quickSwitchFooterHints = createMemo(() => {
    const hint = quickSwitchHint()
    return hint && local.session.slots().length > 0 ? [{ title: "切换", label: hint }] : []
  })

  const options = createMemo(() => {
    const today = new Date().toDateString()
    const rows = sessionMap()
    const displayOrder = searchResults() ? orderByRecency(sessions()) : browseOrder()

    const pinned = local.session.pinned().filter((id) => rows.has(id))
    const pinnedSet = new Set(pinned)
    const slotByID = new Map<string, number>(local.session.slots().map((id, i) => [id, i + 1]))

    function buildOption(id: string, category: string) {
      const x = rows.get(id)
      if (!x) return undefined
      const workspace = x.workspaceID ? project.workspace.get(x.workspaceID) : undefined

      let footer: JSX.Element | string = ""
      if (props.preview) {
        footer = relativeTime(x.time.updated)
      } else if (Flag.REDCODE_EXPERIMENTAL_WORKSPACES) {
        if (x.workspaceID) {
          footer = workspace ? (
            <WorkspaceLabel
              type={workspace.type}
              name={workspace.name}
              status={project.workspace.status(x.workspaceID) ?? "error"}
            />
          ) : (
            <WorkspaceLabel type="unknown" name={x.workspaceID} status="error" />
          )
        }
      } else {
        footer = Locale.time(x.time.updated)
      }

      const isDeleting = toDelete() === x.id
      const status = sync.data.session_status?.[x.id]
      const isWorking = status?.type === "busy" || status?.type === "retry"
      const slot = slotByID.get(x.id)
      const gutter = isWorking
        ? () => <Spinner />
        : slot !== undefined
          ? () => <text fg={theme.accent}>{slot}</text>
          : undefined
      return {
        title: isDeleting
          ? `再次按 ${deleteHint()} 确认删除`
          : props.preview && workspace?.type === "worktree"
            ? `⎇ ${x.title}`
            : x.title,
        bg: isDeleting ? theme.error : undefined,
        value: x.id,
        category,
        footer,
        gutter,
      }
    }

    const remaining = displayOrder
      .filter((id) => !pinnedSet.has(id))
      .map((id) => {
        const x = rows.get(id)
        if (!x) return undefined
        const label = new Date(x.time.updated).toDateString()
        return buildOption(id, label === today ? "Today" : label)
      })
      .filter((x) => x !== undefined)

    return [...pinned.map((id) => buildOption(id, "Pinned")).filter((x) => x !== undefined), ...remaining]
  })

  onMount(() => {
    dialog.setSize(props.preview ? "xlarge" : "large")
  })

  let select: DialogSelectRef<string> | undefined
  const list = (
    <DialogSelect
      ref={(value) => (select = value)}
      selectedKey={(option) => option.value}
      title={
        !owner() ? "会话" : companionID() ? `Chat · ${local.companion.label(companionID())} · 会话` : "Code · 会话"
      }
      options={options()}
      skipFilter={true}
      current={currentSessionID()}
      onFilter={setSearch}
      onMove={() => {
        setToDelete(undefined)
      }}
      onSelect={(option) => {
        route.navigate({
          type: "session",
          sessionID: option.value,
        })
        dialog.clear()
      }}
      actions={[
        {
          command: "session.pin.toggle",
          title: "置顶／取消置顶",
          onTrigger: (option: { value: string }) => {
            local.session.togglePin(option.value)
          },
        },
        {
          command: "session.delete",
          title: "删除",
          onTrigger: async (option) => {
            if (toDelete() === option.value) {
              const session = sessionMap().get(option.value)
              const status = session?.workspaceID ? project.workspace.status(session.workspaceID) : undefined

              try {
                const result = await sdk.client.session.delete({ sessionID: option.value })
                if (result.error) throw result.error
              } catch (err) {
                if (session?.workspaceID) {
                  recover(session)
                } else {
                  toast.show({
                    variant: "error",
                    title: "删除会话失败",
                    message: errorMessage(err),
                  })
                }
                setToDelete(undefined)
                return
              }
              if (status && status !== "connected") {
                await sync.session.refresh()
              }
              if (search()) await refetch()
              setToDelete(undefined)
              return
            }
            setToDelete(option.value)
          },
        },
        {
          command: "session.rename",
          title: "重命名",
          onTrigger: async (option) => {
            dialog.replace(() => <DialogSessionRename session={option.value} />)
          },
        },
      ]}
      footerHints={quickSwitchFooterHints()}
    />
  )
  if (!props.preview) return list
  return (
    <box flexDirection="row" width="100%">
      <box flexBasis={68} flexShrink={0}>
        {list}
      </box>
      <box width={1} flexShrink={0} border={["left"]} borderColor={theme.borderSubtle} />
      <box flexGrow={1} flexShrink={1} flexDirection="column">
        <SessionPreviewPane session={sessionMap().get(select?.selected?.value ?? "")} />
      </box>
    </box>
  )
}

function quickSwitchRange(first: string, last: string) {
  const prefix = first.slice(0, -1)
  if (first.endsWith("1") && last === `${prefix}9`) return `${prefix}1-9`
  return `${first} through ${last}`
}
