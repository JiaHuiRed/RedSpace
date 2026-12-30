import { Instruction } from "@/session/instruction"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Layer } from "effect"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Ripgrep } from "@/file/ripgrep"
import { Git } from "@/git"
import { Reference } from "@/reference/reference"
import { RepositoryCache } from "@/reference/repository-cache"
import { Truncate } from "@/tool/truncate"

export const referenceLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  Reference.layer.pipe(
    Layer.provide(Config.defaultLayer),
    Layer.provide(RepositoryCache.defaultLayer),
    Layer.provide(RuntimeFlags.layer(flags)),
  )

export const searchLayer = Layer.mergeAll(
  CrossSpawnSpawner.defaultLayer,
  AppFileSystem.defaultLayer,
  Ripgrep.defaultLayer,
  Truncate.defaultLayer,
  Agent.defaultLayer,
  Instruction.defaultLayer,
)

export const referenceSearchLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  Layer.mergeAll(searchLayer, Git.defaultLayer, referenceLayer(flags))
