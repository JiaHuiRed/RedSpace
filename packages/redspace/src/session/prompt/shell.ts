// 260630 Red P1-b: shellImpl 从 prompt.ts 提取（用户在终端执行命令，写入会话为 tool part）
import { Cause, Context, Effect, Exit, Fiber, Latch } from "effect"
import * as Stream from "effect/Stream"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { SessionID, MessageID, PartID } from "../schema"
import { ProviderID, ModelID } from "../../provider/schema"
import { MessageV2 } from "../message-v2"
import * as Session from "../session"
import { Agent } from "../../agent/agent"
import { Bus } from "../../bus"
import { Plugin } from "../../plugin"
import { SessionRevert } from "../revert"
import { Config } from "@/config/config"
import { Shell } from "@/shell/shell"
import { ShellID } from "@/tool/shell/id"
import { ShellOutput } from "@/tool/shell/output"
import type { Truncate } from "@/tool/truncate"
import { InstanceState } from "@/effect/instance-state"
import { NamedError } from "@redcode-ai/core/util/error"
import type { ShellInput } from "../prompt"

export function makeShell(deps: {
  truncate: Truncate.Interface
  sessions: Context.Service.Shape<typeof Session.Service>
  revert: Context.Service.Shape<typeof SessionRevert.Service>
  agents: Context.Service.Shape<typeof Agent.Service>
  bus: Context.Service.Shape<typeof Bus.Service>
  config: Context.Service.Shape<typeof Config.Service>
  plugin: Context.Service.Shape<typeof Plugin.Service>
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
  currentModel: (sessionID: SessionID) => Effect.Effect<{ providerID: ProviderID; modelID: ModelID; variant?: string }>
}) {
  const { sessions, revert, agents, bus, config, plugin, spawner, currentModel } = deps

  const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
        const { msg, part, cwd } = yield* Effect.gen(function* () {
          const ctx = yield* InstanceState.context
          const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          if (session.revert) {
            yield* revert.cleanup(session)
          }
          const agent = yield* agents.get(input.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
            yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
            throw error
          }
          const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
          const userMsg: MessageV2.User = {
            id: input.messageID ?? MessageID.ascending(),
            sessionID: input.sessionID,
            time: { created: Date.now() },
            role: "user",
            agent: input.agent,
            model: { providerID: model.providerID, modelID: model.modelID },
          }
          yield* sessions.updateMessage(userMsg)
          const userPart: MessageV2.Part = {
            type: "text",
            id: PartID.ascending(),
            messageID: userMsg.id,
            sessionID: input.sessionID,
            text: "The following tool was executed by the user",
            synthetic: true,
          }
          yield* sessions.updatePart(userPart)

          const msg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            sessionID: input.sessionID,
            parentID: userMsg.id,
            mode: input.agent,
            agent: input.agent,
            cost: 0,
            path: { cwd: ctx.directory, root: ctx.worktree },
            time: { created: Date.now() },
            role: "assistant",
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
            modelID: model.modelID,
            providerID: model.providerID,
          }
          yield* sessions.updateMessage(msg)
          const started = Date.now()
          const part: MessageV2.ToolPart = {
            type: "tool",
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: input.sessionID,
            tool: ShellID.ToolID,
            callID: ulid(),
            state: {
              status: "running",
              time: { start: started },
              input: { command: input.command },
            },
          }
          yield* sessions.updatePart(part)
          return { msg, part, cwd: ctx.directory }
        }).pipe(Effect.ensuring(markReady))

        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const args = Shell.args(sh, input.command, cwd)
        const capture = ShellOutput.capture(yield* deps.truncate.limits(), deps.truncate, (output) =>
          Effect.gen(function* () {
            if (part.state.status !== "running") return
            part.state.metadata = { output, description: "" }
            yield* sessions.updatePart(part)
          }),
        )
        let aborted = false
        let status: ChildProcessSpawner.ExitStatus | undefined

        const finish = Effect.uninterruptible(
          Effect.gen(function* () {
            const captured = yield* capture.finish()
            let output = captured.output
            const signal = status?._tag === "Signaled" ? status.signal : undefined
            const note = aborted ? "User aborted the command" : signal ? `Terminated by signal ${signal}` : undefined
            if (note) output += `\n\n<metadata>\n${note}\n</metadata>`
            const completed = Date.now()
            if (!msg.time.completed) {
              msg.time.completed = completed
              yield* sessions.updateMessage(msg)
            }
            if (part.state.status === "running") {
              part.state = {
                status: "completed",
                time: { ...part.state.time, end: completed },
                input: part.state.input,
                title: "",
                metadata: {
                  ...captured.metadata,
                  exit: status?._tag === "Exited" ? status.code : null,
                  ...(signal ? { signal } : {}),
                  description: "",
                  ...(note ? { output: ShellOutput.suffix(output, ShellOutput.PREVIEW_BYTES) } : {}),
                },
                output,
              }
              yield* sessions.updatePart(part)
            }
          }),
        )

        const exit = yield* restore(
          Effect.gen(function* () {
            const shellEnv = yield* plugin.trigger(
              "shell.env",
              { cwd, sessionID: input.sessionID, callID: part.callID },
              { env: {} },
            )
            const cmd = ChildProcess.make(sh, args, {
              cwd,
              extendEnv: true,
              env: { ...shellEnv.env, TERM: "dumb" },
              stdin: "ignore",
              forceKillAfter: "3 seconds",
            })
            const handle = yield* spawner.spawn(cmd)
            const reader = yield* Effect.forkScoped(capture.read(Stream.decodeText(handle.all)))
            const drained = Fiber.join(reader)
            // A shell may close its pipes before exiting, or exit while a background child holds them.
            // Preserve read errors and bound only the post-exit drain, as in the Shell tool.
            const first = yield* Effect.raceFirst(drained, handle.exitStatus)
            status = first ?? (yield* handle.exitStatus)
            if (first) yield* drained.pipe(Effect.timeoutOption("1 second"))
          }).pipe(Effect.scoped, Effect.orDie),
        ).pipe(Effect.exit)

        if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
          aborted = true
        }
        yield* finish

        if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Effect.failCause(exit.cause)
        }

        return { info: msg, parts: [part] }
      }),
    )
  })

  return { shellImpl }
}
