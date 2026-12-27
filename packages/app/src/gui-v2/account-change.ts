// No provider, account name or credential crosses the window boundary.
const event = "gui-v2:identity-changed"
let channel: BroadcastChannel | undefined
let subscribers = 0

function notify() {
  window.dispatchEvent(new Event(event))
}

function connect() {
  if (channel || typeof window.BroadcastChannel !== "function") return channel
  try {
    const next = new window.BroadcastChannel("redspace:identity")
    next.onmessage = (message) => {
      if (message.data === "changed") notify()
    }
    channel = next
  } catch {
    // An embedded view may disallow cross-window storage and communication.
  }
  return channel
}

function release() {
  if (subscribers || !channel) return
  channel.close()
  channel = undefined
}

export function onIdentityChanged(listener: () => void) {
  window.addEventListener(event, listener)
  subscribers++
  connect()
  return () => {
    window.removeEventListener(event, listener)
    subscribers--
    release()
  }
}

export function identityChanged() {
  // Reuse the listener's channel so this window cannot receive its own
  // notification a second time after opening a fresh preview or draft.
  try {
    connect()?.postMessage("changed")
  } catch {
    // Local invalidation must work even when broadcast is unavailable.
  } finally {
    notify()
    release()
  }
}
