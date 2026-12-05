import { cacheHitPercent } from "@redcode-ai/core/util/cache-rate"
import type { Message } from "@redcode-ai/sdk/v2/client"
import { Show } from "solid-js"
import { guiV2Locale, t } from "./strings"

const numbers = new Intl.NumberFormat(guiV2Locale)

/** Use the recorded step, not today's picker or a percentage for the entire loaded window. */
export function TurnUsage(props: { message: Message }) {
  const assistant = () => (props.message.role === "assistant" && props.message.modelID ? props.message : undefined)
  return (
    <Show when={assistant()}>
      {(message) => {
        const cache = () => message().tokens?.cache
        const buckets = () => ({
          read: cache()?.read ?? 0,
          miss: cache()?.miss ?? message().tokens?.input ?? 0,
          write: cache()?.write ?? 0,
        })
        const rate = () => {
          const b = buckets()
          // The message projection normalizes missing provider counters to zero.
          // Don't turn an unreported cache field into a claim of 0% hits.
          return b.read || b.write || cache()?.miss ? cacheHitPercent(b, 2) : undefined
        }
        return (
          <details class="session-reader-usage" data-slot="turn-usage">
            <summary>
              {message().modelID}
              {message().variant && message().variant !== "default" ? ` · ${message().variant}` : ""}
              <Show when={rate() !== undefined}>
                {" "}
                · {t("reader.cache")}: {rate()}%
              </Show>
            </summary>
            <div>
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
