import { Icon } from "@redcode-ai/ui/icon"
import { isSessionChangeNotFound } from "@/context/session-changes"
import { useReaderActions } from "./reader-actions"
import { imeComposing, isImeKey } from "@redcode-ai/ui/hooks"
// 会话级动作：重命名、分享、删除。全部以服务端返回为准，失败留在菜单里说明。
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"

export function SessionMenu(props: {
  client: OpencodeClient
  directory: string
  serverUrl?: string
  quickRename?: boolean
  session: Session
  onRenamed: (title: string) => void
  onDeleted: () => void
}) {
  const reader = useReaderActions()
  const service = () => {
    try {
      return props.serverUrl ? new URL(props.serverUrl).host : undefined
    } catch {
      return undefined
    }
  }
  const [confirmShare, setConfirmShare] = createSignal(false)
  const [copyState, setCopyState] = createSignal<"copied" | "failed">()
  let trigger!: HTMLButtonElement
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
    setConfirmShare(false)
    setCopyState(undefined)
  }

  createEffect(() => {
    if (!open()) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.contains(event.target)) close()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeKey(event) || event.defaultPrevented) return
      event.preventDefault()
      close()
      trigger.focus({ preventScroll: true })
    }
    document.addEventListener("keydown", escape)
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside)
      document.removeEventListener("keydown", escape)
    })
  })

  function editTitle() {
    if (busy()) return
    setConfirmShare(false)
    setConfirmDelete(false)
    setError(undefined)
    setDraft(props.session.title ?? "")
    setOpen(true)
    setRenaming(true)
    queueMicrotask(() => {
      const input = root?.querySelector<HTMLInputElement>("[data-slot=session-rename-input]")
      if (!input?.isConnected) return
      input.focus()
      input.select()
    })
  }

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

  async function copyLink(url: string) {
    setCopyState(undefined)
    try {
      await navigator.clipboard.writeText(url)
      setCopyState("copied")
    } catch {
      setCopyState("failed")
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
      if (!wasShared && !url) throw new Error("Missing share URL")
      setConfirmShare(false)
      setShareState(!!url)
      setShared(url)
      if (!url) return close()
      if (open()) await copyLink(url)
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
    const client = props.client
    const target = { directory: props.directory, sessionID: props.session.id }
    const current = () => mounted && route === location.hash && props.client === client &&
      target.sessionID === props.session.id && target.directory === props.directory
    setBusy("delete")
    setError(undefined)
    try {
      await client.session.delete(target, { throwOnError: true })
      if (current()) props.onDeleted()
    } catch {
      // The connection can drop after commit. Reconcile the original id once,
      // never repeat the destructive operation or redirect another reader.
      if (!current()) return
      try {
        await client.session.get(target, { throwOnError: true, signal: AbortSignal.timeout(5000) })
      } catch (failure) {
        if (current() && isSessionChangeNotFound(failure)) return props.onDeleted()
      }
      if (!current()) return
      setError(t("session.delete.failed"))
      setConfirmDelete(false)
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <div ref={root} class="gui-v2-session-menu" data-slot="session-menu">
      <Show when={props.quickRename}>
        <button type="button" class="gui-v2-session-menu-trigger" data-action="rename-current" disabled={!!busy()}
          onFocus={() => { if (open()) close() }}
          aria-label={t("session.rename")} data-v2-tooltip={t("session.rename") + " · F2"} onClick={editTitle}>
          <Icon name="edit" size="small" />
        </button>
      </Show>
      <button
        type="button"
        ref={trigger}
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
                  onClick={editTitle}
                >
                  {t("session.rename")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="session-share"
                  disabled={!!busy()}
                  onClick={() => {
                    setConfirmDelete(false)
                    if (isShared()) void toggleShare()
                    else setConfirmShare(true)
                  }}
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
                  onBlur={() => setConfirmDelete(false)}
                  onKeyDown={(event) => {
                    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault()
                  }}
                  onClick={(event) => {
                    if (event.detail > 1) return
                    setConfirmShare(false)
                    void remove()
                  }}
                >
                  {busy() === "delete"
                    ? t("session.delete.busy")
                    : confirmDelete()
                      ? t("session.delete.confirm")
                      : t("session.delete")}
                </button>
                <Show when={reader?.current()?.sessionID === props.session.id}>
                  <button type="button" role="menuitem" data-action="session-find" onClick={() => {
                    close()
                    reader?.current()?.find()
                  }}>{t("compose.find")}</button>
                </Show>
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
                    close()
                    trigger.focus({ preventScroll: true })
                  }
                }}
              />
              <button type="submit" data-action="session-rename-save" disabled={!!busy() || !draft().trim()}>
                {busy() === "rename" ? t("session.rename.busy") : t("session.rename.save")}
              </button>
            </form>
          </Show>
          <Show when={confirmShare() && !isShared()}>
            <div class="gui-v2-session-menu-note" data-slot="share-confirm">
              <strong>{props.session.title}</strong>
              <Show when={service()}>{(host) => <div>{host()}</div>}</Show>
              <p>{t("compose.shareInfo")} {t("compose.linkScope")}</p>
              <button type="button" data-action="confirm-share" disabled={!!busy()} onClick={() => void toggleShare()}>
                {t("compose.confirmShare")}
              </button>
              <button type="button" disabled={!!busy()} onClick={() => setConfirmShare(false)}>{t("compose.cancel")}</button>
            </div>
          </Show>
          <Show when={isShared() && (shared() || props.session.share?.url)}>
            {(url) => (
              <div class="gui-v2-session-menu-note" data-slot="session-share-link">
                <span role="status">{t(copyState() === "copied" ? "session.share.copied" :
                  copyState() === "failed" ? "compose.shareFailed" : "compose.created")}</span>
                <a href={url()} target="_blank" rel="noreferrer">{url()}</a>
                <button type="button" data-action="copy-share" onClick={() => void copyLink(url())}>{t("compose.copyLink")}</button>
              </div>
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
