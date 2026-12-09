import { createSignal, For, Show } from "solid-js"
import { guiV2Locale } from "./strings"
import { directRerun, type TurnCheck, type VerificationFailure } from "./turn-verification"
import "./turn-verification.css"

const copy = {
  en: {
    heading: "Verification this turn",
    evidence: "Tool output",
    prepare: "Prepare rerun",
    busy: "Finish the current draft or run before preparing a rerun.",
    more: "Show more",
    partial: "Partial log",
    passed: "Passed", failed: "Failed", skipped: "Skipped", flaky: "Flaky", unknown: "Not confirmed",
    rerun: (runner: string, failure: VerificationFailure, cwd?: string) =>
      `Rerun only this failed ${runner} test: ${JSON.stringify(failure.name)}.\nLocation: ${failure.path}${failure.line ? `:${failure.line}` : ""}.${cwd ? `\nUse the original working directory: ${cwd}.` : ""}\nReuse the original test configuration. Do not run the full suite.`,
  },
  zh: {
    heading: "本轮验证",
    evidence: "工具输出",
    prepare: "准备重跑",
    busy: "先处理输入框里的草稿或等当前任务结束。",
    more: "查看更多",
    partial: "日志不完整",
    passed: "通过", failed: "失败", skipped: "跳过", flaky: "重试后通过", unknown: "未确认",
    rerun: (runner: string, failure: VerificationFailure, cwd?: string) =>
      `只重跑这一条失败的 ${runner} 测试：${JSON.stringify(failure.name)}。\n位置：${failure.path}${failure.line ? `:${failure.line}` : ""}。${cwd ? `\n沿用原工作目录：${cwd}。` : ""}\n沿用原测试配置，不要跑整套测试。`,
  },
  ja: {
    heading: "このターンの検証",
    evidence: "ツール出力",
    prepare: "再実行を準備",
    busy: "入力中の下書き、または実行中の処理を先に完了してください。",
    more: "さらに表示",
    partial: "ログの一部のみ",
    passed: "成功", failed: "失敗", skipped: "スキップ", flaky: "再試行で成功", unknown: "未確認",
    rerun: (runner: string, failure: VerificationFailure, cwd?: string) =>
      `失敗した ${runner} テスト「${failure.name}」だけを再実行してください。\n場所: ${failure.path}${failure.line ? `:${failure.line}` : ""}。${cwd ? `\n元の作業ディレクトリ: ${cwd}。` : ""}\n元の設定を使い、全テストは実行しないでください。`,
  },
}[guiV2Locale]

const runnerNames: Record<TurnCheck["runner"], string> = { bun: "Bun", playwright: "Playwright", webqa: "WebQA" }

export function TurnVerificationPanel(props: {
  checks: readonly TurnCheck[]
  onLocation?: (path: string, line?: number) => void
  onEvidence: (messageID: string, partID: string) => void
  canPrepare: () => boolean
  onPrepare: (prompt: string) => void
}) {
  const [limit, setLimit] = createSignal(5)
  return (
    <section class="gui-v2-turn-verification" data-slot="verification" aria-label={copy.heading}>
      <h3>{copy.heading}</h3>
      <For each={props.checks.slice(0, limit())}>
        {(check) => (
          <article data-runner={check.runner} data-result={check.status}>
            <div class="gui-v2-verification-head">
              <strong>{runnerNames[check.runner]}</strong>
              <span class="gui-v2-verification-result">{copy[check.status]}</span>
              <Show when={check.partial}><span>{copy.partial}</span></Show>
              <div class="gui-v2-verification-counts">
                <For each={Object.entries(check.counts) as [keyof TurnCheck["counts"], number | undefined][]}>
                  {([state, count]) => <Show when={count !== undefined && count > 0}><span>{count} {copy[state]}</span></Show>}
                </For>
              </div>
              <button type="button" class="gui-v2-button" onClick={() => props.onEvidence(check.messageID, check.id)}>
                {copy.evidence}
              </button>
            </div>
            <Show when={check.command}><code class="gui-v2-verification-command">{check.command}</code></Show>
            <Show when={check.failures.length}>
              <ul>
                <For each={check.failures}>
                  {(failure) => (
                    <li>
                      <span>{failure.name}</span>
                      <Show when={failure.path && props.onLocation}>
                        <button class="gui-v2-verification-location" type="button"
                          onClick={() => props.onLocation?.(failure.path!, failure.line)}>
                          {failure.path}{failure.line ? `:${failure.line}` : ""}
                        </button>
                      </Show>
                      <Show when={failure.path && check.runner !== "webqa"}>
                        <button type="button" class="gui-v2-button" disabled={!props.canPrepare()}
                          data-v2-tooltip={props.canPrepare() ? undefined : copy.busy}
                          onClick={() => props.onPrepare(directRerun(check, failure) ?? copy.rerun(runnerNames[check.runner], failure, check.workdir))}>
                          {copy.prepare}
                        </button>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </article>
        )}
      </For>
      <Show when={props.checks.length > limit()}>
        <button type="button" class="gui-v2-button" onClick={() => setLimit((value) => value + 5)}>{copy.more}</button>
      </Show>
    </section>
  )
}
