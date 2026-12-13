import { createEffect, createSignal, on, onCleanup, onMount } from "solid-js"
import { createStore, produce } from "solid-js/store"
import * as Log from "@redcode-ai/core/util/log"
import { createPetHostClient, type PetHostClient } from "@redcode-ai/ui/pet-host-client"
import { resolvePetBehavior } from "@redcode-ai/ui/pet-lines"
import {
  applyDirectoryPetEvent,
  createPetState,
  outfitFor,
  resolvePet,
  resolveSessionPet,
  type PetEvent,
  type PetState,
} from "@redcode-ai/ui/pet-state"
import { projectDirectoryKey } from "./context/project-navigation"
import { useRoute } from "./context/route"
import { useSDK } from "./context/sdk"
import { useSync } from "./context/sync"

// ProjectHost 持有一个来源，项目切换只重挂事件订阅、计时器和当前会话快照。
// 正常卸载显式释放，进程意外退出时由宿主通过 SSE 断连兜底。
const log = Log.create({ service: "tui.pet" })

const behavior = resolvePetBehavior()

// 261120 Red TUI 用自己的 Solid 运行时持有桌宠状态：共用 store（@redcode-ai/ui/pet-store）
// 会再从 ui 包加载 catalog 的 solid-js（TUI 锁 1.9.14），启动时打 duplicate-instances 警告。
// 规则仍走 pet-state 纯函数，与桌面端同口径；store 放模块级，切工作区重挂载不丢会话状态。
// 决策 → docs/plans/2026-11-20-redspace-tui-solid-fix.md
const [petStore, setPetStore] = createStore<PetState>(createPetState())

function petState() {
  return petStore
}

function feedPetEvent(event: PetEvent, directory: string) {
  const now = Date.now()
  setPetStore(produce((draft) => applyDirectoryPetEvent(draft, event, directory, now)))
}

export function createPetClient() {
  if (process.platform !== "win32") return
  const client = createPetHostClient({
    kind: "tui",
    log: (message, fields) => log.error(message, fields),
  })
  onCleanup(client.dispose)
  return client
}

export function PetSource(props: { client?: PetHostClient }) {
  const client = props.client
  if (!client) return null
  const sdk = useSDK()
  const sync = useSync()
  const route = useRoute()

  // 与 GUI PetLayer 相同的 1s tick：驱动 flash 过期与 stale 回落
  const [now, setNow] = createSignal(Date.now())
  onMount(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  })

  const off = sdk.event.on("event", (event) => {
    if (event.directory === "global") return
    // 事件联合里部分成员（server.connected 等）没有 properties；pet-state 按 type 过滤，缺字段安全忽略
    const payload = "properties" in event.payload ? event.payload : { type: event.payload.type, properties: undefined }
    feedPetEvent({ type: payload.type, properties: payload.properties }, projectDirectoryKey(event.directory))
  })
  onCleanup(off)

  // 显式激活：挂载即报（TUI 启动/工作区切换），当前会话切换再报
  createEffect(
    on(
      () => (route.data.type === "session" ? route.data.sessionID : ""),
      () => client.activate(),
    ),
  )

  let pushedKey: string | undefined
  // 1s tick + sync 状态/路由变化合并驱动；快照没变不推（键比对），宿主不可用不重试轰炸
  createEffect(() => {
    const t = now()
    const sessionID = route.data.type === "session" ? route.data.sessionID : undefined
    const directory = sdk.directory
    const display = sessionID
      ? resolveSessionPet(
          petState(),
          t,
          sessionID,
          {
            status: sync.data.session_status[sessionID],
            statusReady: sync.data.status !== "loading",
            permissions: sync.data.permission[sessionID],
            questions: sync.data.question[sessionID],
          },
          directory ? projectDirectoryKey(directory) : undefined,
        )
      : resolvePet(petState(), t)
    const outfit = outfitFor(petState(), display.sessionID)
    const key = JSON.stringify({ kind: display.kind, outfit })
    if (key === pushedKey) return
    pushedKey = key
    void client.push({ kind: display.kind, outfit, behavior }).then((shown) => {
      if (!shown) log.error("pet host unavailable; desktop app missing?", { kind: display.kind })
    })
  })

  return null
}
