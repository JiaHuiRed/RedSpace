import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createMemo, createResource, createSignal, Show } from "solid-js"
import { setSuggestionMode, type Mode } from "./composer-next-step"
import { readModelCatalog, recentModels, recentModelsKey } from "./model-catalog"
import { settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsModelPicker } from "./workspace-settings-tiers"
import { readConfig } from "./workspace-settings-resource"
import { SettingsButton, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

type Preference = NonNullable<Config["composer_suggestions"]>
const defaults: Preference = { mode: "rules" }

export function SettingsComposer(props: { client: OpencodeClient; directory?: string; serverKey?: string }) {
  const [saved, { refetch }] = createResource(async () => {
    const data = await readConfig(props.client)
    const result = data.composer_suggestions ?? defaults
    setSuggestionMode(props.client, result.mode)
    return result
  })
  const [draft, setDraft] = createSignal<Preference>()
  const [saving, setSaving] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const stored = () => (saved.error ? undefined : saved.latest)
  const current = () => draft() ?? stored() ?? defaults
  const expanded = () => current().mode === "model"
  const [catalog] = createResource(
    () => expanded() && (props.directory ?? ""),
    (directory) => readModelCatalog(props.client, directory || undefined, undefined, "composer-suggestion"),
  )
  const choices = () => (catalog.error ? undefined : catalog.latest)
  const recent = createMemo(() => recentModels(recentModelsKey(props.serverKey)))
  const choice = createMemo(() => choices()?.models.find((item) => `${item.providerID}/${item.id}` === current().model))
  const disabled = () => saving() || saved.loading || !!saved.error
  const modes: Mode[] = ["off", "rules", "model"]

  async function commit(next: Preference) {
    if (disabled()) return
    setFailed(false)
    setSaving(true)
    try {
      // A mode toggle never implicitly enables a previously saved provider. Model mode only
      // arrives here through Save, with a selected model and explicit effort/default.
      await props.client.global.config.update({ config: { composer_suggestions: next } }, { throwOnError: true })
      const effective = await refetch()
      if (
        effective?.mode !== next.mode ||
        (next.mode === "model" &&
          (effective.model !== next.model || (effective.variant ?? "default") !== (next.variant ?? "default")))
      ) {
        setFailed(true)
      }
      setDraft(undefined)
    } catch {
      setFailed(true)
      if (next.mode !== "model") setDraft(undefined)
    } finally {
      setSaving(false)
    }
  }

  function changeMode(value: string) {
    if (disabled() || !modes.includes(value as Mode)) return
    setFailed(false)
    const previous = stored() ?? defaults
    if (value === previous.mode) return setDraft(undefined)
    const next: Preference = { ...previous, mode: value as Mode }
    setDraft(next)
    if (next.mode !== "model") void commit({ mode: next.mode })
  }

  return (
    <>
      <SettingsRow
        label={settingsCodeT("composer.title")}
        hint={
          failed()
            ? settingsCodeT("composer.saveFailed")
            : saved.error
              ? settingsCodeT("composer.readFailed")
              : undefined
        }
        item={{ "data-setting": "composer-next-step" }}
      >
        <SettingsSelect
          label={settingsCodeT("composer.title")}
          value={current().mode}
          options={modes.map((mode) => ({ value: mode, label: settingsCodeT(`composer.${mode}`) }))}
          disabled={disabled()}
          onChange={changeMode}
        />
      </SettingsRow>
      <Show when={expanded()}>
        <SettingsRow
          label={settingsCodeT("composer.model")}
          hint={
            catalog.error
              ? settingsCodeT("composer.catalogFailed")
              : !catalog.loading && !choices()?.models.length
                ? settingsCodeT("composer.empty")
                : settingsCodeT("composer.charge")
          }
          item={{ "data-setting": "composer-next-step-model" }}
        >
          <SettingsModelPicker
            align="end"
            label={settingsCodeT("composer.model")}
            item={{ "data-action": "choose-composer-model" }}
            name={choice()?.name ?? current().model ?? settingsCodeT("tiers.choose")}
            provider={choices()?.providers.find((provider) => provider.id === choice()?.providerID)?.name}
            model={choice()}
            variant={current().variant}
            catalog={choices()}
            recent={recent()}
            disabled={disabled() || !choices()?.models.length}
            onChange={(model, variant) => setDraft({ mode: "model", model, variant: variant ?? "default" })}
          />
          <SettingsButton
            action="save-composer-model"
            disabled={disabled() || !draft() || !choice()}
            tone={draft() && choice() ? "primary" : "default"}
            onClick={() => void commit(current())}
          >
            {stored()?.mode === "model" ? settingsCodeT("tools.save") : settingsCodeT("composer.enable")}
          </SettingsButton>
        </SettingsRow>
      </Show>
    </>
  )
}
