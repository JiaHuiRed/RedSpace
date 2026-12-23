import { getColors } from "@redcode-ai/ui/theme/resolve"
import { useTheme } from "@redcode-ai/ui/theme/context"
import type { DesktopTheme } from "@redcode-ai/ui/theme/types"
import { v2NeutralVars } from "@redcode-ai/ui/theme/v2-neutrals"
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { t } from "./strings"

const featured = ["oc-2", "redcode", "cream", "eye-green", "deep-blue", "yuqi"]

function sample(theme: DesktopTheme | undefined, mode: "dark" | "light") {
  if (!theme) return undefined
  const colors = getColors(theme[mode])
  return {
    ...v2NeutralVars(colors.neutral, true),
    "--settings-sample-accent": getColors(theme.light).accent,
    "--settings-sample-interactive": colors.interactive,
  }
}

function WorkbenchSample() {
  return (
    <svg viewBox="0 0 184 104" fill="none" aria-hidden="true">
      <rect width="44" height="104" fill="var(--v2-background-bg-layer-02)" />
      <path d="M44 0v104M44 14h140" stroke="var(--v2-border-border-base)" />
      <circle cx="11" cy="11" r="5" fill="var(--settings-sample-accent)" />
      <rect x="4" y="24" width="36" height="13" rx="4" fill="var(--settings-sample-accent)" opacity=".22" />
      <g stroke-linecap="round" stroke-width="3">
        <path d="M21 11h14M53 7h24" stroke="var(--v2-text-text-base)" />
        <path d="M10 30.5h1m6 0h16" stroke="var(--settings-sample-interactive)" />
        <path d="M10 44h1m6 0h13M10 57h1m6 0h18M10 70h1m6 0h13" stroke="var(--v2-text-text-muted)" opacity=".6" />
      </g>
      <circle cx="170" cy="30" r="6" fill="var(--settings-sample-accent)" />
      <rect
        x="92"
        y="21"
        width="67"
        height="18"
        rx="6"
        fill="var(--v2-user-bubble)"
        stroke="var(--v2-user-bubble-border)"
      />
      <circle cx="58" cy="53" r="6" fill="var(--settings-sample-interactive)" />
      <g stroke="var(--v2-text-text-base)" stroke-width="2.5" stroke-linecap="round">
        <path d="M101 28h48m-48 5h29" opacity=".67" />
        <path d="M70 50h36" />
        <path d="M70 57h81m-81 6h67m-67 6h44" opacity=".58" />
      </g>
      <rect
        x="52"
        y="79"
        width="124"
        height="19"
        rx="6"
        fill="var(--v2-background-bg-layer-01)"
        stroke="var(--v2-border-border-strong)"
      />
      <path d="M59 88.5h6m-3-3v6m8-3h25" stroke="var(--v2-text-text-faint)" stroke-width="1.6" stroke-linecap="round" />
      <circle cx="166" cy="88.5" r="6" fill="var(--settings-sample-interactive)" />
      <path
        d="M166 91v-5m-2 2 2-2 2 2"
        stroke="var(--v2-background-bg-base)"
        stroke-width="1.4"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  )
}

export function WorkspaceThemeGallery(props: { label: string; hint: string }) {
  const theme = useTheme()
  const [expanded, setExpanded] = createSignal(false)
  const all = createMemo(() => {
    const ids = theme.ids()
    return [...new Set([...featured.filter((id) => ids.includes(id)), ...ids])]
  })
  const visible = createMemo(() =>
    expanded() ? all() : all().filter((id, index) => index < featured.length || id === theme.themeId()),
  )
  // Only request theme chunks for visible cards. Loading samples must not
  // preview or commit a theme on the application root.
  const [samples] = createResource(
    () => visible().join("|"),
    async (ids) =>
      Object.fromEntries(
        await Promise.all(
          ids.split("|").map(async (id) => [id, await theme.loadTheme(id).catch(() => undefined)] as const),
        ),
      ),
  )
  const palettes = createMemo(() =>
    Object.fromEntries(visible().map((id) => [id, sample(samples()?.[id], theme.mode())])),
  )
  return (
    <section class="gui-v2-theme-gallery" data-settings-search-title={props.label} aria-label={props.label}>
      <p class="gui-v2-settings-note">{props.hint}</p>
      <div class="gui-v2-theme-grid" role="group" aria-label={props.label}>
        <For each={visible()}>
          {(id) => (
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
                data-color-scheme={theme.colorScheme() === "system" ? theme.mode() : theme.colorScheme()}
                style={palettes()[id]}
              >
                <WorkbenchSample />
              </span>
              <span class="gui-v2-theme-name">
                {theme.name(id)}
                <Show when={theme.themeId() === id}>
                  <span class="gui-v2-theme-selected" aria-hidden="true">
                    ✓
                  </span>
                </Show>
              </span>
            </button>
          )}
        </For>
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
