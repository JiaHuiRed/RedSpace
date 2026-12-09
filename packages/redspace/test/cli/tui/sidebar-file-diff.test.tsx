/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender, type JSX } from "@opentui/solid"
import type { TuiPluginApi, TuiPluginMeta, TuiSlotPlugin } from "@redcode-ai/plugin/tui"
import { applyPatch, createTwoFilesPatch } from "diff"
import { createSignal, Show } from "solid-js"
import sidebarFiles from "../../../src/cli/cmd/tui/feature-plugins/sidebar/files"
import { compactDiffLines } from "../../../src/cli/cmd/tui/util/compact-diff"
import { createTuiPluginApi } from "../../fixture/tui-plugin"

const file = "src/ui/workspace.tsx"
const beforeLines = [
  'import { createMemo, For, Show } from "solid-js"',
  "",
  "type Workspace = { id: string; name: string }",
  ...Array.from({ length: 92 }, (_, i) => `// unchanged file context ${i + 4}`),
  "export function WorkspaceSwitcher(props: { workspaces: Workspace[] }) {",
  "  const rows = createMemo(() => props.workspaces)",
  "  return (",
  "    <box gap={1}>",
  "      <For each={rows()}>{(row) => <text>{row.name}</text>}</For>",
  "    </box>",
  "  )",
  "}",
]
const before = beforeLines.join("\n") + "\n"
const afterLines = beforeLines.toSpliced(
  96,
  1,
  "  const rows = createMemo(() => props.workspaces.slice(0, 5))",
  "  const hasMore = createMemo(() => props.workspaces.length > 5)",
)
afterLines.splice(101, 0, "      <Show when={hasMore()}><text>查看更多</text></Show>")
const after = afterLines.join("\n") + "\n"
const patch = createTwoFilesPatch(file, file, before, after, "", "", { context: Number.MAX_SAFE_INTEGER })

test("compact diff removes long unchanged stretches without shifting the actual edit ranges", () => {
  const prior = Array.from({ length: 120 }, (_, i) => `unchanged-${i + 1}`).join("\n")
  const next = prior
    .replace("unchanged-30\n", "first-edit\ninserted\n")
    .replace("unchanged-80\n", "")
    .replace("unchanged-120", "last-edit")
  const raw = createTwoFilesPatch(file, file, prior, next, "", "", { context: Number.MAX_SAFE_INTEGER })
  const compact = compactDiffLines(raw)!
  expect(compact.filter((line) => line.startsWith("@@"))).toEqual([
    "@@ -27,7 +27,8 @@",
    "@@ -77,7 +78,6 @@",
    "@@ -117,4 +117,4 @@",
  ])
  expect(compact).not.toContain(" unchanged-1")
  expect(compact).not.toContain(" unchanged-60")
  expect(compact).toContain("\\ No newline at end of file")
  expect(applyPatch(prior, compact.join("\n") + "\n")).toBe(next)
})

test("compact diff handles empty sides and falls back on metadata-only patches", () => {
  expect(compactDiffLines(createTwoFilesPatch(file, file, "", "new\n"))).toEqual(["@@ -0,0 +1,1 @@", "+new"])
  expect(compactDiffLines(createTwoFilesPatch(file, file, "old\n", ""))).toEqual(["@@ -1,1 +0,0 @@", "-old"])
  expect(compactDiffLines("diff --git a/a b/a\nBinary files a/a and b/a differ\n")).toBeUndefined()
})

test("clicking a Files entry opens directly on its changes; full context is a toggle", async () => {
  const entry = { file, additions: 3, deletions: 1, status: "modified" as const }
  function Harness() {
    const [dialog, setDialog] = createSignal<(() => JSX.Element) | undefined>()
    const [size, setSize] = createSignal<string>()
    const base = createTuiPluginApi({
      client: { session: { diff: async () => ({ data: [{ ...entry, patch }] }) } } as unknown as TuiPluginApi["client"],
      state: { session: { diff: () => [entry] } },
    })
    let view: JSX.Element
    const api = {
      ...base,
      slots: {
        register: ((input: TuiSlotPlugin) => {
          view = input.slots.sidebar_content?.({ theme: base.theme }, { session_id: "session-1" })
          return "test-files"
        }) as TuiPluginApi["slots"]["register"],
      },
      ui: {
        ...base.ui,
        dialog: {
          ...base.ui.dialog,
          replace: (render) => setDialog(() => render),
          setSize,
          clear: () => setDialog(undefined),
        },
      },
    } satisfies TuiPluginApi
    void sidebarFiles.tui(api, undefined, pluginMeta)
    return (
      <box flexDirection="column" alignItems={dialog() ? "center" : "flex-start"} paddingTop={1}>
        <Show when={dialog()} fallback={<box width={40}>{view!}</box>}>
          {(render) => (
            <box width={size() === "xlarge" ? 108 : 60} paddingTop={1} paddingBottom={1} border>
              {render()()}
            </box>
          )}
        </Show>
      </box>
    )
  }

  const app = await testRender(() => <Harness />, { width: 116, height: 27 })
  const find = (frame: string, label: string) => {
    const row = frame.split("\n").findIndex((line) => line.includes(label))
    return { x: frame.split("\n")[row].indexOf(label), y: row }
  }
  const capture = async (mode: string) => {
    const prefix = process.env.REDSPACE_DIFF_PREVIEW
    if (prefix) await Bun.write(`${prefix}-${mode}.json`, JSON.stringify(app.captureSpans()))
  }
  try {
    const sidebar = await app.waitForFrame((frame) => frame.includes(file))
    const row = find(sidebar, file)
    await app.mockMouse.click(row.x + 2, row.y)
    const compact = await app.waitForFrame((frame) => frame.includes("props.workspaces.slice(0, 5)"))
    expect(compact).toContain("查看更多")
    expect(compact).not.toContain("unchanged file context 4")
    await capture("compact")

    const fullButton = find(compact, "[ 查看全文 ]")
    await app.mockMouse.click(fullButton.x + 1, fullButton.y)
    const full = await app.waitForFrame((frame) => frame.includes("unchanged file context 4"))
    expect(full).toContain("[ 只看改动 ]")
    expect(full).not.toContain("props.workspaces.slice(0, 5)")
    await capture("full")

    app.mockInput.pressTab()
    await app.waitForFrame((frame) => frame.includes("props.workspaces.slice(0, 5)"))
  } finally {
    app.renderer.destroy()
  }
})

const pluginMeta = {
  id: "sidebar-files",
  source: "internal",
  spec: "sidebar-files",
  target: "sidebar-files",
  first_time: 0,
  last_time: 0,
  time_changed: 0,
  load_count: 1,
  fingerprint: "test",
  state: "same",
} satisfies TuiPluginMeta
