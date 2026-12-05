import { createMemo, type Component } from "solid-js"
import { type ModelKey, useModels } from "@/context/models"
import { useLanguage } from "@/context/language"
import { ModelEffortPickerView, type ModelEffortPickerLabels, type PickerModel } from "./model-effort-picker-view"

type PickerProvider = { id: string; name: string; source?: string }

interface ModelEffortPickerProps {
  /** 弹层开合。打开那一刻浏览态重置为当前模型的供应商（或第一个可用供应商）。 */
  open: () => boolean
  providers: () => PickerProvider[]
  catalog: Pick<ReturnType<typeof useModels>, "list" | "visible">
  currentModel: () => ModelKey | undefined
  onModelSelect: (model: ModelKey) => void
  /** 默认模型行（仅 Chat 首页），提交 undefined 表示回到服务端默认；不给就不渲染。 */
  onReset?: () => void
  onManage: () => void
  /** 连接新供应商的入口；不给就不渲染该行（Chat 首页走设置弹窗时传打开设置）。 */
  onConnect?: () => void
  effort: {
    steps: readonly string[]
    current: () => string | undefined
    onChange: (value: string) => void
    unselectedLabel: string
    /** 档位显示名转换，缺省原值。 */
    label?: (value: string) => string
  }
  /** 思考强度的循环快捷键提示（如 ⇧Ctrl+D），缺省不显示 kbd。 */
  keybindHint?: () => string | undefined
}

/**
 * 261121 Red 统一模型选择弹层内容的 V1 适配层：数据来自 useModels / providers，
 * 文案走 useLanguage。展示本体在 model-effort-picker-view.tsx，V2 用同一份实现，
 * 但不经过这里，避免把这两个全局上下文装进 V2 入口。
 */
export const ModelEffortPicker: Component<ModelEffortPickerProps> = (props) => {
  const language = useLanguage()
  const models = useModels()

  const visibleModels = createMemo<PickerModel[]>(() =>
    props.catalog
      .list()
      .filter((model) => props.catalog.visible({ providerID: model.provider.id, modelID: model.id }))
      .map((model) => ({
        providerID: model.provider.id,
        id: model.id,
        name: model.name,
        cost: model.cost,
        latest: model.latest,
      })),
  )

  const labels = (): ModelEffortPickerLabels => ({
    recommended: language.t("dialog.provider.tag.recommended"),
    custom: language.t("settings.providers.tag.custom"),
    recent: language.t("dialog.model.recent"),
    allProviders: language.t("dialog.provider.group.all"),
    manage: language.t("dialog.model.manage"),
    connect: language.t("command.provider.connect"),
    selectTitle: language.t("dialog.model.select.title"),
    models: language.t("dialog.model.section.models"),
    empty: language.t("dialog.model.empty"),
    defaultModel: language.t("chat.composer.model.auto"),
    effort: language.t("prompt.effort.label"),
    variantTitle: language.t("settings.agents.variant.title"),
    free: language.t("model.tag.free"),
    latest: language.t("model.tag.latest"),
  })

  return (
    <ModelEffortPickerView
      open={props.open}
      providers={props.providers}
      models={visibleModels}
      recent={() => models.recent.history()}
      currentModel={props.currentModel}
      onModelSelect={props.onModelSelect}
      onReset={props.onReset}
      onManage={props.onManage}
      onConnect={props.onConnect}
      effort={props.effort}
      keybindHint={props.keybindHint}
      labels={labels}
    />
  )
}
