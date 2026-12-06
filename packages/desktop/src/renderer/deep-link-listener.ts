type Host = {
  onDeepLink: (receive: (urls: string[]) => void) => () => void
  consumeInitialDeepLinks: () => Promise<string[]>
  markDeepLinksReady: () => Promise<unknown>
}

export function subscribeDeepLinks(api: Partial<Host>, receive: (urls: string[]) => void) {
  if (!api.onDeepLink || !api.consumeInitialDeepLinks || !api.markDeepLinksReady) return () => {}
  let active = true
  const unsubscribe = api.onDeepLink((urls) => {
    if (active) receive(urls)
  })
  void api.consumeInitialDeepLinks().then((urls) => {
    if (!active) return
    receive(urls)
    return api.markDeepLinksReady?.()
  }).catch(console.warn)
  return () => {
    active = false
    unsubscribe()
  }
}
