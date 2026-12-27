import { createMemo, createSignal } from "solid-js"
import { useLocal } from "@tui/context/local"
import { useSync } from "@tui/context/sync"
import { map, pipe, flatMap, entries, filter, sortBy, take } from "remeda"
import { DialogSelect } from "@tui/ui/dialog-select"
import { useDialog } from "@tui/ui/dialog"
import { createDialogProviderOptions, DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"

export function DialogModel(props: { providerID?: string }) {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const [query, setQuery] = createSignal("")

  const connected = useConnected()
  const providers = createDialogProviderOptions()

  const options = createMemo(() => {
    const needle = query().trim()
    const showSections = connected() && !props.providerID && !needle
    const favorites = connected() ? local.model.favorite() : []
    const pinned = showSections ? [...favorites, ...local.model.recent()] : favorites

    const providerOptions = pipe(
      sync.data.provider,
      sortBy(
        (provider) => provider.id !== "opencode",
        (provider) => provider.name,
      ),
      flatMap((provider) =>
        pipe(
          provider.models,
          entries(),
          filter(
            ([, info]) => info.status !== "deprecated" && (!props.providerID || info.providerID === props.providerID),
          ),
          map(([modelID, info]) => {
            const index = pinned.findIndex((item) => item.providerID === provider.id && item.modelID === modelID)
            const favorite = index >= 0 && index < favorites.length
            const section = showSections && index >= 0 && (favorite ? "收藏" : "最近")
            return {
              value: { providerID: provider.id, modelID },
              title: info.name ?? modelID,
              description: section ? provider.name : favorite ? "(收藏)" : undefined,
              category: section || (connected() ? provider.name : undefined),
              rank: section ? index : Infinity,
              disabled: provider.id === "redcode" && modelID.includes("-nano"),
              footer: info.cost?.input === 0 && provider.id === "redcode" ? "Free" : undefined,
              onSelect: () => onSelect(provider.id, modelID),
            }
          }),
          sortBy(
            (x) => x.footer !== "Free",
            (x) => x.title,
          ),
        ),
      ),
    )

    const popularProviders = !connected()
      ? pipe(
          providers(),
          map((option) => ({
            ...option,
            category: "Popular providers",
          })),
          take(6),
        )
      : []

    if (needle) {
      return [
        ...fuzzysort.go(needle, providerOptions, { keys: ["title", "category"] }).map((x) => x.obj),
        ...fuzzysort.go(needle, popularProviders, { keys: ["title"] }).map((x) => x.obj),
      ]
    }

    if (showSections && pinned.length) return sortBy(providerOptions, (x) => x.rank)
    return [...providerOptions, ...popularProviders]
  })

  const title = createMemo(() => {
    const provider = props.providerID && sync.data.provider.find((x) => x.id === props.providerID)
    return provider ? provider.name : "选择模型"
  })

  function onSelect(providerID: string, modelID: string) {
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.selected()
    if (cur === "default" || (cur && list.includes(cur))) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: connected() ? "连接 Provider" : "查看所有 Provider",
          onTrigger() {
            dialog.replace(() => <DialogProvider />)
          },
        },
        {
          command: "model.dialog.favorite",
          title: "收藏",
          disabled: !connected(),
          onTrigger: (option) => {
            local.model.toggle收藏(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title={title()}
      current={local.model.current()}
    />
  )
}
