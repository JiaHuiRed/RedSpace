import { imeComposing, isImeKey } from "@redcode-ai/ui/hooks"
// 会话级动作：重命名、分享、删除。全部以服务端返回为准，失败留在菜单里说明。
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"

export function SessionMenu(props: {
  client: OpencodeClient
  directory: string
  session: Session
  onRenamed: (title: string) => void
  onDeleted: () => void
}) {
  let root!: HTMLDivElement
  let mounted = true
  onCleanup(() => (mounted = false))
  const [open, setOpen] = createSignal(false)
  const [renaming, setRenaming] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [confirmDelete, setConfirmDelete] = createSignal(false)
  const [busy, setBusy] = createSignal<"rename" | "share" | "delete" | undefined>()
  const [error, setError] = createSignal<string>()
  const [shared, setShared] = createSignal<string>()

  const [shareState, setShareState] = createSignal<boolean>()
  const isShared = () => shareState() ?? !!props.session.share

  function close() {
    setOpen(false)
    setRenaming(false)
    setConfirmDelete(false)
    setError(undefined)
    setShared(undefined)
  }

  createEffect(() => {
    if (!open()) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.contains(event.target)) close()
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside)
    })
  })

  async function rename(event: Event) {
    event.preventDefault()
    if (imeComposing(event.currentTarget)) return
    const title = draft().trim()
    if (!title || busy()) return
    setBusy("rename")
    setError(undefined)
    try {
      await props.client.session.update(
        { directory: props.directory, sessionID: props.session.id, title },
        { throwOnError: true },
      )
      props.onRenamed(title)
      setRenaming(false)
      setOpen(false)
    } catch {
      setError(t("session.rename.failed"))
    } finally {
      setBusy(undefined)
    }
  }

  async function toggleShare() {
    if (busy()) return
    setBusy("share")
    setError(undefined)
    try {
      const wasShared = isShared()
      const result = wasShared
        ? await props.client.session.unshare(
            { directory: props.directory, sessionID: props.session.id },
            { throwOnError: true },
          )
        : await props.client.session.share(
            { directory: props.directory, sessionID: props.session.id },
            { throwOnError: true },
          )
      const url = result.data?.share?.url
      setShareState(!!url)
      setShared(url)
      if (url) {
        // 复制失败不影响分享本身；链接仍在菜单里可见。
        await navigator.clipboard?.writeText(url).catch(() => undefined)
      } else {
        setOpen(false)
      }
    } catch {
      setError(isShared() ? t("session.unshare.failed") : t("session.share.failed"))
    } finally {
      setBusy(undefined)
    }
  }

  async function remove() {
    if (busy()) return
    // 破坏性操作要两次点击，第一次只换成确认文案。
    if (!confirmDelete()) {
      setConfirmDelete(true)
      return
    }
    const route = location.hash
    setBusy("delete")
    setError(undefined)
    try {
      await props.client.session.delete(
        { directory: props.directory, sessionID: props.session.id },
        { throwOnError: true },
      )
      if (mounted && route === location.hash) props.onDeleted()
    } catch {
      setError(t("session.delete.failed"))
      setConfirmDelete(false)
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <div ref={root} class="gui-v2-session-menu" data-slot="session-menu">
      <button
        type="button"
        class="gui-v2-session-menu-trigger"
        data-action="session-menu"
        aria-label={t("session.menu")}
        data-v2-tooltip={t("session.menu")}
        aria-expanded={open()}
        onClick={() => (open() ? close() : setOpen(true))}
      >
        ⋯
      </button>
      <Show when={open()}>
        <div class="gui-v2-session-menu-panel" role="menu">
          <Show
            when={renaming()}
            fallback={
              <>
                <button
                  type="button"
                  role="menuitem"
                  data-action="session-rename"
                  disabled={!!busy()}
                  onClick={() => {
                    setDraft(props.session.title ?? "")
                    setRenaming(true)
                  }}
                >
                  {t("session.rename")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="session-share"
                  disabled={!!busy()}
                  onClick={() => void toggleShare()}
                >
                  {busy() === "share"
                    ? t("session.share.busy")
                    : isShared()
                      ? t("session.unshare")
                      : t("session.share")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="session-delete"
                  data-confirm={confirmDelete() ? "" : undefined}
                  disabled={!!busy()}
                  onClick={() => void remove()}
                >
                  {busy() === "delete"
                    ? t("session.delete.busy")
                    : confirmDelete()
                      ? t("session.delete.confirm")
                      : t("session.delete")}
                </button>
              </>
            }
          >
            <form class="gui-v2-session-menu-form" onSubmit={(event) => void rename(event)}>
              <input
                type="text"
                data-slot="session-rename-input"
                aria-label={t("session.rename")}
                value={draft()}
                onInput={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !isImeKey(event)) {
                    event.preventDefault()
                    setRenaming(false)
                  }
                }}
              />
              <button type="submit" data-action="session-rename-save" disabled={!!busy() || !draft().trim()}>
                {busy() === "rename" ? t("session.rename.busy") : t("session.rename.save")}
              </button>
            </form>
          </Show>
          <Show when={shared()}>
            {(url) => (
              <p class="gui-v2-session-menu-note" data-slot="session-share-link">
                {t("session.share.copied")}
                <a href={url()} target="_blank" rel="noreferrer">
                  {url()}
                </a>
              </p>
            )}
          </Show>
          <Show when={error()}>
            {(message) => (
              <p class="gui-v2-session-menu-error" role="alert" data-slot="session-menu-error">
                {message()}
              </p>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}
