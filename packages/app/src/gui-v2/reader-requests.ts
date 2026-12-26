// 在排队时就领取读取权。新请求、切换网络或卸载都能让尚未启动的旧请求失效。
export function createReadSlot() {
  let current: AbortController | undefined

  function abort() {
    const previous = current
    current = undefined
    previous?.abort()
  }

  function begin(external?: AbortSignal): ReadLease {
    abort()
    const controller = new AbortController()
    current = controller
    const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal
    return {
      signal,
      isCurrent: () => current === controller && !signal.aborted,
      end() {
        if (current !== controller) return false
        current = undefined
        return true
      },
    }
  }

  return {
    begin,
    abort,
    get active() {
      return current !== undefined
    },
  }
}

export type ReadLease = {
  signal: AbortSignal
  isCurrent(): boolean
  end(): boolean
}
