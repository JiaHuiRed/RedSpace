import { boundedFailure } from "@/provider/error-response"
import { declareTool } from "../tool-batch"
import type { Auth } from "@/auth"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { hasAstraAudio } from "@/provider/astra-media"
import { errorMessage } from "@/util/error"
import { isRecord } from "@/util/record"
import { asSchema, type ModelMessage, type Tool } from "ai"
import { Context, Effect, Option } from "effect"
import * as Stream from "effect/Stream"
import { FetchHttpClient, Headers, HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { tool as nativeTool, ToolFailure, type JsonSchema, type LLMEvent } from "@redcode-ai/llm"
import { correlateRequest, HttpClientOverride, type LLMClientShape } from "@redcode-ai/llm/route"
import { LLMNative } from "./native-request"
import { RequestEvidence } from "../request-evidence"
import { ConfigRequestEvidence } from "@/config/request-evidence"

export type RuntimeStatus =
  | { readonly type: "supported"; readonly apiKey: string; readonly baseURL?: string }
  | { readonly type: "unsupported"; readonly reason: string }
export type StreamResult =
  | { readonly type: "supported"; readonly stream: Stream.Stream<LLMEvent, unknown> }
  | { readonly type: "unsupported"; readonly reason: string }

type StreamInput = {
  readonly model: Provider.Model
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly llmClient: LLMClientShape
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly toolChoice?: "auto" | "required" | "none"
  readonly temperature?: number
  readonly topP?: number
  readonly topK?: number
  readonly maxOutputTokens?: number
  readonly providerOptions?: Record<string, any>
  readonly headers: Record<string, string>
  readonly abort: AbortSignal
  readonly observeRequest?: (body: unknown) => void
  readonly requestEvidence?: RequestEvidence.Observer
}

export function status(input: Pick<StreamInput, "model" | "provider" | "auth">): RuntimeStatus {
  return statusWithFetch(input, providerFetch(input))
}

function statusWithFetch(
  input: Pick<StreamInput, "model" | "provider" | "auth">,
  fetch: typeof globalThis.fetch | undefined,
): RuntimeStatus {
  const providerID = input.model.providerID
  if (providerID !== "openai" && providerID !== "anthropic" && !providerID.startsWith("redcode"))
    return { type: "unsupported", reason: "provider is not openai, redcode, or anthropic" }
  const npm = input.model.api.npm
  if (npm !== "@ai-sdk/openai" && npm !== "@ai-sdk/openai-compatible" && npm !== "@ai-sdk/anthropic")
    return { type: "unsupported", reason: "provider package is not OpenAI, OpenAI-compatible, or Anthropic" }
  if (input.auth?.type === "oauth" && !(input.provider.id === "openai" && fetch)) {
    return { type: "unsupported", reason: "OAuth auth requires a provider fetch override" }
  }

  const apiKey = typeof input.provider.options.apiKey === "string" ? input.provider.options.apiKey : input.provider.key
  if (!apiKey) return { type: "unsupported", reason: "API key is not configured" }

  return {
    type: "supported",
    apiKey,
    baseURL: typeof input.provider.options.baseURL === "string" ? input.provider.options.baseURL : undefined,
  }
}

export function stream(input: StreamInput): StreamResult {
  const fetch = providerFetch(input)
  const actualFetch = fetch ?? globalThis.fetch
  const current = statusWithFetch(input, fetch)
  if (current.type === "unsupported") return current
  if (hasAstraAudio(input.model, input.messages))
    return { type: "unsupported", reason: "Astra audio requires the Responses SDK transport" }

  // 260902 cc provider 工具（GPT-5 的 Responses custom tool，见 tool/freeform.ts）没有
  // JSON schema 形态：nativeTools 下面那条 nativeSchema 路径会把它压成一个参数是字符串的
  // 普通函数工具发出去，等于静默发错。native runtime 还没实现 custom tool，直接让位给 ai-sdk。
  if (Object.values(input.tools).some((item) => (item as { type?: string }).type === "provider"))
    return { type: "unsupported", reason: "provider-defined tools are not supported by the native runtime" }

  // Native OpenAI Chat only lowers text. Let the SDK send image inputs instead.
  if (input.model.api.npm === "@ai-sdk/openai-compatible" &&
    input.messages.some((m) => m.role === "user" && Array.isArray(m.content) &&
      m.content.some((p) => p.type === "file" || p.type === "image")))
    return { type: "unsupported", reason: "OpenAI-compatible media requires the ai-sdk runtime" }

  // Integration point with @redcode-ai/llm: native-request lowers session data
  // into an LLMRequest, then LLMClient handles route selection and transport.
  const stream = input.llmClient.stream({
    request: LLMNative.request({
      model: input.model,
      apiKey: current.apiKey,
      baseURL: current.baseURL,
      messages: ProviderTransform.message(input.messages, input.model, input.providerOptions ?? {}),
      toolChoice: input.toolChoice,
      temperature: input.temperature,
      topP: input.topP,
      topK: input.topK,
      maxOutputTokens: input.maxOutputTokens,
      providerOptions: ProviderTransform.providerOptions(input.model, input.providerOptions ?? {}),
      headers: { ...providerHeaders(input.provider.options.headers), ...input.headers },
    }),
    tools: nativeTools(input.tools, input),
    onToolBatch(calls) {
      for (const call of calls) declareTool(input.tools[call.name]?.execute, call.id, call.input, input.abort)
    },
  })

  const http = nativeHttp(input, actualFetch)

  return {
    ...current,
    // 261126 Red 只覆盖 RequestExecutor 的传输客户端；工具、账号等其它 Effect HTTP
    // 仍然使用进程级 HttpClient，不能把 provider fetch 语义带出去。
    stream: stream.pipe(Stream.provideService(HttpClientOverride, http)),
  }
}

// 261126 Red native 出站走自己的 HttpClient：FetchHttpClient 会在 web Response 外再包一层，
// 响应对象上读不回本地关联号。这里在 fromWeb 之前拿到本次尝试的关联号，挂到请求对象的
// 内存符号属性上（绝不进入 body/header/query）。fetch 参数语义与 FetchHttpClient 保持一致：
// 读取 fiber context 里的 FetchHttpClient.RequestInit，headers 合并时请求头优先，其余选项
// 原样透传；body/signal/duplex 与 FetchHttpClient 相同，错误同样映射成 TransportError。
function nativeHttp(input: StreamInput, fetch: typeof globalThis.fetch): HttpClient.HttpClient {
  return HttpClient.make((request, url, signal, fiber) => {
    const options = Option.getOrUndefined(Context.getOption(fiber.context, FetchHttpClient.RequestInit)) ?? {}
    const headers = options.headers
      ? Headers.merge(Headers.fromInput(options.headers), request.headers)
      : request.headers
    return Effect.gen(function* () {
      const body = request.body
      const payload =
        body._tag === "Raw" || body._tag === "Uint8Array"
          ? body.body
          : body._tag === "FormData"
            ? body.formData
            : body._tag === "Stream"
              ? yield* Stream.toReadableStreamEffect(body.stream)
              : undefined
      // 261004 Red 只读 body 做诊断观察；headers、body 与 fetch 语义原样透传。
      const observed =
        typeof payload === "string"
          ? payload
          : payload instanceof Uint8Array
            ? payload.byteLength <=
              (input.requestEvidence?.limits.maxBodyBytes ?? ConfigRequestEvidence.HARD_MAX_BODY_BYTES)
              ? new TextDecoder().decode(payload)
              : payload
            : undefined
      const attempt = async (requestID: string | undefined) => {
        try {
          const pending = fetch(url, {
            ...options,
            method: request.method,
            headers,
            body: payload,
            duplex: body._tag === "Stream" ? "half" : undefined,
            signal,
          } as RequestInit)
          if (requestID && fetch === globalThis.fetch) RequestEvidence.observeDispatch(url, headers, observed)
          const response = await pending
          if (requestID) RequestEvidence.observeHeaders(response.status)
          // 261126 Red 成功响应才登记关联：同一请求对象上的后一次尝试覆盖前一次，
          // transport 只读最终返回的那次响应，因此 503 淘汰的尝试不会抢走账单。
          if (requestID !== undefined) correlateRequest(request, requestID)
          if (observed !== undefined) {
            try {
              input.observeRequest?.(observed)
            } catch {
              // 261004 Red Diagnostic failures must never prevent the configured provider fetch from running.
            }
          }
          return response.status >= 400 ? await boundedFailure(response, signal) : response
        } catch (error) {
          // 261126 Red 出站失败按同一关联号留下失败证据；取消（AbortError）交给流退出结算。
          const aborted =
            error instanceof Error &&
            (error.name === "AbortError" || (error.cause instanceof Error && error.cause.name === "AbortError"))
          if (!aborted) RequestEvidence.observeRequestFailure()
          throw error
        }
      }
      const response = yield* Effect.tryPromise({
        try: () =>
          input.requestEvidence
            ? RequestEvidence.withRequest(input.requestEvidence, (requestID) => attempt(requestID))
            : attempt(undefined),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      })
      return HttpClientResponse.fromWeb(request, response)
    })
  })
}

function providerFetch(input: Pick<StreamInput, "provider" | "auth">): typeof globalThis.fetch | undefined {
  if (input.provider.id !== "openai" || input.auth?.type !== "oauth") return undefined
  const value: unknown = input.provider.options.fetch
  if (typeof value !== "function") return undefined
  return value as typeof globalThis.fetch
}

function providerHeaders(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

function nativeSchema(value: unknown): JsonSchema {
  if (!value || typeof value !== "object") return { type: "object", properties: {} }
  if ("jsonSchema" in value && value.jsonSchema && typeof value.jsonSchema === "object")
    return value.jsonSchema as JsonSchema
  return asSchema(value as Parameters<typeof asSchema>[0]).jsonSchema as JsonSchema
}

export function nativeTools(tools: Record<string, Tool>, input: Pick<StreamInput, "messages" | "abort">) {
  return Object.fromEntries(
    Object.entries(tools).map(([name, item]) => [
      name,
      // Tool execution remains redcode-owned. The native runtime only adapts
      // the @redcode-ai/llm tool call back into the AI SDK Tool.execute shape.
      nativeTool({
        // 260807 Red v7: Tool.description 可以是函数（按 runtimeContext 动态生成）。本仓工具
        // 全是静态描述，函数形态直接置空——真遇到再说，不给它编造 context 去求值。
        description: typeof item.description === "string" ? item.description : "",
        jsonSchema: nativeSchema(item.inputSchema),
        execute: (args: unknown, ctx: any) =>
          Effect.tryPromise({
            try: () => {
              if (!item.execute) throw new Error(`Tool has no execute handler: ${name}`)
              return item.execute(args, {
                toolCallId: ctx?.id ?? name,
                messages: input.messages,
                abortSignal: input.abort,
                // 260807 Red v7: ToolExecutionOptions 必填 context，本仓不用 runtimeContext
                context: {},
              })
            },
            catch: (error) => new ToolFailure({ message: errorMessage(error), error }),
          }),
      }),
    ]),
  )
}

export * as LLMNativeRuntime from "./native-runtime"
