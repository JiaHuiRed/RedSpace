import { useDialog } from "@redcode-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useSessionLayout } from "@/context/session-layout"
import { pathKey } from "@/utils/path-key"
import { FlightRecorderSection } from "@/components/flight-recorder/flight-recorder-ui"

export * from "@/components/flight-recorder/flight-recorder-ui"

export function SessionFlightRecorderSection() {
  const sdk = useSDK()
  const layout = useLayout()
  const dialog = useDialog()
  const language = useLanguage()
  const { params } = useSessionLayout()
  // FR-04：全局入口按当前实例目录找到所属项目根，查询作用域就是「当前服务器 + 当前项目」，
  // 不会因为点在子工作区里就假装成跨项目/跨服务器。
  const openGlobal = () => {
    const directory = sdk.directory
    const project = layout.projects
      .list()
      .find(
        (item) =>
          pathKey(item.worktree) === pathKey(directory) ||
          item.sandboxes?.some((sandbox) => pathKey(sandbox) === pathKey(directory)),
      )
    void import("@/components/dialog-flight-recorder").then((module) => {
      dialog.show(() => <module.DialogFlightRecorder directory={project?.worktree ?? directory} />)
    })
  }
  return (
    <FlightRecorderSection
      sessionID={() => params.id}
      onOpenGlobal={openGlobal}
      loadPage={async ({ sessionID, source, before, limit }) => {
        const response = await sdk.client.session.flightRecorder(
          { sessionID, source, before, limit },
          { throwOnError: true },
        )
        if (!response.data) throw new Error("empty flight recorder response")
        return response.data
      }}
      t={(key, values) => language.t(key as Parameters<typeof language.t>[0], values)}
      locale={() => language.intl()}
    />
  )
}
