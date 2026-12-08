import { Show, createEffect, createMemo, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useServerSync } from "@/context/server-sync"
import { pathKey } from "@/utils/path-key"
import { petState } from "@redcode-ai/ui/pet-store"
import { outfitFor, resolvePet, resolveSessionPet } from "@redcode-ai/ui/pet-state"
import { PetView } from "./pet-view"
import "./pet-layer.css"

export type { DesktopPetBridge, DesktopPetLayout, DesktopPetSnapshot } from "@redcode-ai/ui/desktop-pet"
export { PetView } from "./pet-view"

export function PetLayer(props: { sessionID?: string; directory?: string }) {
  const settings = useSettings()
  const sync = useServerSync()
  const platform = usePlatform()
  const [view, setView] = createStore({ now: Date.now() })
  // 261119 Red closed latch：用户点 × 只关本次显示（宿主侧），内联 DOM 在下一次
  // push 确认（shown=true 保持隐藏 / shown=false 宿主不可用走内联兜底）前不出现，
  // 避免关掉桌面赤后又在窗口里立刻冒出来一只。
  const [native, setNative] = createStore({ active: false, closed: false })

  // 260929 Red tick 跟着开关走：关宠后不再每秒 resolvePet。
  createEffect(() => {
    if (!settings.general.petEnabled()) return
    setView("now", Date.now())
    const timer = setInterval(() => setView("now", Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  })

  const display = createMemo(() => {
    const sessionID = props.sessionID
    if (!sessionID) return resolvePet(petState(), view.now)
    const directory = props.directory
    const child = directory ? sync.peek(directory, { bootstrap: false })[0] : undefined
    return resolveSessionPet(petState(), view.now, sessionID, child && {
      status: child.session_status_ready ? child.session_status[sessionID] : undefined,
      statusReady: child.session_status_ready,
      permissions: child.permission[sessionID],
      questions: child.question[sessionID],
    }, directory ? pathKey(directory) : undefined)
  })
  const kind = createMemo(() => display().kind)
  const outfit = createMemo(() => outfitFor(petState(), display().sessionID))
  const scope = createMemo(() => `${props.directory ?? ""}\0${props.sessionID ?? ""}`)
  const inlinePosition = {
    get: () => settings.general.petPosition(),
    set: (position: { x: number; y: number } | undefined) => settings.general.setPetPosition(position),
  }

  // 261119 Red 显式激活接管：挂载即报一次（启动同为激活点），当前会话/目录变化再报
  createEffect(
    on(
      () => `${props.directory ?? ""}\0${props.sessionID ?? ""}`,
      () => platform.desktopPet?.activate(),
    ),
  )

  // 261118 Red 只在桌面桥存在时才走原生窗：设置未就绪不推（避免默认值闪一次），
  // 关闭推 null；in-flight 结果用 token 去重，避免旧 Promise 把新状态改回去。
  let publishToken = 0
  createEffect(() => {
    const bridge = platform.desktopPet
    if (!bridge) return
    if (!settings.ready()) return
    const snapshot = settings.general.petEnabled()
      ? { kind: kind(), outfit: outfit(), behavior: settings.general.petBehavior() }
      : null
    const token = ++publishToken
    void bridge.update(snapshot).then(
      (shown) => {
        // push 有了结论就清 latch：shown=true 原生接管（内联继续隐藏），
        // shown=false 宿主不可用，回内联兜底
        if (token === publishToken) setNative({ active: shown, closed: false })
      },
      () => {
        if (token === publishToken) setNative({ active: false, closed: false })
      },
    )
  })

  createEffect(() => {
    if (!settings.general.petEnabled()) setNative("active", false)
  })

  createEffect(() => {
    const bridge = platform.desktopPet
    if (!bridge) return
    const off = bridge.onClosed(() => {
      // 261119 Red 已定决策：点关闭只关本次显示，不改 petEnabled；下次显式激活（焦点/切会话）恢复
      setNative({ active: false, closed: true })
    })
    onCleanup(off)
  })

  onCleanup(() => {
    publishToken++
    void platform.desktopPet?.update(null).catch((error) => console.warn("Could not release desktop pet", error))
  })

  return (
    <Show when={!native.active && !native.closed}>
      <PetView
        enabled={settings.general.petEnabled()}
        display={display()}
        outfit={outfit()}
        behavior={settings.general.petBehavior()}
        scope={scope()}
        onClose={() => settings.general.setPetEnabled(false)}
        inlinePosition={inlinePosition}
      />
    </Show>
  )
}
