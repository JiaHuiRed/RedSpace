// A hidden webview can suspend animation frames. Keep the old timer there,
// and bound the wait when the view is hidden just after scheduling a frame.
function nextFrame(run: () => void) {
  const visible = typeof document !== "undefined" && !document.hidden && typeof requestAnimationFrame === "function"
  const frame = visible ? requestAnimationFrame(run) : undefined
  const timer = setTimeout(run, visible ? 48 : 16)
  return () => {
    clearTimeout(timer)
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}

export function createReaderFrame(flush: () => void, schedule = nextFrame) {
  let pending: { cancel?: () => void; urgent: boolean } | undefined
  function cancel() {
    pending?.cancel?.()
    pending = undefined
  }
  function request(urgent: boolean) {
    if (pending && (!urgent || pending.urgent)) return
    cancel()
    const ticket: NonNullable<typeof pending> = { urgent }
    pending = ticket
    const run = () => {
      if (pending !== ticket) return
      cancel()
      flush()
    }
    // Finish the ordered batch outside the event listener, before another paint.
    if (urgent) queueMicrotask(run)
    else ticket.cancel = schedule(run)
  }
  return { request, cancel }
}
