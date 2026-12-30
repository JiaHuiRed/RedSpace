import { describe, expect, test } from "bun:test"
import { provider, wantsFlashAnchor, wantsStepAnchor } from "../../src/session/system"
import PROMPT_GLM from "../../src/session/prompt/glm.md" with { type: "text" }
import PROMPT_DEEPSEEK from "../../src/session/prompt/deepseek.md" with { type: "text" }
import PROMPT_GPT from "../../src/session/prompt/gpt.md" with { type: "text" }
import PROMPT_STEP from "../../src/session/prompt/step.md" with { type: "text" }
import PROMPT_HY from "../../src/session/prompt/hy.md" with { type: "text" }
import PROMPT_QWEN from "../../src/session/prompt/qwen.md" with { type: "text" }
import PROMPT_MINIMAX from "../../src/session/prompt/minimax.md" with { type: "text" }
import PROMPT_DEFAULT from "../../src/session/prompt/default.md" with { type: "text" }
import PROMPT_WORKING_STYLE from "../../src/session/prompt/working-style.md" with { type: "text" }
import PROMPT_GEMINI from "../../src/session/prompt/gemini.md" with { type: "text" }
import PROMPT_GROK from "../../src/session/prompt/grok.md" with { type: "text" }
import PROMPT_KIMI from "../../src/session/prompt/kimi.md" with { type: "text" }
import PROMPT_MIMO from "../../src/session/prompt/mimo.md" with { type: "text" }
import PROMPT_SENSENOVA from "../../src/session/prompt/sensenova.md" with { type: "text" }
import PROMPT_TRINITY from "../../src/session/prompt/trinity.md" with { type: "text" }

const model = (apiID: string, providerID = "zhipuai-coding-plan") =>
  ({ api: { id: apiID }, providerID, id: apiID }) as unknown as Parameters<typeof provider>[0]

describe("system prompt routing", () => {
  for (const [providerID, ids, expected] of [
    ["openai", ["gpt-5.6-luna", "gpt-6.1-sol"], [PROMPT_DEFAULT, PROMPT_GPT, PROMPT_WORKING_STYLE]],
    ["stepfun", ["step-3.7-flash", "step-5-preview"], [PROMPT_DEFAULT, PROMPT_STEP, PROMPT_WORKING_STYLE]],
    ["zhipuai", ["GLM-5.3-Flash", "glm-5.3"], [PROMPT_DEFAULT, PROMPT_GLM]],
    ["ollama", ["qwen3.8"], [PROMPT_QWEN]],
    ["ollama", ["llama3.2"], [PROMPT_DEFAULT]],
    ["cloud", ["qwen3.8"], [PROMPT_DEFAULT, PROMPT_GLM]],
    ["sensenova", ["u1-fast"], [PROMPT_SENSENOVA]],
    ["sensenova", ["deepseek-v4-flash-vision-exp"], [PROMPT_DEFAULT, PROMPT_DEEPSEEK]],
    ["cloud", ["mimo-v2.6"], [PROMPT_DEFAULT, PROMPT_MIMO]],
    ["cloud", ["MiniMax-M4", "minimax-m3"], [PROMPT_DEFAULT, PROMPT_MINIMAX]],
    ["cloud", ["hy4Flash", "tencent/Hy4-preview", "hy3"], [PROMPT_DEFAULT, PROMPT_HY]],
    ["cloud", ["hyper-model", "why3-turbo", "claude-sonnet-4-5", "unknown-model"], [PROMPT_DEFAULT]],
    ["cloud", ["gemini-3.7-pro"], [PROMPT_GEMINI]],
    ["cloud", ["grok"], [PROMPT_GROK]],
    ["cloud", ["kimi"], [PROMPT_KIMI]],
    ["cloud", ["trinity"], [PROMPT_TRINITY]],
  ] as const) {
    test(`${providerID}/${ids.join(", ")}`, () => {
      for (const id of ids) {
        const prompts = provider(model(id, providerID))
        expect(prompts, id).toEqual([...expected])
        // Product context must not take over the workspace or companion's identity.
        expect(prompts[0], id).toContain("RedSpace")
        expect(prompts.join("\n"), id).not.toMatch(/\b(?:You are Red(?:Code|Space)|through RedCode)\b/i)
      }
    })
  }
})

test("reasoning anchors follow the model family and Step provider", () => {
  for (const [id, providerID, flash, step] of [
    ["deepseek-v4-flash", "deepseek", true, false],
    ["deepseek-v4-flash-vision-exp", "deepseek", true, false],
    ["deepseek-v4", "deepseek", false, false],
    ["glm-5.3-flash", "zhipuai", false, false],
    ["gemini-3.7-flash", "google", false, false],
    ["step-3.7-flash", "cloud", false, true],
    ["some-model", "stepfun", false, true],
  ] as const) {
    expect([wantsFlashAnchor(id), wantsStepAnchor(id, providerID)], id).toEqual([flash, step])
  }
})
