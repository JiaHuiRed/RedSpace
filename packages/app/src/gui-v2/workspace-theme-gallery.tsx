import { getColors } from "@redcode-ai/ui/theme/resolve"
import { useTheme } from "@redcode-ai/ui/theme/context"
import type { DesktopTheme } from "@redcode-ai/ui/theme/types"
import { v2NeutralsToCss } from "@redcode-ai/ui/theme/v2-neutrals"
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { t } from "./strings"

const featured = ["oc-2", "redcode", "cream", "eye-green", "deep-blue", "yuqi"]

function sample(theme: DesktopTheme | undefined, mode: "dark" | "light") {
  if (!theme) return undefined
  const colors = getColors(theme[mode])
  return {
    ...Object.fromEntries(
      [...v2NeutralsToCss(colors.neutral).matchAll(/(--v2-grey-\d+):\s*(#[\da-f]{6})/gi)]
        .map(([, key, color]) => [key!, color!]),
    ),
    "--settings-sample-accent": colors.interactive,
  }
}

export function WorkspaceThemeGallery(props: { label: string; hint: string }) {
  const theme = useTheme()
  const [expanded, setExpanded] = createSignal(false)
  const all = createMemo(() => {
    const ids = theme.ids()
    return [...new Set([...featured.filter((id) => ids.includes(id)), ...ids])]
  })
  const visible = createMemo(() => expanded()
    ? all()
    : all().filter((id, index) => index < featured.length || id === theme.themeId()),
  )
  // Only request theme chunks for visible cards. Loading samples must not
  // preview or commit a theme on the application root.
  const [samples] = createResource(
    () => visible().join("|"),
    async (ids) => Object.fromEntries(await Promise.all(ids.split("|").map(async (id) => [
      id,
      await theme.loadTheme(id).catch(() => undefined),
    ] as const))),
  )
  const palettes = createMemo(() =>
    Object.fromEntries(visible().map((id) => [id, sample(samples()?.[id], theme.mode())])),
  )
  return (
    <section class="gui-v2-theme-gallery" data-settings-search-title={props.label} aria-label={props.label}>
      <p class="gui-v2-settings-note">{props.hint}</p>
      <div class="gui-v2-theme-grid" role="group" aria-label={props.label}>
        <For each={visible()}>{(id) => (
          <button
            type="button"
            class="gui-v2-theme-card"
            data-theme-choice={id}
            aria-pressed={theme.themeId() === id}
            onClick={() => theme.setTheme(id)}
          >
            <span
              class="gui-v2-theme-sample"
              aria-hidden="true"
              data-color-scheme={theme.mode()}
              style={palettes()[id]}
            >
              <i /><b /><em />
            </span>
            <span class="gui-v2-theme-name">
              {theme.name(id)}
              <Show when={theme.themeId() === id}>
                <span class="gui-v2-theme-selected" aria-hidden="true">✓</span>
              </Show>
            </span>
          </button>
        )}</For>
      </div>
      <Show when={all().length > featured.length}>
        <button
          type="button"
          class="gui-v2-settings-link"
          data-action="toggle-all-themes"
          aria-expanded={expanded()}
          onClick={() => setExpanded((value) => !value)}
        >
          {t(expanded() ? "settings.theme.fewer" : "settings.theme.all")}
        </button>
      </Show>
    </section>
  )
}
