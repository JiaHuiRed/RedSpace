/**
 * 261205 Red GUI V2 审计 F14：把原生窗口生命周期变成 renderer 可消费的显示状态。
 *
 * 旧遮挡补偿保留：主窗仍禁用 `backgroundThrottling` 与 `CalculateNativeWinOcclusion`
 * （见 windows.ts / index.ts），因此 `document.hidden` 不能代表真实可见性。这里只读
 * BrowserWindow 自己的 visible/minimized/maximized 状态，由 main 在最小化、隐藏、
 * 显示、恢复与最大化切换时推给 renderer。
 */
export type WindowDisplayState = {
  visible: boolean
  minimized: boolean
  maximized: boolean
}

type WindowStateSource = {
  isVisible(): boolean
  isMinimized(): boolean
  isMaximized(): boolean
}

export function windowDisplayState(win: WindowStateSource): WindowDisplayState {
  return {
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    maximized: win.isMaximized(),
  }
}

/** 只有真正显示在桌面上才算活动：隐藏到托盘或被最小化都不活跃。 */
export function displayActive(state: WindowDisplayState): boolean {
  return state.visible && !state.minimized
}
