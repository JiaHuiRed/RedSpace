import { Effect } from "effect"
import { ProjectID } from "@/project/schema"
import { MessageID, SessionID } from "@/session/schema"
import type { SessionTools } from "@/session/tools"
import { testModel } from "./model"
import { agent } from "./session"

type Input = Parameters<typeof SessionTools.resolve>[0]

export function toolInput(npm: "@ai-sdk/anthropic" | "@ai-sdk/openai"): Input {
  return {
    agent: { ...agent(), temperature: 0, topP: 1 },
    model: testModel({
      id: "test-model",
      name: "Test",
      api: { id: "test-model", npm, url: "http://localhost:1/v1" },
      limit: { context: 100_000, output: 32_000 },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      capabilities: {
        attachment: false,
        reasoning: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
      },
    }),
    session: {
      id: SessionID.descending(),
      projectID: ProjectID.global,
      directory: "/tmp/redcode",
      slug: "test-session",
      title: "Test session",
      version: "1.0.0",
      time: { created: 1, updated: 1 },
      permission: [],
    },
    processor: {
      message: { id: MessageID.ascending() } as Input["processor"]["message"],
      updateToolCall: () => Effect.succeed(undefined),
      completeToolCall: () => Effect.void,
    },
    bypassAgentCheck: false,
    messages: [],
    promptOps: {} as Input["promptOps"],
    goal: {} as Input["goal"],
  }
}
