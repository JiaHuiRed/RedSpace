import { cacheBuckets, cacheHitPercent } from "@redcode-ai/core/util/cache-rate"
import { stepSpeed } from "@redcode-ai/core/util/step-speed"
import type { Message, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Show, createMemo } from "solid-js"
import { modelWithEffort } from "@/utils/model-picker"
import { createModelLabels } from "./model-catalog"
import { readerText } from "./reader-insights.strings"
import { guiV2Locale, t } from "./strings"

const numbers = new Intl.NumberFormat(guiV2Locale)

/** Use the recorded step, not today's picker or a percentage for the entire loaded window. */
export function TurnUsage(props: { message: Message; client: OpencodeClient; directory?: string; compact?: boolean; elapsed?: string }) {
  const assistant = () => (props.message.role === "assistant" && props.message.modelID ? props.message : undefined)
  return (
    <Show when={assistant()}>
      {(message) => {
        const labels = createModelLabels(
          props.client,
          props.directory,
          () => message().providerID,
          () => message().modelID,
        )
        const model = () => modelWithEffort(labels()?.model || message().modelID, message().variant)
        const buckets = () => cacheBuckets(message().tokens)
        const rate = () => cacheHitPercent(buckets(), 2)
        const speed = createMemo(() => stepSpeed(message())?.stepRate)
        const throughput = () => (
          <Show when={speed() !== undefined}>
            <span data-slot="turn-step-rate">{!props.compact && " · "}{readerText("context.stepRate")}: {speed()} tok/s</span>
          </Show>
        )
        return (
          <details class="session-reader-usage" data-slot="turn-usage">
            <summary>
              <Show when={!props.compact} fallback={t("compose.details")}>
                {model()}
                <Show when={rate() !== undefined}><span> · {t("reader.cache")}: {rate()}%</span></Show>
                {throughput()}
              </Show>
            </summary>
            <div>
              <Show when={props.compact}>
                <span data-slot="message-elapsed">{props.elapsed}</span>
                <span>{model()}</span>
                <Show when={rate() !== undefined}><span>{t("reader.cache")} {rate()}%</span></Show>
                {throughput()}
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
