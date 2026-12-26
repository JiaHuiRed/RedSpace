import { cacheBuckets, cacheHitPercent } from "@redcode-ai/core/util/cache-rate"
import type { Message, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Show } from "solid-js"
import { createModelDisplayName } from "./model-catalog"
import { guiV2Locale, t } from "./strings"

const numbers = new Intl.NumberFormat(guiV2Locale)

/** Use the recorded step, not today's picker or a percentage for the entire loaded window. */
export function TurnUsage(props: { message: Message; client: OpencodeClient; directory?: string; compact?: boolean; elapsed?: string }) {
  const assistant = () => (props.message.role === "assistant" && props.message.modelID ? props.message : undefined)
  return (
    <Show when={assistant()}>
      {(message) => {
        const displayName = createModelDisplayName(
          props.client,
          props.directory,
          () => message().providerID,
          () => message().modelID,
        )
        const buckets = () => cacheBuckets(message().tokens)
        const rate = () => cacheHitPercent(buckets(), 2)
        return (
          <details class="session-reader-usage" data-slot="turn-usage">
            <summary>
              <Show when={!props.compact} fallback={t("compose.details")}>
                {displayName() ?? message().modelID}
                {message().variant && message().variant !== "default" ? ` · ${message().variant}` : ""}
                <Show when={rate() !== undefined}> · {t("reader.cache")}: {rate()}%</Show>
              </Show>
            </summary>
            <div>
              <Show when={props.compact}>
                <span data-slot="message-elapsed">{props.elapsed}</span>
                <span>{displayName() ?? message().modelID} {message().variant}</span>
                <Show when={rate() !== undefined}><span>{t("reader.cache")} {rate()}%</span></Show>
              </Show>
              <span>
                {message().providerID} / {message().modelID}
              </span>
              <Show when={rate() !== undefined} fallback={<span>{t("reader.cacheNone")}</span>}>
                <span>
                  {t("reader.cacheRead")}: {numbers.format(buckets().read)}
                </span>
                <span>
                  {t("reader.cacheMiss")}: {numbers.format(buckets().miss)}
                </span>
                <span>
                  {t("reader.cacheWrite")}: {numbers.format(buckets().write)}
                </span>
              </Show>
            </div>
          </details>
        )
      }}
    </Show>
  )
}
