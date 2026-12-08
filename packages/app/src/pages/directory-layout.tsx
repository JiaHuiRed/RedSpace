import { DataProvider } from "@redcode-ai/ui/context"
import { showToast } from "@redcode-ai/ui/toast"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { useLocation, useNavigate, useParams, useResolvedPath } from "@solidjs/router"
import { createEffect, createMemo, createResource, type ParentProps, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { LocalProvider } from "@/context/local"
import { SDKProvider, useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useSettings } from "@/context/settings"
import { decodeDirectory } from "@/utils/project-dir"
import { stripWebV1Base } from "@/utils/web-paths"

function DirectoryRouteData(props: ParentProps<{ directory: string }>) {
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const sync = useSync()
  const slug = createMemo(() => base64Encode(props.directory))

  createEffect(() => {
    const next = sync.data.path.directory
    if (!next || next === props.directory) return
    const path = stripWebV1Base(location.pathname).slice(slug().length + 1)
    navigate(`/${base64Encode(next)}${path}${location.search}${location.hash}`, { replace: true })
  })

  createResource(
    () => params.id,
    (id) => sync.session.sync(id),
  )

  return <DirectoryDataProvider directory={props.directory}>{props.children}</DirectoryDataProvider>
}

export function DirectoryDataProvider(props: ParentProps<{ directory: string }>) {
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const settings = useSettings()
  const slug = () => base64Encode(props.directory)
  const root = useResolvedPath(() => "/")

  return (
    <DataProvider
      data={sync.data}
      directory={props.directory}
      ttsConfig={{
        apiKey: settings.tts.apiKey(),
        voice: settings.tts.voice(),
        enabled: settings.tts.enabled(),
      }}
      onNavigateToSession={(sessionID: string) => navigate(`/${slug()}/session/${sessionID}`)}
      onSessionHref={(sessionID: string) => `${(root() ?? "").replace(/\/$/, "")}/${slug()}/session/${sessionID}`}
      loadToolAttachment={async ({ signal, index, ...request }) => {
        const result = await sdk.client.session.toolAttachment(
          { ...request, index: String(index) },
          { signal, parseAs: "blob" },
        )
        return result.data instanceof Blob ? result.data : undefined
      }}
    >
      <LocalProvider>{props.children}</LocalProvider>
    </DataProvider>
  )
}

export default function Layout(props: ParentProps) {
  const params = useParams()
  const language = useLanguage()
  const navigate = useNavigate()
  let invalid = ""

  const resolved = createMemo(() => {
    if (!params.dir) return ""
    return decodeDirectory(params.dir) ?? ""
  })

  createEffect(() => {
    const dir = params.dir
    if (!dir) return
    if (resolved()) {
      invalid = ""
      return
    }
    if (invalid === dir) return
    invalid = dir
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: language.t("directory.error.invalidUrl"),
    })
    navigate("/", { replace: true })
  })

  return (
    <Show when={resolved()} keyed>
      {(resolved) => (
        <SDKProvider directory={resolved}>
          <DirectoryRouteData directory={resolved}>{props.children}</DirectoryRouteData>
        </SDKProvider>
      )}
    </Show>
  )
}
