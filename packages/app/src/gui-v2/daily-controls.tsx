import { Icon } from "@redcode-ai/ui/icon"
import { For, Show } from "solid-js"
import { greetingBucket } from "@/utils/greeting"
import type { ProductMode } from "@/utils/product-mode"
import { sessionStarters } from "./session-starters"
import { guiV2Locale } from "./strings"
import { greetingFor } from "./workbench-home-data"
import { workspaceProfile } from "./workspace-settings-profile"

const zh = guiV2Locale === "zh"
const dailyGreetings = {
  zh: { morning: "早上好", noon: "中午好", afternoon: "下午好", evening: "晚上好", night: "夜深了" },
  en: { morning: "Good morning", noon: "Good afternoon", afternoon: "Good afternoon", evening: "Good evening", night: "It’s late" },
}[guiV2Locale]

export function DailyGreeting(props: { mode?: ProductMode; compact?: boolean; name?: string }) {
  const hour = new Date().getHours()
  const project = props.mode === "code"
  const greeting = project ? greetingFor(guiV2Locale, hour) : dailyGreetings[greetingBucket(hour)]
  const user = () => workspaceProfile.displayName().trim()
  return (
    <h2 class="daily-greeting" data-project={project || undefined}>
      <Show when={!props.compact} fallback={zh ? `和${props.name}聊聊` : `Chat with ${props.name}`}>
        <span>{greeting}{!project && user() && (zh ? "，" : ", ") + user()}</span>
        <svg viewBox="0 0 34 32" width="1em" height="1em" aria-hidden="true">
          <path fill="currentColor" d="M12 3C13.5 12 15 14 23 16C15 18 13.5 20 12 29C10.5 20 9 18 1 16C9 14 10.5 12 12 3ZM26 0Q26.7 6 33 7Q26.7 8 26 14Q25.3 8 19 7Q25.3 6 26 0ZM27 20Q27.6 24.5 32 25Q27.6 25.5 27 30Q26.4 25.5 22 25Q26.4 24.5 27 20Z" />
        </svg>
      </Show>
    </h2>
  )
}

export function DailyStarters(props: { mode?: "code" | "chat"; onPick: (text: string) => void }) {
  const starters = () => sessionStarters[guiV2Locale][props.mode ?? "chat"].filter((item) => "icon" in item)
  return (
    <div class="daily-starters">
      <For each={starters()}>
        {(item) => (
          <button type="button" data-action="seed-session-starter" onClick={() => props.onPick(item.prompt)}>
            <Icon name={item.icon} size="small" />{item.label}
          </button>
        )}
      </For>
    </div>
  )
}
