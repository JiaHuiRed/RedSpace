import { createEffect, createSignal, Show } from "solid-js"
import { useServer } from "@/context/server"
import { handoffV1SessionHref, handoffV2Href, readGuiV2Handoff, writeGuiV2Handoff } from "./handoff"
import { t } from "./strings"

export function GuiV2HandoffNotice(props: { navigate?: (href: string) => void }) {
  const server = useServer()
  const [slip, setSlip] = createSignal(readGuiV2Handoff())
  const current = () => {
    const record = slip()
    const conn = server.current
    if (!record || !conn) return
    const url = URL.parse(conn.http.url)
    const key = conn.type === "sidecar" && conn.variant === "base" ? "desktop:local" : url && url.origin + url.pathname
    return record.serverKey === key ? record : undefined
  }
  function dismiss() {
    writeGuiV2Handoff()
    setSlip(undefined)
  }
  createEffect(() => {
    const record = current()
    if (!record?.openSession || !record.session || !props.navigate) return
    dismiss()
    props.navigate(handoffV1SessionHref(record.session))
  })
  return (
    <Show when={current()}>
      {(record) => (
        <aside
          data-slot="v2-handoff-notice"
          role="region"
          aria-label={t("handoffNotice.title")}
          class="fixed bottom-4 left-1/2 z-50 flex w-[min(600px,calc(100vw-32px))] -translate-x-1/2 flex-col gap-3 rounded-xl border border-border-weak-base bg-surface-raised-base p-4 text-text-base shadow-lg"
        >
          <strong>{t("handoffNotice.title")}</strong>
          <p>{t("handoffNotice.body")}</p>
          <div class="flex flex-wrap justify-end gap-3">
            <button type="button" data-action="handoff-dismiss" onClick={dismiss}>
              {t("handoffNotice.dismiss")}
            </button>
            <Show when={props.navigate && record().session}>
              {(session) => (
                <button
                  type="button"
                  data-action="handoff-open-v1-session"
                  onClick={() => props.navigate?.(handoffV1SessionHref(session()))}
                >
                  {t("handoffNotice.openSession")}
                </button>
              )}
            </Show>
            <button
              type="button"
              data-action="handoff-back-to-v2"
              onClick={() => location.assign(handoffV2Href(record()))}
            >
              {t("handoffNotice.back")}
            </button>
          </div>
        </aside>
      )}
    </Show>
  )
}
